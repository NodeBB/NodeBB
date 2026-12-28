'use strict';

const nconf = require('nconf');
const winston = require('winston');

const db = require('../../database');
const meta = require('../../meta');
const posts = require('../../posts');
const topics = require('../../topics');
const user = require('../../user');
const categories = require('../../categories');
const groups = require('../../groups');
const privileges = require('../../privileges');
const activitypub = require('../../activitypub');
const plugins = require('../../plugins');
const utils = require('../../utils');
const helpers = require('../helpers');

const Controller = module.exports;

Controller.actors = require('./actors');
Controller.topics = require('./topics');
Controller.emoji = require('./emoji');

Controller.fetch = async (req, res, next) => {
	// Given a `resource` query parameter, attempts to retrieve and parse it
	if (!meta.config.activitypubEnabled || !req.query.resource) {
		return next();
	}

	let url;
	try {
		url = new URL(req.query.resource);
		const result = await activitypub.probe({
			uid: req.uid,
			url: url.href,
		});

		if (typeof result === 'string') {
			return helpers.redirect(res, result);
		} else if (result) {
			const { id, type } = await activitypub.get('uid', req.uid, url.href);
			switch (true) {
				case activitypub._constants.acceptedPostTypes.includes(type): {
					return helpers.redirect(res, `/post/${encodeURIComponent(id)}`);
				}

				case activitypub._constants.acceptableActorTypes.has(type): {
					await activitypub.actors.assert(id);
					const userslug = await user.getUserField(id, 'userslug');
					return helpers.redirect(res, `/user/${userslug}`);
				}

				default:
					return helpers.redirect(res, { external: url.href });
			}
		}

		if (!req.loggedIn) { // Challenge guests (and spiders) with login
			req.session.returnTo = `/ap?resource=${req.query.resource}`;
			url = new URL(`login`, nconf.get('url'));
		} else if (!res.locals.isAPI) { // Force outgoing links page on direct access
			url = new URL(`outgoing?url=${encodeURIComponent(url.href)}`, nconf.get('url'));
		}

		helpers.redirect(res, { external: url.href });
	} catch (e) {
		if (!url || !url.href) {
			return next();
		}
		activitypub.helpers.log(`[activitypub/fetch] Invalid URL received: ${url}`);
		helpers.redirect(res, { external: url.href });
	}
};

Controller.getFollowing = async (req, res) => {
	const followingCount = await user.getUserField(req.params.uid, 'followingCount');
	const count = parseInt(followingCount, 10);
	const collection = await activitypub.helpers.generateCollection({
		method: user.getFollowing.bind(null, req.params.uid),
		count,
		perPage: 50,
		page: req.query.page,
		url: `${nconf.get('url')}/uid/${req.params.uid}/following`,
	});

	if (collection.hasOwnProperty('orderedItems')) {
		collection.orderedItems = collection.orderedItems.map(({ uid }) => {
			if (utils.isNumber(uid)) {
				return `${nconf.get('url')}/uid/${uid}`;
			}

			return uid;
		});
	}

	res.status(200).json(collection);
};

Controller.getFollowers = async (req, res) => {
	const followerCount = await user.getUserField(req.params.uid, 'followerCount');
	const count = parseInt(followerCount, 10);
	const collection = await activitypub.helpers.generateCollection({
		method: user.getFollowers.bind(null, req.params.uid),
		count,
		perPage: 50,
		page: req.query.page,
		url: `${nconf.get('url')}/uid/${req.params.uid}/followers`,
	});

	if (collection.hasOwnProperty('orderedItems')) {
		collection.orderedItems = collection.orderedItems.map(({ uid }) => {
			if (utils.isNumber(uid)) {
				return `${nconf.get('url')}/uid/${uid}`;
			}

			return uid;
		});
	}

	res.status(200).json(collection);
};

