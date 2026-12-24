'use strict';

const assert = require('assert');
const nconf = require('nconf');

const db = require('../mocks/databasemock');
const meta = require('../../src/meta');
const user = require('../../src/user');
const categories = require('../../src/categories');
const topics = require('../../src/topics');
const posts = require('../../src/posts');
const messaging = require('../../src/messaging');
const privileges = require('../../src/privileges');
const activitypub = require('../../src/activitypub');
const middleware = require('../../src/middleware/activitypub');
const activitypubControllers = require('../../src/controllers/activitypub');
const utils = require('../../src/utils');

describe('ActivityPub inbox object resolution', () => {
	const remoteActor = 'https://example.org/user/attacker';
	const secret = 'private-message-secret-content';

	let uid;
	let memberUid;
	let cid;
	let mainPid;
	let scheduledPid;
	let deletedPid;
	let restrictedCid;
	let restrictedPid;
	let roomId;
	let mid;

	before(async () => {
		meta.config.activitypubAllowLoopback = 1;

		uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
		memberUid = await user.create({ username: utils.generateUUID().slice(0, 10) });
		({ cid } = await categories.create({ name: utils.generateUUID() }));

		({ postData: { pid: mainPid } } = await topics.post({
			cid, uid, title: utils.generateUUID(), content: 'public post content',
		}));

		({ postData: { pid: scheduledPid } } = await topics.post({
			cid, uid, title: utils.generateUUID(), content: 'scheduled content', timestamp: Date.now() + 86400000,
		}));

		({ postData: { pid: deletedPid } } = await topics.post({
			cid, uid, title: utils.generateUUID(), content: 'deleted content',
		}));
		await posts.delete(deletedPid, uid);

		restrictedCid = (await categories.create({ name: utils.generateUUID() })).cid;
		restrictedPid = (await topics.post({ cid: restrictedCid, uid, title: utils.generateUUID(), content: 'restricted content' })).postData.pid;
		await privileges.categories.rescind(['groups:topics:read'], [restrictedCid], ['fediverse']);

		roomId = await messaging.newRoom(uid, { uids: [memberUid] });
		const message = await messaging.sendMessage({ uid, roomId, content: secret });
		mid = message.mid;
	});

	after(async () => {
		await privileges.categories.give(['groups:topics:read'], [restrictedCid], ['fediverse']);
	});

	const postUrl = pid => `${nconf.get('url')}/post/${pid}`;
	const messageUrl = () => `${nconf.get('url')}/message/${mid}`;

	describe('resolveObjects visibility gating', () => {
		it('should resolve a publicly readable post for a remote actor', async () => {
			const resolved = await activitypub.helpers.resolveObjects(postUrl(mainPid), remoteActor);
			assert.strictEqual(resolved.id, postUrl(mainPid));
		});

		it('should resolve a post via a local user actor URL using that user\'s privileges', async () => {
			const resolved = await activitypub.helpers.resolveObjects(postUrl(restrictedPid), `${nconf.get('url')}/uid/${uid}`);
			assert.strictEqual(resolved.id, postUrl(restrictedPid));
		});

		it('should not resolve posts in categories the caller cannot read', async () => {
			await assert.rejects(
				activitypub.helpers.resolveObjects(postUrl(restrictedPid), remoteActor),
				/invalid-id/,
			);
			// A caller with read access (registered user) can still resolve it
			const resolved = await activitypub.helpers.resolveObjects(postUrl(restrictedPid), uid);
			assert.strictEqual(resolved.id, postUrl(restrictedPid));
		});

		it('should not resolve deleted posts', async () => {
			await assert.rejects(
				activitypub.helpers.resolveObjects(postUrl(deletedPid), uid),
				/invalid-id/,
			);
		});

		it('should not resolve scheduled (unpublished) topics', async () => {
			await assert.rejects(
				activitypub.helpers.resolveObjects(postUrl(scheduledPid), uid),
				/invalid-id/,
			);
			await assert.rejects(
				activitypub.helpers.resolveObjects(postUrl(scheduledPid), remoteActor),
				/invalid-id/,
			);
		});

		it('should not resolve private messages for remote actors or unknown callers', async () => {
			await assert.rejects(
				activitypub.helpers.resolveObjects(messageUrl(), remoteActor),
				/invalid-id/,
			);
			await assert.rejects(
				activitypub.helpers.resolveObjects(messageUrl()),
				/invalid-id/,
			);
		});

		it('should resolve private messages for room members', async () => {
			const resolved = await activitypub.helpers.resolveObjects(messageUrl(), memberUid);
			assert.strictEqual(resolved.id, messageUrl());
			assert(resolved.content.includes(secret));
		});

		it('should resolve private messages via a local user actor URL of a room member', async () => {
			const resolved = await activitypub.helpers.resolveObjects(messageUrl(), `${nconf.get('url')}/uid/${memberUid}`);
			assert.strictEqual(resolved.id, messageUrl());
		});

		it('should reject the whole batch if any reference is not resolvable', async () => {
			await assert.rejects(
				activitypub.helpers.resolveObjects([postUrl(mainPid), messageUrl()], remoteActor),
				/invalid-id/,
			);
		});
	});

	describe('resolveObjects middleware', () => {
		const buildRes = () => ({ statusCode: null, sendStatus(code) { this.statusCode = code; } });

		it('should refuse to resolve a private message reference for a remote actor', async () => {
			const req = { uid: remoteActor, body: { type: 'Update', object: messageUrl() } };
			const res = buildRes();
			let nextCalled = false;
			await middleware.resolveObjects(req, res, () => { nextCalled = true; });
			assert.strictEqual(res.statusCode, 424);
			assert.strictEqual(nextCalled, false);
			assert.strictEqual(req.body.object, messageUrl()); // left unresolved
		});

		it('should resolve a private message reference for a room member', async () => {
			const req = { uid: memberUid, body: { type: 'Update', object: messageUrl() } };
			const res = buildRes();
			let nextCalled = false;
			await middleware.resolveObjects(req, res, () => { nextCalled = true; });
			assert.strictEqual(res.statusCode, null);
			assert(nextCalled);
			assert.strictEqual(req.body.object.id, messageUrl());
			assert(req.body.object.content.includes(secret));
		});
	});

	describe('postInbox error path', () => {
		it('should not echo resolved object contents back to the sender on rejection', async () => {
			const originalUpdate = activitypub.inbox.update;
			const originalSend = activitypub.send;
			const sent = [];
			activitypub.inbox.update = async () => {
				throw new Error('[[error:activitypub.origin-mismatch]]');
			};
			activitypub.send = async (type, id, targets, payload) => {
				sent.push({ type, targets, payload });
			};

			try {
				const body = {
					id: 'https://example.org/activity/leak-attempt',
					type: 'Update',
					actor: remoteActor,
					object: {
						id: messageUrl(),
						type: 'Note',
						content: secret,
						to: ['https://example.org/user/victim'],
					},
				};
				await activitypubControllers.postInbox({ body, uid: remoteActor }, { sendStatus: () => {} });
			} finally {
				activitypub.inbox.update = originalUpdate;
				activitypub.send = originalSend;
			}

			assert.strictEqual(sent.length, 1);
			const sentPayload = sent[0].payload;
			assert.deepStrictEqual(sent[0].targets, remoteActor);
			assert.strictEqual(sentPayload.type, 'Reject');
			const json = JSON.stringify(sentPayload);
			assert(!json.includes(secret), 'resolved object content must not be echoed back to the sender');
			assert.deepStrictEqual(sentPayload.object.object, { id: messageUrl(), type: 'Note' });
		});

		it('should not leave an error from saving the error receipt unhandled', async () => {
			const originalUpdate = activitypub.inbox.update;
			const originalSend = activitypub.send;
			const originalReceiptError = activitypub.analytics.receiptError;
			activitypub.inbox.update = async () => {
				throw new Error('[[error:activitypub.origin-mismatch]]');
			};
			activitypub.send = async () => {};
			activitypub.analytics.receiptError = async () => {
				throw new Error('saving the receipt failed');
			};
			let unhandled = 0;
			const count = () => { unhandled += 1; };
			process.on('unhandledRejection', count);

			try {
				const body = {
					id: 'https://example.org/activity/receipt',
					type: 'Update',
					actor: remoteActor,
					object: { id: messageUrl(), type: 'Note' },
				};
				await activitypubControllers.postInbox({ body, uid: remoteActor }, { sendStatus: () => {} });
				await new Promise((resolve) => {
					setImmediate(resolve);
				});
			} finally {
				process.off('unhandledRejection', count);
				activitypub.inbox.update = originalUpdate;
				activitypub.send = originalSend;
				activitypub.analytics.receiptError = originalReceiptError;
			}
			assert.strictEqual(unhandled, 0);
		});
	});
});