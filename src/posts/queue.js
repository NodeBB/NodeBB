'use strict';

const _ = require('lodash');
const nconf = require('nconf');

const db = require('../database');
const user = require('../user');
const meta = require('../meta');
const groups = require('../groups');
const topics = require('../topics');
const categories = require('../categories');
const notifications = require('../notifications');
const privileges = require('../privileges');
const plugins = require('../plugins');
const utils = require('../utils');
const cache = require('../cache');
const socketHelpers = require('../socket.io/helpers');
const helpers = require('../helpers');
const activitypub = require('../activitypub');

const upload_url = nconf.get('relative_path') + nconf.get('upload_url');

module.exports = function (Posts) {
	Posts.getQueuedPosts = async (filter = {}, options = {}) => {
		options = { metadata: true, ...options }; // defaults
		let postData = _.cloneDeep(cache.get('post-queue'));
		if (!postData) {
			const ids = await db.getSortedSetRange('post:queue', 0, -1);
			const keys = ids.map(id => `post:queue:${id}`);
			postData = (await db.getObjects(keys)).filter(Boolean);

			postData.forEach((data) => {
				if (data) {
					data.data = JSON.parse(data.data);
					data.data.timestampISO = utils.toISOString(data.data.timestamp);
					if (data?.data) {
						delete data.data.req;
						delete data.data.ip;
					}
				}
			});
			const uids = postData.map(data => data && data.uid);
			const userData = await user.getUsersFields(uids, [
				'username', 'userslug', 'picture', 'icon:bgColor', 'joindate', 'postcount', 'reputation',
			]);
			postData.forEach((postData, index) => {
				if (postData) {
					postData.user = userData[index];
					if (postData.user.uid === 0 && postData.data.handle) {
						postData.user.username = String(postData.data.handle);
						postData.user.displayname = postData.user.username;
						postData.user.fullname = postData.user.username;
					}
					postData.data.content = postData.data.sourceContent || postData.data.content;
					postData.data.rawContent = String(postData.data.content);
					postData.data.title = String(postData.data.title || '');
				}
			});
			cache.set('post-queue', _.cloneDeep(postData));
		}
		if (filter.id) {
			postData = postData.filter(p => p && p.id === filter.id);
		}
		if (options.metadata) {
			await Promise.all(postData.map(addMetaData));
		}

		// Filter by tid if present
		if (filter.tid) {
			const tid = String(filter.tid);
			postData = postData.filter(item => item && item.data.tid && String(item.data.tid) === tid);
		} else if (Array.isArray(filter.tid)) {
			const tids = filter.tid.map(String);
			postData = postData.filter(
				item => item && item.data.tid && tids.includes(String(item.data.tid))
			);
		}

		return postData;
	};

	function deriveApThumbs(data) {
		if (!data._activitypub || Array.isArray(data.thumbs)) {
			return;
		}
		const thumbs = [];
		if (data._activitypub.image && !thumbs.includes(data._activitypub.image)) {
			thumbs.unshift(data._activitypub.image);
		}
		(data._activitypub.attachment || []).forEach((attachment) => {
			if (attachment.url && attachment.mediaType && attachment.mediaType.startsWith('image/') && !thumbs.includes(attachment.url)) {
				thumbs.push(attachment.url);
			}
		});
		data.thumbs = thumbs;
	}

	async function addMetaData(postData) {
		if (!postData) {
			return;
		}
		// Only crosspost items render as crossposts; a stray `crosspostCid` left on any other
		// type would spoof the category shown for that item to moderators
		if (postData.data && postData.type !== 'crosspost' && postData.data.crosspostCid !== undefined) {
			delete postData.data.crosspostCid;
		}
		postData.topic = { cid: 0 };
		if (postData.data.crosspostCid) {
			if (postData.data.tid) {
				const topicData = await topics.getTopicFields(postData.data.tid, ['title', 'timestamp', 'uid', 'mainPid', 'cid', 'lastposttime']);
				postData.topic = topicData;
				postData.data.title = topicData.title || '';
				postData.data.timestamp = topicData.timestamp;
				postData.data.timestampISO = topicData.timestampISO;
				if (topicData.mainPid) {
					const firstPost = await Posts.getPostFields(topicData.mainPid, ['content', 'sourceContent']);
					if (firstPost) {
						postData.data.content = firstPost.content || firstPost.sourceContent || '';
					}
				}

				// uid queued is 0 because system user queued it, so user metadata is retrieved here instead
				const userData = await user.getUserFields(topicData.uid, [
					'username', 'userslug', 'picture', 'icon:bgColor', 'joindate', 'postcount', 'reputation',
				]);
				postData.user = userData;
				postData.crosspostCategory = await categories.getCategoryData(postData.data.crosspostCid);
			} else {
				postData.topic = { cid: parseInt(postData.data.crosspostCid, 10) };
			}
		} else if (postData.data.cid) {
			postData.topic = { cid: parseInt(postData.data.cid, 10) };
		} else if (postData.data.tid) {
			postData.topic = await topics.getTopicFields(postData.data.tid, ['title', 'cid', 'lastposttime']);
		}

		// Show thumbs for remote posts too
		deriveApThumbs(postData.data);

		if (Array.isArray(postData.data.thumbs)) {
			postData.data.thumbs = postData.data.thumbs.map(
				thumb => thumb.startsWith('http') ? thumb : upload_url + thumb
			);
		}

		postData.category = await categories.getCategoryData(postData.topic.cid);
		const result = await plugins.hooks.fire('filter:parse.post', { postData: postData.data });
		postData.data.content = result.postData.content;
	}

	Posts.canUserPostContentWithLinks = async function (uid, content) {
		if (!content) {
			return true;
		}
		const [reputation, isPrivileged] = await Promise.all([
			user.getUserField(uid, 'reputation'),
			user.isPrivileged(uid),
		]);

		if (!isPrivileged && reputation < meta.config['min:rep:post-links']) {
			const parsed = await plugins.hooks.fire('filter:parse.raw', String(content));
			const matches = parsed.matchAll(/<a[^>]*href="([^"]+)"[^>]*>/g);
			let external = 0;
			for (const [, href] of matches) {
				const internal = utils.isInternalURI(new URL(href, nconf.get('url')), new URL(nconf.get('url')), nconf.get('relative_path'));
				if (!internal) {
					external += 1;
				}
			}

			return external === 0;
		}
		return true;
	};

	Posts.shouldQueue = async function (uid, data) {
		let shouldQueue = meta.config.postQueue;
		if (shouldQueue) {
			const [userData, isPrivileged, isMemberOfExempt, categoryQueueEnabled] = await Promise.all([
				user.getUserFields(uid, ['uid', 'reputation', 'postcount']),
				user.isPrivileged(uid),
				groups.isMemberOfAny(uid, meta.config.groupsExemptFromPostQueue),
				isCategoryQueueEnabled(data),
			]);
			shouldQueue = categoryQueueEnabled &&
				!isPrivileged &&
				!isMemberOfExempt &&
				(
					!userData.uid ||
					userData.reputation < meta.config.postQueueReputationThreshold ||
					userData.postcount <= 0 ||
					!await Posts.canUserPostContentWithLinks(uid, data.content)
				);
		}

		const result = await plugins.hooks.fire('filter:post.shouldQueue', {
			shouldQueue: !!shouldQueue,
			uid: uid,
			data: data,
		});
		return result.shouldQueue;
	};

	async function isCategoryQueueEnabled(data) {
		const type = getType(data);
		const cid = await getCid(type, data);
		if (!cid) {
			return true;
		}
		return await categories.getCategoryField(cid, 'postQueue');
	}

	function getType(data) {
		if (data.hasOwnProperty('crosspostCid')) {
			if (!data.tid || data.hasOwnProperty('cid')) {
				throw new Error('[[error:invalid-type]]');
			}
			return 'crosspost';
		} else if (data.hasOwnProperty('tid')) {
			return 'reply';
		} else if (data.hasOwnProperty('cid')) {
			return 'topic';
		}
		throw new Error('[[error:invalid-type]]');
	}

	async function removeQueueNotification(id) {
		await notifications.rescind(`post-queue-${id}`);
		const data = await getParsedObject(id);
		if (!data) {
			return;
		}
		const cid = await getCid(data.type, data);
		const uids = await getNotificationUids(cid);
		uids.forEach(uid => user.notifications.pushCount(uid));
	}

	async function getNotificationUids(cid) {
		const results = await Promise.all([
			groups.getMembersOfGroups(['administrators', groups.GLOBAL_MODERATORS]),
			categories.getModeratorUids([cid]),
		]);
		return _.uniq(_.flattenDeep(results));
	}

	Posts.addToQueue = async function (data) {
		const type = getType(data);
		const now = Date.now();
		// Include a UUID so two items enqueued in the same millisecond get distinct ids
		// (sorted-set members are unique; colliding ids would silently overwrite).
		const id = `${type}-${now}-${utils.generateUUID()}`;
		await canPost(type, data);

		if (type === 'crosspost' && data.tid && await db.isSetMember('post:queue:rejected:crosspost', String(data.tid))) {
			return {
				id: id,
				type: type,
				queued: false,
				message: '[[success:crosspost-already-rejected]]',
			};
		}

		if (data.pid) {
			await removeFromQueueByPid(data.pid);
		}

		let payload = {
			id: id,
			uid: data.uid,
			type: type,
			data: data,
		};
		payload = await plugins.hooks.fire('filter:post-queue.save', payload);

		if (payload?.data?.req) {
			delete payload.data.req; // dont save req into post queue
		}
		await db.sortedSetAdd('post:queue', now, id);
		await db.setObject(`post:queue:${id}`, {
			...payload,
			data: JSON.stringify(payload.data),
		});
		await user.setUserField(data.uid, 'lastqueuetime', now);
		cache.del('post-queue');

		await plugins.hooks.fire('action:post-queue.save', payload);

		const typeToTx = {
			reply: '[[notifications:post-awaiting-review]]',
			crosspost: '[[notifications:crosspost-awaiting-review]]',
			topic: '[[notifications:topic-awaiting-review]]',
		};
		let bodyLong;
		if (type === 'reply') {
			bodyLong = await plugins.hooks.fire('filter:parse.raw', data.sourceContent || data.content);
		} else {
			bodyLong = helpers.escape(String(data.title));
		}

		const notifObj = await notifications.create({
			type: 'post-queue',
			nid: `post-queue-${id}`,
			mergeId: `post-queue|${type}-uid-${data.uid}`,
			bodyShort: typeToTx[type],
			bodyLong: bodyLong,
			path: `/post-queue/${id}`,
			from: data.uid,
		});
		if (notifObj) {
			const cid = await getCid(type, data);
			const [uids, emailData] = await Promise.all([
				getNotificationUids(cid),
				getEmailData(cid, type, data),
			]);
			await notifications.push({ ...notifObj, ...emailData }, uids);
		}

		return {
			id: id,
			type: type,
			queued: true,
			message: '[[success:post-queued]]',
		};
	};

	async function getEmailData(cid, type, data) {
		const url = nconf.get('url');
		const [content, category, userData] = await Promise.all([
			plugins.hooks.fire('filter:parse.raw', data.sourceContent || data.content),
			categories.getCategoryFields(cid, ['name', 'slug']),
			user.getUserFields(data.uid, ['uid', 'username']),
		]);

		category.url = `${url}/category/${category.slug}`;
		if (userData.uid > 0) {
			userData.url = `${url}/uid/${userData.uid}`;
		}

		const topic = { cid: cid, title: data.title, tid: data.tid };
		if (type === 'reply') {
			topic.title = await topics.getTopicField(data.tid, 'title');
			topic.url = `${url}/topic/${data.tid}`;
		}
		return { content, category, topic, user: userData };
	}

	async function getCid(type, data) {
		if (type === 'topic') {
			return data.cid;
		} else if (type === 'reply') {
			return await topics.getTopicField(data.tid, 'cid');
		} else if (type === 'crosspost') {
			return data.crosspostCid;
		}
		return null;
	}

	// The system user (uid 0) queues internal crossposts, e.g. from ActivityPub
	function isSystemUid(uid) {
		return parseInt(uid, 10) === 0;
	}

	// A crosspost target must be a positive integer resolving to an existing category. Negative
	// values are sentinels (e.g. `-1` for uncategorized remote topics) and `category:-1` can exist
	// as a real database key, so `categories.exists` alone is not enough.
	async function isValidCrosspostCid(cid) {
		const parsed = parseInt(cid, 10);
		return utils.isNumber(cid) &&
			Number(cid) === parsed &&
			parsed > 0 &&
			await categories.exists(parsed);
	}

	async function canPost(type, data) {
		const cid = await getCid(type, data);
		const typeToPrivilege = {
			topic: 'topics:create',
			reply: 'topics:reply',
			crosspost: 'topics:crosspost',
		};

		if (type !== 'crosspost') {
			topics.checkContent(data.sourceContent || data.content);
		}
		if (type === 'topic') {
			topics.checkTitle(data.title);
			if (data.tags) {
				await topics.validateTags(data.tags, cid, data.uid);
			}
		}

		if (type === 'crosspost') {
			// tid may be a numeric id or a UUID (ActivityPub topics); topics.exists accepts both
			if (!data.tid || !(await topics.exists(data.tid))) {
				throw new Error('[[error:no-topic]]');
			}

			// Crosspost targets are numeric local cids (see `Rules.list`); remote category URIs
			// are only honoured for the system user, mirroring `Crossposts.add`
			if (!utils.isNumber(cid)) {
				if (!isSystemUid(data.uid) || !activitypub.helpers.isUri(cid)) {
					throw new Error('[[error:invalid-cid]]');
				}
				await activitypub.actors.assert(cid);
				if (!(await categories.exists(cid))) {
					throw new Error('[[error:invalid-cid]]');
				}
			} else if (!(await isValidCrosspostCid(cid))) {
				throw new Error('[[error:invalid-cid]]');
			}

			if (!isSystemUid(data.uid)) {
				const [canCrosspost, canReadSource] = await Promise.all([
					privileges.categories.can('topics:crosspost', cid, data.uid),
					privileges.topics.can('topics:read', data.tid, data.uid),
				]);
				if (!canCrosspost || !canReadSource) {
					throw new Error('[[error:no-privileges]]');
				}
			}
		}

		// The crosspost privilege is asserted above (and waived for the system user)
		const privilegeCheck = type === 'crosspost' ?
			true :
			privileges.categories.can(typeToPrivilege[type], cid, data.uid);
		const [canPost] = await Promise.all([
			privilegeCheck,
			user.isReadyToQueue(data.uid, cid),
		]);
		if (!canPost) {
			throw new Error('[[error:no-privileges]]');
		}
	}

	Posts.removeFromQueue = async function (id) {
		const data = await getParsedObject(id);
		if (!data) {
			return null;
		}
		const result = await plugins.hooks.fire('filter:post-queue:removeFromQueue', { data: data });
		await removeFromQueue(id);
		if (result.data.type === 'crosspost' && result.data.data.tid) {
			await db.setAdd('post:queue:rejected:crosspost', String(result.data.data.tid));
		}
		plugins.hooks.fire('action:post-queue:removeFromQueue', { data: result.data });
		return result.data;
	};

	async function removeFromQueue(id) {
		await removeQueueNotification(id);
		await db.sortedSetRemove('post:queue', id);
		await db.delete(`post:queue:${id}`);
		cache.del('post-queue');
	}

	async function removeFromQueueByPid(pid) {
		const ids = await db.getSortedSetRange('post:queue', 0, -1);
		if (!ids.length) {
			return;
		}
		const keys = ids.map(id => `post:queue:${id}`);
		const items = await db.getObjects(keys);
		const pidStr = String(pid);
		const toRemove = [];
		items.forEach((item, idx) => {
			if (!item || item.data == null) {
				return;
			}
			const data = typeof item.data === 'string' ? JSON.parse(item.data) : item.data;
			if (data && data.pid != null && String(data.pid) === pidStr) {
				toRemove.push(ids[idx]);
			}
		});
		await Promise.all(toRemove.map(removeFromQueue));
	}

	Posts.submitFromQueue = async function (id) {
		let data = await getParsedObject(id);
		if (!data) {
			return null;
		}
		const result = await plugins.hooks.fire('filter:post-queue:submitFromQueue', { data: data });
		data = result.data;
		if (data.type === 'topic') {
			const result = await createTopic(data.data);
			data.pid = result.postData.pid;
			data.tid = result.topicData.tid;
		} else if (data.type === 'reply') {
			const result = await createReply(data.data);
			data.pid = result.pid;
			data.tid = result.tid;
		} else if (data.type === 'crosspost') {
			const result = await createCrosspost(data.data);
			data.tid = result.tid;
		}
		await removeFromQueue(id);
		plugins.hooks.fire('action:post-queue:submitFromQueue', { data: data });

		// Opportunistic backfill: remote topics may have new posts since they were queued
		if (meta.config.activitypubEnabled && data.tid) {
			const mainPid = await topics.getTopicField(data.tid, 'mainPid');
			if (mainPid && !utils.isNumber(mainPid)) {
				setImmediate(() => {
					activitypub.notes.backfill(mainPid);
				});
			}
		}

		return data;
	};

	Posts.getFromQueue = async function (id) {
		return await getParsedObject(id);
	};

	async function getParsedObject(id) {
		const data = await db.getObject(`post:queue:${id}`);
		if (!data) {
			return null;
		}
		data.data = JSON.parse(data.data);
		data.data.fromQueue = true;
		return data;
	}

	async function createTopic(data) {
		const result = await topics.post(data);
		socketHelpers.notifyNew(data.uid, 'newTopic', { posts: [result.postData], topic: result.topicData });
		setImmediate(() => {
			activitypub.out.create.note(data.uid, result.postData.pid);
		});
		return result;
	}

	async function createCrosspost(data) {
		await topics.crossposts.add(data.tid, data.crosspostCid, 0);
		setImmediate(() => {
			activitypub.out.announce.topic(data.tid, undefined, data.crosspostCid);
		});
		return { tid: data.tid };
	}

	async function createReply(data) {
		const postData = await topics.reply(data);
		const result = {
			posts: [postData],
			'reputation:disabled': !!meta.config['reputation:disabled'],
			'downvote:disabled': !!meta.config['downvote:disabled'],
		};
		socketHelpers.notifyNew(data.uid, 'newPost', result);
		setImmediate(() => {
			activitypub.out.create.note(data.uid, postData.pid);
		});
		return postData;
	}

	Posts.editQueuedContent = async function (uid, editData) {
		const [canEditQueue, data] = await Promise.all([
			Posts.canEditQueue(uid, editData, 'edit'),
			getParsedObject(editData.id),
		]);
		if (!data || !canEditQueue) {
			throw new Error('[[error:no-post]]');
		}

		if (editData.content !== undefined) {
			data.data.content = String(editData.content);
		}
		if (editData.title !== undefined) {
			data.data.title = String(editData.title);
		}
		if (editData.cid !== undefined && data.type === 'topic') {
			// cid changes only on queued topics (not crossposts, not posts)
			const cid = parseInt(editData.cid, 10);
			if (!utils.isNumber(editData.cid) || Number(editData.cid) !== cid || !(cid > 0) ||
					!(await categories.exists(cid))) {
				throw new Error('[[error:invalid-cid]]');
			}
			if (parseInt(uid, 10) === parseInt(data.uid, 10) &&
					!(await privileges.categories.can('topics:create', cid, uid))) {
				throw new Error('[[error:no-privileges]]');
			}
			data.data.cid = String(cid);
		}
		if (Array.isArray(editData.tags)) {
			data.data.tags = editData.tags.map(String);
		}
		if (Array.isArray(editData.thumbs)) {
			data.data.thumbs = editData.thumbs.map(String);
		}
		// `crosspostCid` only has meaning for crosspost items. Accepting it on other types
		// would let the owner spoof the category shown for their item in the moderator queue
		if (editData.crosspostCid !== undefined && data.type === 'crosspost') {
			if (!(await isValidCrosspostCid(editData.crosspostCid))) {
				throw new Error('[[error:invalid-cid]]');
			}
			data.data.crosspostCid = String(editData.crosspostCid);
		}
		await db.setObjectField(`post:queue:${editData.id}`, 'data', JSON.stringify(data.data));
		cache.del('post-queue');
	};

	Posts.canEditQueue = async function (uid, editData, action) {
		if (!utils.isNumber(uid) || !(parseInt(uid, 10) > 0)) {
			return false;
		}
		const [isAdminOrGlobalMod, data] = await Promise.all([
			user.isAdminOrGlobalMod(uid),
			getParsedObject(editData.id),
		]);
		if (!data) {
			return false;
		}
		const selfPost = parseInt(uid, 10) === parseInt(data.uid, 10);
		if (isAdminOrGlobalMod || ((action === 'reject' || action === 'edit') && selfPost)) {
			return true;
		}

		// A queued crosspost belongs to the destination category's moderators
		let cid;
		if (data.type === 'topic') {
			cid = data.data.cid;
		} else if (data.type === 'reply') {
			cid = await topics.getTopicField(data.data.tid, 'cid');
		} else if (data.type === 'crosspost') {
			cid = data.data.crosspostCid;
		}
		const isModerator = await user.isModerator(uid, String(cid));
		let isModeratorOfTargetCid = true;
		const targetCid = data.type === 'crosspost' ? editData.crosspostCid : editData.cid;
		if (targetCid) {
			isModeratorOfTargetCid = await user.isModerator(uid, String(targetCid));
		}
		return isModerator && isModeratorOfTargetCid;
	};

	Posts.updateQueuedPostsTopic = async function (newTid, tids) {
		const postData = await Posts.getQueuedPosts({ tid: tids }, { metadata: false });
		if (postData.length) {
			postData.forEach((post) => {
				post.data.tid = newTid;
			});
			await db.setObjectBulk(
				postData.map(p => [`post:queue:${p.id}`, { data: JSON.stringify(p.data) }]),
			);
			cache.del('post-queue');
		}
	};
};