Controller.getOutbox = async (req, res) => {
	// Posts, shares, and votes
	const { uid } = req.params;
	let { after, before } = req.query;

	const perPage = 20;
	const callerUid = req.uid || 0;

	// Resolve visible categories — posts are drawn only from these
	let userCids = await db.getSortedSetRange(`uid:${uid}:cids`, 0, -1);
	userCids = await privileges.categories.filterCids('topics:read', userCids, callerUid);
	const postSets = userCids.map(cid => `cid:${cid}:uid:${uid}:pids`);

	// Total count: visible posts + all votes/shares (votes/shares filtered later)
	let totalPostCount = await db.sortedSetsCard(postSets);
	totalPostCount = totalPostCount.reduce((sum, count) => sum + count, 0);
	const [totalUpvote, totalDownvote, totalShare] = await db.sortedSetsCard([
		`uid:${uid}:upvote`, `uid:${uid}:downvote`, `uid:${uid}:shares`,
	]);
	const totalItems = totalPostCount + totalUpvote + totalDownvote + totalShare;

	let paginate = true;
	if (totalItems <= perPage) {
		before = undefined;
		after = undefined;
		paginate = false;
	}

	let prev;
	let next;
	const partOf = paginate && `${nconf.get('url')}/uid/${uid}/outbox`;
	const first = paginate && !after && !before && `${nconf.get('url')}/uid/${uid}/outbox?after=${Date.now()}`;
	const last = paginate && !after && !before && `${nconf.get('url')}/uid/${uid}/outbox?before=0`;
	let activities;
	let upvotes, downvotes, shares;

	// Pre-declare for topic filtering
	let postsData = [];
	let postTids;
	let hiddenTids = new Set();

	// Fetch enough from each source so that after merging by score and filtering votes/shares,
	// we still have perPage items. Posts are pre-filtered via category sets; votes/shares are filtered after.
	const fetchLimit = (perPage * 4) - 1;

	if (after || before) {
		const limit = after ? parseInt(after, 10) - 1 : parseInt(before, 10) + 1;
		const method = after ? 'getSortedSetRevRangeByScoreWithScores' : 'getSortedSetRangeByScoreWithScores';

		[activities, upvotes, downvotes, shares] = await Promise.all([
			db[method](postSets, 0, fetchLimit, limit, `${after ? '-' : '+'}inf`),
			db[method](`uid:${uid}:upvote`, 0, fetchLimit, limit, `${after ? '-' : '+'}inf`),
			db[method](`uid:${uid}:downvote`, 0, fetchLimit, limit, `${after ? '-' : '+'}inf`),
			db[method](`uid:${uid}:shares`, 0, fetchLimit, limit, `${after ? '-' : '+'}inf`),
		]);
	} else {
		// Reverse range: fetch newest items first (mergeBatch descending)
		[activities, upvotes, downvotes, shares] = await Promise.all([
			db.getSortedSetRevRangeWithScores(postSets, 0, fetchLimit),
			db.getSortedSetRevRangeWithScores(`uid:${uid}:upvote`, 0, fetchLimit),
			db.getSortedSetRevRangeWithScores(`uid:${uid}:downvote`, 0, fetchLimit),
			db.getSortedSetRevRangeWithScores(`uid:${uid}:shares`, 0, fetchLimit),
		]);
	}

	let allActivities = [
		...(activities || []).map(item => ({ ...item, type: 'post' })),
		...(upvotes || []).map(item => ({ ...item, type: 'upvote' })),
		...(downvotes || []).map(item => ({ ...item, type: 'downvote' })),
		...(shares || []).map(item => ({ ...item, type: 'share' })),
	].sort((a, b) => b.score - a.score);

	// Filter votes/shares to only those targeting visible posts
	if (allActivities.length) {
		const voteSharePids = allActivities
			.filter(({ type }) => type !== 'post')
			.map(({ value }) => value);
		if (voteSharePids.length) {
			const visibleVotePids = await privileges.posts.filter('topics:read', voteSharePids, callerUid);
			const visibleVoteSet = new Set(visibleVotePids);
			allActivities = allActivities.filter(({ type, value }) => {
				if (type === 'post') return true; // topic filtering below
				return visibleVoteSet.has(value);
			});
		}

		// Fetch post summaries for topic deletion/scheduled check
		const postItems = allActivities.filter(({ type }) => type === 'post');
		if (postItems.length) {
			postsData = await posts.getPostSummaryByPids(
				postItems.map(({ value }) => value), callerUid, { stripTags: false }
			);
			postTids = [...new Set(postsData.map(p => p.tid).filter(Boolean))];
			if (postTids.length) {
				const topicData = await topics.getTopicsFields(postTids, ['tid', 'deleted', 'scheduled']);
				hiddenTids = new Set(
					topicData.filter(t => t.deleted || t.scheduled > Date.now()).map(t => t.tid)
				);
			}

			// Filter out posts and votes/shares targeting hidden posts
			if (hiddenTids.size) {
				const postTidMap = postsData.reduce((map, p) => {
					if (p.tid) map.set(p.pid, p.tid);
					return map;
				}, new Map());
				allActivities = allActivities.filter(({ type, value }) => {
					const pid = parseInt(value, 10);
					if (type === 'post') return !hiddenTids.has(postTidMap.get(pid));
					const targetTid = postTidMap.get(pid);
					return targetTid !== undefined ? !hiddenTids.has(targetTid) : true;
				});
			}
		}

		// Slice to perPage
		if (!paginate || before) {
			allActivities = allActivities.slice(-perPage);
		} else {
			allActivities = allActivities.slice(0, perPage);
		}
	}

	if (allActivities.length) {
		prev = `${nconf.get('url')}/uid/${uid}/outbox?before=${allActivities[0].score}`;
		next = `${nconf.get('url')}/uid/${uid}/outbox?after=${allActivities[allActivities.length - 1].score}`;

		const postsMap = (postsData || [])
			.filter(p => !hiddenTids.has(p.tid))
			.reduce((map, postData) => {
				map.set(postData.pid, postData);
				return map;
			}, new Map());

		activities = await Promise.all(allActivities.map(async ({ type, value: id }) => {
			switch (type) {
				case 'post': {
					const { activity } = await activitypub.mocks.activities.create(id, 0, postsMap.get(id));
					return activity;
				}

				case 'upvote': {
					return activitypub.mocks.activities.like(id, uid);
				}

				case 'downvote': {
					return activitypub.mocks.activities.dislike(id, uid);
				}

				case 'share': {
					const { activity } = await activitypub.mocks.activities.announce(id, uid);
					return activity;
				}
			}
		}));
	} else {
		activities = [];
	}

	res.status(200).json({
		'@context': 'https://www.w3.org/ns/activitystreams',
		id: `${nconf.get('url')}/uid/${uid}/outbox`,
		type: paginate ? 'OrderedCollectionPage' : 'OrderedCollection',
		totalItems,
		...(prev && { prev }),
		...(next && { next }),
		...(first && { first }),
		...(last && { last }),
		...(partOf && { partOf }),
		orderedItems: activities,
	});
};

