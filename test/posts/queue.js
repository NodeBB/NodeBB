'use strict';

const assert = require('assert');

const db = require('../mocks/databasemock');
const meta = require('../../src/meta');
const install = require('../../src/install');
const topics = require('../../src/topics');
const activitypub = require('../../src/activitypub');

const categories = require('../../src/categories');
const posts = require('../../src/posts');
const user = require('../../src/user');
const groups = require('../../src/groups');
const privileges = require('../../src/privileges');
const utils = require('../../src/utils');

describe('Post Queue', () => {
	let uid;
	let cid;

	before(async () => {
		uid = await user.create({
			username: 'queue test user',
			password: 'testpassword',
		});

		({ cid } = await categories.create({
			name: 'Queue Test Category',
			description: 'Test category for queue tests',
		}));
	});

	describe('addToQueue deduplication by pid', () => {
		// Full-suite isolation: other test files may leave items in post:queue.
		async function clearQueue() {
			const queue = await posts.getQueuedPosts({}, { metadata: false });
			await Promise.all(queue.map(q => posts.removeFromQueue(q.id)));
		}

		beforeEach(async () => {
			await clearQueue();
		});

		afterEach(async () => {
			await clearQueue();
		});

		it('should replace existing queue item when same pid is queued again', async () => {
			const pid = 'https://example.org/post/1';

			await posts.addToQueue({
				uid,
				cid,
				pid,
				title: 'first',
				timestamp: Date.now(),
				content: utils.generateUUID(),
			});

			const queue1 = await posts.getQueuedPosts();
			assert.strictEqual(queue1.length, 1);
			const firstId = queue1[0].id;

			await posts.addToQueue({
				uid,
				cid,
				pid,
				title: 'second',
				timestamp: Date.now(),
				content: utils.generateUUID(),
			});

			const queue2 = await posts.getQueuedPosts();
			assert.strictEqual(queue2.length, 1);
			assert.notStrictEqual(queue2[0].id, firstId);
			assert.strictEqual(queue2[0].data.title, 'second');
		});

		it('should allow different pids to coexist in the queue', async () => {
			await posts.addToQueue({
				uid,
				cid,
				pid: 'https://example.org/post/a',
				title: 'post a',
				timestamp: Date.now(),
				content: utils.generateUUID(),
			});

			await posts.addToQueue({
				uid,
				cid,
				pid: 'https://example.org/post/b',
				title: 'post b',
				timestamp: Date.now(),
				content: utils.generateUUID(),
			});

			const queue = await posts.getQueuedPosts();
			assert.strictEqual(queue.length, 2);
		});

		it('should not deduplicate items without a pid', async () => {
			await posts.addToQueue({
				uid,
				cid,
				title: 'no pid 1',
				timestamp: Date.now(),
				content: utils.generateUUID(),
			});

			await posts.addToQueue({
				uid,
				cid,
				title: 'no pid 2',
				timestamp: Date.now(),
				content: utils.generateUUID(),
			});

			const queue = await posts.getQueuedPosts();
			assert.strictEqual(queue.length, 2);
		});
	});

	describe('submitFromQueue opportunistic backfill', () => {
		let originalBackfill;

		before(async () => {
			meta.config.activitypubEnabled = 1;
			await install.giveWorldPrivileges();
		});

		beforeEach(() => {
			originalBackfill = activitypub.notes.backfill;
		});

		afterEach(async () => {
			activitypub.notes.backfill = originalBackfill;
			const queue = await posts.getQueuedPosts();
			await Promise.all(queue.map(q => posts.removeFromQueue(q.id)));
		});

		it('should trigger backfill for remote topics on approval', async () => {
			const remotePid = 'https://example.org/post/remote-1';
			let backfillCalled = false;
			let backfillArg;
			activitypub.notes.backfill = async (pid) => {
				backfillCalled = true;
				backfillArg = pid;
			};

			await posts.addToQueue({
				uid,
				cid,
				pid: remotePid,
				title: 'Remote topic',
				timestamp: Date.now(),
				content: '<p>remote content</p>',
			});

			const queue = await posts.getQueuedPosts();
			assert.strictEqual(queue.length, 1);

			const result = await posts.submitFromQueue(queue[0].id);

			// Wait for setImmediate to fire
			await new Promise(resolve => setImmediate(resolve));

			assert.ok(result.tid, 'topic was created');
			const mainPid = await topics.getTopicField(result.tid, 'mainPid');
			assert.ok(mainPid, 'topic has mainPid');
			assert.ok(!utils.isNumber(mainPid), 'mainPid is remote');
			assert.ok(backfillCalled, 'backfill was called');
			assert.strictEqual(backfillArg, mainPid, 'backfill was called with mainPid');
		});

		it('should not trigger backfill for local topics on approval', async () => {
			let backfillCalled = false;
			activitypub.notes.backfill = async () => {
				backfillCalled = true;
			};

			await posts.addToQueue({
				uid,
				cid,
				title: 'Local topic',
				timestamp: Date.now(),
				content: '<p>local content</p>',
			});

			const queue = await posts.getQueuedPosts();
			assert.strictEqual(queue.length, 1);

			const result = await posts.submitFromQueue(queue[0].id);

			// Wait for setImmediate to fire
			await new Promise(resolve => setImmediate(resolve));

			assert.ok(result.tid, 'topic was created');
			const mainPid = await topics.getTopicField(result.tid, 'mainPid');
			assert.ok(utils.isNumber(mainPid), 'mainPid is local');
			assert.ok(!backfillCalled, 'backfill was not called for local topic');
		});
	});

	describe('activitypub attached images', () => {
		let originalBackfill;

		before(async () => {
			meta.config.activitypubEnabled = 1;
			await install.giveWorldPrivileges();
		});

		beforeEach(() => {
			originalBackfill = activitypub.notes.backfill;
		});

		afterEach(async () => {
			activitypub.notes.backfill = originalBackfill;
			const queue = await posts.getQueuedPosts();
			await Promise.all(queue.map(q => posts.removeFromQueue(q.id)));
		});

		it('should surface _activitypub image and image attachments as thumbs', async () => {
			await posts.addToQueue({
				uid,
				cid,
				pid: 'https://example.org/post/img-1',
				title: 'Topic with images',
				timestamp: Date.now(),
				content: '<p>test content for queue</p>',
				_activitypub: {
					image: 'https://example.org/images/primary.jpg',
					attachment: [
						{ type: 'Image', url: 'https://example.org/images/secondary.jpg', mediaType: 'image/jpeg' },
						{ type: 'Audio', url: 'https://example.org/audio/song.mp3', mediaType: 'audio/mpeg' },
					],
				},
			});

			const queue = await posts.getQueuedPosts();
			assert.strictEqual(queue.length, 1);
			assert.deepStrictEqual(queue[0].data.thumbs, [
				'https://example.org/images/primary.jpg',
				'https://example.org/images/secondary.jpg',
			]);
		});

		it('should include Mastodon-style Document-type image attachments (mediaType-based)', async () => {
			await posts.addToQueue({
				uid,
				cid,
				pid: 'https://example.org/post/img-doc',
				title: 'Mastodon doc attachment',
				timestamp: Date.now(),
				content: '<p>test content for queue</p>',
				_activitypub: {
					attachment: [
						{ type: 'Document', url: 'https://media.example.org/original/b063e35546e57dcf.png', mediaType: 'image/png' },
					],
				},
			});

			const queue = await posts.getQueuedPosts();
			assert.deepStrictEqual(queue[0].data.thumbs, ['https://media.example.org/original/b063e35546e57dcf.png']);
		});

		it('should deduplicate an image present in both image and attachment', async () => {
			const url = 'https://example.org/images/only.jpg';
			await posts.addToQueue({
				uid,
				cid,
				pid: 'https://example.org/post/img-2',
				title: 'Dedup topic',
				timestamp: Date.now(),
				content: '<p>test content for queue</p>',
				_activitypub: {
					image: url,
					attachment: [{ type: 'Image', url, mediaType: 'image/jpeg' }],
				},
			});

			const queue = await posts.getQueuedPosts();
			assert.deepStrictEqual(queue[0].data.thumbs, [url]);
		});

		it('should not affect thumbs of local (non-AP) posts', async () => {
			await posts.addToQueue({
				uid,
				cid,
				title: 'Local topic',
				timestamp: Date.now(),
				content: '<p>test content for queue</p>',
			});

			const queue = await posts.getQueuedPosts();
			assert.strictEqual(queue.length, 1);
			assert.strictEqual(queue[0].data.thumbs, undefined);
		});

		it('should persist edited thumbs and create topic with them on submit', async () => {
			const activitypub = require('../../src/activitypub');
			activitypub.notes.backfill = async () => {};

			await posts.addToQueue({
				uid,
				cid,
				pid: 'https://example.org/post/img-3',
				title: 'Submit topic',
				timestamp: Date.now(),
				content: '<p>test content for queue</p>',
				_activitypub: {
					image: 'https://example.org/images/primary.jpg',
					attachment: [{ type: 'Image', url: 'https://example.org/images/secondary.jpg', mediaType: 'image/jpeg' }],
				},
			});

			const queue = await posts.getQueuedPosts();
			const id = queue[0].id;

			// remove one thumb via editQueuedContent, as the frontend does
			await posts.editQueuedContent(uid, {
				id,
				thumbs: ['https://example.org/images/primary.jpg'],
			});

			const result = await posts.submitFromQueue(id);
			assert.ok(result.tid, 'topic was created');

			const thumbs = await topics.getTopicField(result.tid, 'thumbs');
			assert.deepStrictEqual(thumbs, ['https://example.org/images/primary.jpg']);
		});
	});

	describe('queue id existence oracle', () => {
		const api = require('../../src/api');
		let otherUid;
		let queueId;

		before(async () => {
			otherUid = await user.create({
				username: 'queue oracle user',
				password: 'testpassword',
			});

			await posts.addToQueue({
				uid,
				cid,
				pid: 'https://example.org/post/oracle',
				title: 'Oracle test',
				timestamp: Date.now(),
				content: '<p>oracle test content</p>',
			});

			const queue = await posts.getQueuedPosts();
			queueId = queue.find(q => q.data.pid === 'https://example.org/post/oracle').id;
		});

		after(async () => {
			await posts.removeFromQueue(queueId);
		});

		async function expectNoPost(promise) {
			try {
				await promise;
				assert.fail('expected [[error:no-post]]');
			} catch (e) {
				assert.strictEqual(e.message, '[[error:no-post]]');
			}
		}

		it('should respond no-post for a missing queue id when editing directly', async () => {
			await expectNoPost(posts.editQueuedContent(otherUid, {
				id: `topic-${Date.now() + 1000000}`,
				content: 'x',
			}));
		});

		it('should respond no-post (not no-privileges) for an existing queue id when editing directly', async () => {
			await expectNoPost(posts.editQueuedContent(otherUid, {
				id: queueId,
				content: 'x',
			}));
		});

		it('should respond no-post for a missing queue id via the API (PUT)', async () => {
			await expectNoPost(api.posts.editQueuedPost({ uid: otherUid }, {
				id: `topic-${Date.now() + 1000000}`,
				content: 'x',
			}));
		});

		it('should respond no-post (not no-privileges) for an existing queue id via the API (PUT)', async () => {
			await expectNoPost(api.posts.editQueuedPost({ uid: otherUid }, {
				id: queueId,
				content: 'x',
			}));
		});

		it('should still allow the owner to edit their own queued post', async () => {
			await api.posts.editQueuedPost({ uid }, {
				id: queueId,
				content: '<p>edited by owner</p>',
			});

			const item = await posts.getFromQueue(queueId);
			assert.strictEqual(item.data.content, '<p>edited by owner</p>');
		});
	});

	describe('topic cid edit validation', () => {
		const api = require('../../src/api');
		let authorUid;
		let adminUid;
		let postCid;
		let altCid;
		let lockedCid;
		let queueId;

		before(async () => {
			authorUid = await user.create({ username: 'cid-author-' + utils.generateUUID().slice(0, 6), password: 'testpassword' });
			adminUid = await user.create({ username: 'cid-admin-' + utils.generateUUID().slice(0, 6), password: 'testpassword' });
			await groups.join('administrators', adminUid);
			({ cid: postCid } = await categories.create({ name: 'Queue Edit Source ' + utils.generateUUID().slice(0, 6) }));
			({ cid: altCid } = await categories.create({ name: 'Queue Edit Alt ' + utils.generateUUID().slice(0, 6) }));
			({ cid: lockedCid } = await categories.create({ name: 'Queue Edit Locked ' + utils.generateUUID().slice(0, 6) }));
			await privileges.categories.rescind(['groups:topics:create'], lockedCid, 'registered-users');
		});

		beforeEach(async () => {
			const { id } = await posts.addToQueue({
				uid: authorUid,
				cid: postCid,
				title: 'A queued topic',
				timestamp: Date.now(),
				content: 'A perfectly ordinary content string',
			});
			queueId = id;
		});

		afterEach(async () => {
			await posts.removeFromQueue(queueId);
		});

		after(() => privileges.categories.give(['groups:topics:create'], lockedCid, 'registered-users'));

		it('should keep the queued cid when the author retargets to a category they cannot post in', async () => {
			await assert.rejects(
				() => posts.editQueuedContent(authorUid, { id: queueId, cid: lockedCid }),
				{ message: '[[error:no-privileges]]' }
			);
			const item = await posts.getFromQueue(queueId);
			assert.strictEqual(String(item.data.cid), String(postCid));
		});

		it('should reject junk cid values for a queued topic', async () => {
			for (const junk of ['-1', '99999', 0, '0', -1.5, 'xyz', { a: 1 }]) {
				// eslint-disable-next-line no-await-in-loop
				await assert.rejects(
					() => posts.editQueuedContent(authorUid, { id: queueId, cid: junk }),
					{ message: '[[error:invalid-cid]]' },
					`expected invalid-cid for cid=${JSON.stringify(junk)}`
				);
			}
			const item = await posts.getFromQueue(queueId);
			assert.strictEqual(String(item.data.cid), String(postCid));
		});

		it('should reject invalid cids via the PUT API', async () => {
			await assert.rejects(
				() => api.posts.editQueuedPost({ uid: authorUid }, { id: queueId, cid: '99999' }),
				{ message: '[[error:invalid-cid]]' }
			);
			await assert.rejects(
				() => api.posts.editQueuedPost({ uid: authorUid }, { id: queueId, cid: String(lockedCid) }),
				{ message: '[[error:no-privileges]]' }
			);
			const item = await posts.getFromQueue(queueId);
			assert.strictEqual(String(item.data.cid), String(postCid));
		});

		it('should allow the author to retarget to a category they can post in', async () => {
			await posts.editQueuedContent(authorUid, { id: queueId, cid: altCid });
			const item = await posts.getFromQueue(queueId);
			assert.strictEqual(String(item.data.cid), String(altCid));
		});

		it('should let an admin retarget to any existing category', async () => {
			await posts.editQueuedContent(adminUid, { id: queueId, cid: lockedCid });
			const item = await posts.getFromQueue(queueId);
			assert.strictEqual(String(item.data.cid), String(lockedCid));

			// submit-time privilege checks still block posting into a category the author cannot use
			await assert.rejects(() => posts.submitFromQueue(queueId), { message: '[[error:no-privileges]]' });
		});

		it('should ignore cid edits on a reply queue item', async () => {
			const { topicData } = await topics.post({
				uid: authorUid,
				cid: postCid,
				title: 'Reply source topic',
				content: 'The topic this queued reply belongs to',
			});
			const { id } = await posts.addToQueue({ uid: authorUid, tid: topicData.tid, content: 'A queued reply' });
			await posts.editQueuedContent(authorUid, { id, cid: lockedCid });
			const item = await posts.getFromQueue(id);
			assert.strictEqual(item.type, 'reply');
			assert.strictEqual(item.data.cid, undefined);
			await posts.removeFromQueue(id);
		});
	});

	describe('crosspost queue hardening', () => {
		let tid;
		let destCid;
		let otherCid;
		let sourceUid;
		let userUid;
		let adminUid;
		let previousPostQueue;

		before(async () => {
			previousPostQueue = meta.config.postQueue;
			meta.config.postQueue = 1;
			const srcCategory = await categories.create({ name: 'Crosspost Source ' + utils.generateUUID().slice(0, 6) });
			({ cid: destCid } = await categories.create({ name: 'Crosspost Destination ' + utils.generateUUID().slice(0, 6) }));
			({ cid: otherCid } = await categories.create({ name: 'Crosspost Other ' + utils.generateUUID().slice(0, 6) }));
			adminUid = await user.create({ username: 'xpost-admin-' + utils.generateUUID().slice(0, 6), password: 'testpassword' });
			await groups.join('administrators', adminUid);
			sourceUid = await user.create({ username: 'xpost-src-' + utils.generateUUID().slice(0, 6), password: 'testpassword' });
			const { topicData } = await topics.post({
				uid: sourceUid,
				cid: srcCategory.cid,
				title: 'Crosspost source topic',
				content: 'This is the source topic that will be crossposted.',
			});
			tid = topicData.tid;
			userUid = await user.create({ username: 'xpost-user-' + utils.generateUUID().slice(0, 6), password: 'testpassword' });
			await user.setUserField(userUid, 'joindate', Date.now() - 86400000);
		});

		after(() => {
			meta.config.postQueue = previousPostQueue;
		});

		afterEach(async () => {
			const ids = await db.getSortedSetRange('post:queue', 0, -1);
			await Promise.all(ids.map((id) => db.delete(`post:queue:${id}`)));
			await db.delete('post:queue');
		});

		it('should queue an internal system crosspost (uid 0)', async () => {
			const result = await posts.addToQueue({ uid: 0, tid, title: 'shared topic', crosspostCid: destCid });
			assert.strictEqual(result.queued, true);
			assert.strictEqual(result.type, 'crosspost');
		});

		it('should queue a crosspost via topics.crossposts.queue', async () => {
			await topics.crossposts.queue(tid, destCid, 0);
			const queue = await posts.getQueuedPosts();
			assert.strictEqual(queue.length, 1);
			assert.strictEqual(queue[0].type, 'crosspost');
		});

		it('should reject a crosspost with a non-existent source topic', async () => {
			await assert.rejects(
				() => posts.addToQueue({ uid: 0, tid: 999999, title: 'x', crosspostCid: destCid }),
				{ message: '[[error:no-topic]]' }
			);
		});

		it('should reject a crosspost with a non-existent destination category', async () => {
			await assert.rejects(
				() => posts.addToQueue({ uid: 0, tid, title: 'x', crosspostCid: 999999 }),
				{ message: '[[error:invalid-cid]]' }
			);
		});

		it('should reject junk crosspostCid values', async () => {
			const junkValues = [null, 999999, -1, 0, '0', -1.5, 'xyz', { a: 1 }, [1, 2], true];
			for (const junk of junkValues) {
				// eslint-disable-next-line no-await-in-loop
				await assert.rejects(
					() => posts.addToQueue({ uid: 0, tid, title: 'x', crosspostCid: junk }),
					{ message: '[[error:invalid-cid]]' },
					`expected invalid-cid for crosspostCid=${JSON.stringify(junk)}`
				);
			}
		});

		it('should reject a crosspost payload without a source tid', async () => {
			await assert.rejects(
				() => posts.addToQueue({ uid: 0, title: 'x', crosspostCid: destCid }),
				{ message: '[[error:invalid-type]]' }
			);
		});

		it('should reject a payload that mixes cid and crosspostCid', async () => {
			await assert.rejects(
				() => posts.addToQueue({ uid: 0, tid, cid: destCid, title: 'x', crosspostCid: destCid }),
				{ message: '[[error:invalid-type]]' }
			);
		});

		it('should allow a queued crosspost for a user with topics:crosspost', async () => {
			const result = await posts.addToQueue({ uid: userUid, tid, title: 'x', crosspostCid: destCid });
			assert.strictEqual(result.queued, true);
			assert.strictEqual(result.type, 'crosspost');
		});

		it('should reject a crosspost from a user without topics:crosspost', async () => {
			await privileges.categories.rescind(['groups:topics:crosspost'], destCid, 'registered-users');
			try {
				await assert.rejects(
					() => posts.addToQueue({ uid: userUid, tid, title: 'x', crosspostCid: destCid }),
					{ message: '[[error:no-privileges]]' }
				);
			} finally {
				await privileges.categories.give(['groups:topics:crosspost'], destCid, 'registered-users');
			}
		});

		it('should validate the destination before checking privileges', async () => {
			await privileges.categories.rescind(['groups:topics:crosspost'], destCid, 'registered-users');
			try {
				await assert.rejects(
					() => posts.addToQueue({ uid: userUid, tid, title: 'x', crosspostCid: 999999 }),
					{ message: '[[error:invalid-cid]]' }
				);
			} finally {
				await privileges.categories.give(['groups:topics:crosspost'], destCid, 'registered-users');
			}
		});

		it('should reject a remote category URI from a non-system user', async () => {
			for (const uri of ['https://remote.example/category/1', 'not-a-uri', '']) {
				// eslint-disable-next-line no-await-in-loop
				await assert.rejects(
					() => posts.addToQueue({ uid: userUid, tid, title: 'x', crosspostCid: uri }),
					{ message: '[[error:invalid-cid]]' },
					`expected invalid-cid for crosspostCid=${JSON.stringify(uri)}`
				);
			}
		});

		it('should let a destination category moderator act on a queued crosspost', async () => {
			const { id } = await posts.addToQueue({ uid: 0, tid, title: 'x', crosspostCid: destCid });
			const modUid = await user.create({ username: 'xpost-mod-' + utils.generateUUID().slice(0, 6), password: 'testpassword' });
			await privileges.categories.give(['moderate'], destCid, [modUid]);
			try {
				assert.strictEqual(await posts.canEditQueue(modUid, { id }, 'accept'), true);
			} finally {
				await privileges.categories.rescind(['moderate'], destCid, [modUid]);
			}
		});

		it('should not let another category\'s moderator act on a queued crosspost', async () => {
			const { id } = await posts.addToQueue({ uid: 0, tid, title: 'x', crosspostCid: destCid });
			const modUid = await user.create({ username: 'xpost-mod-' + utils.generateUUID().slice(0, 6), password: 'testpassword' });
			await privileges.categories.give(['moderate'], otherCid, [modUid]);
			try {
				assert.strictEqual(await posts.canEditQueue(modUid, { id }, 'accept'), false);
			} finally {
				await privileges.categories.rescind(['moderate'], otherCid, [modUid]);
			}
		});

		it('should ignore crosspostCid when editing a queued topic', async () => {
			const { id } = await posts.addToQueue({
				uid: userUid,
				cid: destCid,
				title: 'A queued topic',
				content: 'A perfectly ordinary content string',
			});
			await posts.editQueuedContent(userUid, { id, crosspostCid: 'https://remote.example/category/2' });
			const item = await posts.getFromQueue(id);
			assert.strictEqual(item.type, 'topic');
			assert.strictEqual(item.data.crosspostCid, undefined);
			assert.strictEqual(String(item.data.cid), String(destCid));
		});

		it('should reject negative destinations even when `category:-1` exists', async () => {
			// ActivityPub topic creation writes `category:-1` (the uncategorized sentinel), which
			// makes `categories.exists(-1)` truthy later in a full test run
			await db.setObject('category:-1', { cid: -1, name: 'uncategorized' });
			try {
				assert.strictEqual(await categories.exists(-1), true);
				await assert.rejects(
					() => posts.addToQueue({ uid: 0, tid, title: 'x', crosspostCid: -1 }),
					{ message: '[[error:invalid-cid]]' }
				);
			} finally {
				await db.delete('category:-1');
			}
		});

		it('should validate crosspostCid when editing a queued crosspost', async () => {
			const { id } = await posts.addToQueue({ uid: 0, tid, title: 'x', crosspostCid: destCid });
			for (const junk of [999999, -1, 0, 'junk', 'https://remote.example/category/2']) {
				// eslint-disable-next-line no-await-in-loop
				await assert.rejects(
					() => posts.editQueuedContent(adminUid, { id, crosspostCid: junk }),
					{ message: '[[error:invalid-cid]]' },
					`expected invalid-cid for crosspostCid=${JSON.stringify(junk)}`
				);
			}
			await posts.editQueuedContent(adminUid, { id, crosspostCid: otherCid });
			const item = await posts.getFromQueue(id);
			assert.strictEqual(item.data.crosspostCid, String(otherCid));
		});

		it('should not render a stray crosspostCid on a non-crosspost item', async () => {
			// Simulate a queue row written before `editQueuedContent` stopped accepting it
			const { id } = await posts.addToQueue({
				uid: userUid,
				cid: destCid,
				title: 'A queued topic',
				content: 'A perfectly ordinary content string',
			});
			const stored = JSON.parse(await db.getObjectField(`post:queue:${id}`, 'data'));
			stored.crosspostCid = String(otherCid);
			await db.setObjectField(`post:queue:${id}`, 'data', JSON.stringify(stored));

			const queue = await posts.getQueuedPosts();
			const item = queue.find(entry => entry.id === id);
			assert.strictEqual(item.type, 'topic');
			assert.strictEqual(item.data.crosspostCid, undefined);
			assert.strictEqual(item.crosspostCategory, undefined);
			assert.strictEqual(String(item.topic.cid), String(destCid));
		});
	});
});