Controller.getCategoryOutbox = async (req, res) => {
	const { cid } = req.params;
	const { page } = req.query;

	const allowed = await privileges.categories.can('topics:read', cid, req.uid);
	if (!allowed) {
		return helpers.formatApiResponse(404, res, new Error('[[error:no-category]]'));
	}

	const set = `cid:${cid}:pids`;
	const count = await db.sortedSetCard(set);
	const collection = await activitypub.helpers.generateCollection({
		set,
		count,
		page,
		perPage: 20,
		url: `${nconf.get('url')}/category/${cid}/outbox`,
	});
	if (collection.orderedItems) {
		const numericPids = collection.orderedItems.filter(pid => utils.isNumber(pid));
		const visiblePids = numericPids.length ?
			await privileges.posts.filter('topics:read', numericPids, req.uid || 0) : [];
		const visiblePidSet = new Set((visiblePids || []).map(pid => String(pid)));
		collection.orderedItems = collection.orderedItems.filter((pid) => {
			return !utils.isNumber(pid) || visiblePidSet.has(String(pid));
		});

		// hide pids (even reply pids) belonging to hidden/scheduled topics
		const numericVisiblePids = collection.orderedItems.filter(pid => utils.isNumber(pid));
		if (numericVisiblePids.length) {
			const postData = await posts.getPostsFields(numericVisiblePids, ['tid', 'deleted']);
			const tids = [...new Set(postData.filter(Boolean).map(post => post.tid).filter(Boolean))];
			const topicData = tids.length ?
				await topics.getTopicsFields(tids, ['tid', 'deleted', 'scheduled']) : [];
			const hiddenTids = new Set(topicData.filter(topic =>
				topic && (topic.deleted || topic.scheduled)).map(topic => topic.tid));
			const hiddenPids = new Set(postData.map((post, index) =>
				(post && (post.deleted || hiddenTids.has(post.tid))) ? String(numericVisiblePids[index]) : null)
				.filter(Boolean));
			if (hiddenPids.size) {
				collection.orderedItems = collection.orderedItems.filter(pid =>
					!utils.isNumber(pid) || !hiddenPids.has(String(pid)));
			}
		}

		collection.orderedItems = await Promise.all(collection.orderedItems.map(async (pid) => {
			let object;
			if (utils.isNumber(pid)) {
				const { activity } = await activitypub.mocks.activities.create(pid, 0);
				object = activity;
			} else {
				object = pid;
			}

			return {
				id: `${nconf.get('url')}/post/${encodeURIComponent(pid)}#activity/announce/cid/${cid}`,
				type: 'Announce',
				actor: `${nconf.get('url')}/category/${cid}`,
				to: [activitypub._constants.publicAddress],
				cc: [`${nconf.get('url')}/category/${cid}/followers`],
				object,
			};
		}));
	}

	res.status(200).json({
		'@context': 'https://www.w3.org/ns/activitystreams',
		...collection,
	});
};

Controller.getCategoryModerators = async (req, res) => {
	const { cid } = req.params;
	const uid = activitypub.helpers.isUri(req.uid) ? activitypub._constants.uid : req.uid;
	if (!await privileges.categories.can('read', cid, uid)) {
		// Indistinguishable from a non-existent category (see Assert.category)
		return helpers.formatApiResponse(404, res, new Error('[[error:no-category]]'));
	}

	const [moderatorUids] = await categories.getModeratorUids([cid]);
	const adminsAndGlobalMods = await groups.getMembersOfGroups(['administrators', groups.GLOBAL_MODERATORS]);
	const allModerators = [...new Set([...moderatorUids, ...adminsAndGlobalMods.flat()])];

	const actors = await Promise.all(allModerators.map(async (uid) => {
		return await activitypub.mocks.actors.user(uid);
	}));

	const collection = await activitypub.helpers.generateCollectionFromItems({
		items: actors,
		count: actors.length,
		page: 1,
		perPage: actors.length,
		url: `${nconf.get('url')}/category/${cid}/moderators`,
	});

	res.status(200).json({
		'@context': 'https://www.w3.org/ns/activitystreams',
		...collection,
	});
};

Controller.getAdmins = async (req, res) => {
	const adminsAndGlobalMods = await groups.getMembersOfGroups(['administrators', groups.GLOBAL_MODERATORS]);
	const adminUids = [...new Set(adminsAndGlobalMods.flat())];

	const actors = await Promise.all(adminUids.map(async (uid) => {
		return await activitypub.mocks.actors.user(uid);
	}));

	const collection = await activitypub.helpers.generateCollectionFromItems({
		items: actors,
		count: actors.length,
		page: 1,
		perPage: actors.length,
		url: `${nconf.get('url')}/actor/admins`,
	});

	res.status(200).json({
		'@context': 'https://www.w3.org/ns/activitystreams',
		...collection,
	});
};

Controller.postOutbox = async (req, res) => {
	// This is a client-to-server feature so it is deliberately not implemented at this time.
	res.sendStatus(405);
};

Controller.getInbox = async (req, res) => {
	// This is a client-to-server feature so it is deliberately not implemented at this time.
	res.sendStatus(405);
};

Controller.postInbox = async (req, res) => {
	// Note: underlying methods are internal use only, hence no exposure via src/api
	const method = String(req.body.type).toLowerCase();
	const originalBody = structuredClone(req.body);

	try {
		// Plugins may claim (and/or transparently rewrite) the activity before built-in handling
		const context = await plugins.hooks.fire(`filter:activitypub.${method}`, {
			req,
			activity: req.body,
			claimed: false,
		});
		if (context.claimed) {
			await activitypub.analytics.receipt(context.activity);
			return helpers.formatApiResponse(202, res);
		}
		req.body = context.activity;

		if (!activitypub.inbox.hasOwnProperty(method)) {
			activitypub.helpers.log(`[activitypub/inbox] Received Activity of type ${method} but unable to handle. Ignoring.`);
			return res.sendStatus(200);
		}

		await activitypub.inbox[method](req);
		await activitypub.analytics.receipt(req.body);
		await helpers.formatApiResponse(202, res);
	} catch (e) {
		// The error path must never echo back resolved object contents: object resolution may
		// have expanded private local objects (messages, restricted posts). Only a minimal
		// reference is sent back to the sender and stored in the error receipt.
		const minimize = (obj) => {
			if (!obj || typeof obj !== 'object') {
				return obj;
			}
			if (Array.isArray(obj)) {
				return obj.map(minimize);
			}
			return { id: obj.id, type: obj.type };
		};
		const safeBody = originalBody && typeof originalBody === 'object' ?
			{ ...originalBody, object: minimize(originalBody.object) } :
			originalBody;
		activitypub.analytics.receiptError(safeBody, e).catch(err => winston.error(err.stack));
		if (safeBody?.type && safeBody?.object && safeBody?.actor) {
			activitypub.inbox._reject(safeBody.type, safeBody.object, safeBody.actor);
		} else {
			helpers.formatApiResponse(500, res, e).catch(err => winston.error(err.stack));
		}
	}
};
