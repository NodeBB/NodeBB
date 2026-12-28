'use strict';

const assert = require('assert');
const nconf = require('nconf');

const db = require('../mocks/databasemock');
const meta = require('../../src/meta');
const install = require('../../src/install');
const user = require('../../src/user');
const categories = require('../../src/categories');
const topics = require('../../src/topics');
const posts = require('../../src/posts');
const privileges = require('../../src/privileges');
const messaging = require('../../src/messaging');
const notifications = require('../../src/notifications');
const activitypub = require('../../src/activitypub');
const utils = require('../../src/utils');

const helpers = require('./helpers');

describe('Inbox', () => {
	before(async () => {
		meta.config.activitypubEnabled = 1;
		await install.giveWorldPrivileges();

		// Prevent real outbound requests (serve objects from the AP cache)
		helpers.mocks.mockRequests();
	});

	after(() => {
		helpers.mocks.restoreRequests();
	});

	describe('Inbox handling', () => {
		describe('helper self-check', () => {
			it('should generate a Like activity', () => {
				const object = utils.generateUUID();
				const { id: actor } = helpers.mocks.person();
				const { activity } = helpers.mocks.like({
					object,
					actor,
				});

				assert.deepStrictEqual(activity, {
					'@context': 'https://www.w3.org/ns/activitystreams',
					id: `${helpers.mocks._baseUrl}/like/${encodeURIComponent(object)}`,
					type: 'Like',
					actor,
					object,
				});
			});

			it('should generate an Announce activity wrapping a Like activity', () => {
				const object = utils.generateUUID();
				const { id: actor } = helpers.mocks.person();
				const { activity: like } = helpers.mocks.like({
					object,
					actor,
				});
				const { id: gActor } = helpers.mocks.group();
				const { activity } = helpers.mocks.announce({
					actor: gActor,
					object: like,
				});

				assert.deepStrictEqual(activity, {
					'@context': 'https://www.w3.org/ns/activitystreams',
					id: `${helpers.mocks._baseUrl}/announce/${encodeURIComponent(like.id)}`,
					type: 'Announce',
					to: [ 'https://www.w3.org/ns/activitystreams#Public' ],
					cc: [
						`${gActor}/followers`,
					],
					actor: gActor,
					object: like,
				});
			});
		});

		describe('from a banned account', () => {
			before(async function () {
				const { id: bannedUid } = helpers.mocks.person();
				this.bannedUid = bannedUid;

				const { note } = helpers.mocks.note({
					attributedTo: bannedUid,
				});

				const uid = await user.create({ username: utils.generateUUID() });
				const { id: boosterUid } = helpers.mocks.person();
				await db.sortedSetAdd(`followersRemote:${boosterUid}`, Date.now(), uid);
				const { activity } = helpers.mocks.announce({
					actor: boosterUid,
					object: note,
				});
				this.activity = activity;
				this.pid = note.id;

				await user.bans.ban(bannedUid, 0, 'testing');
			});

			it('should list the remote user as banned, when queried', async function () {
				const isBanned = await user.bans.isBanned(this.bannedUid);
				assert.strictEqual(isBanned, true);
			});

			// Can't actually test the middleware because I can't sign a request for a test

			it('should not assert a note if authored by a banned user (boosted by third-party)', async function () {
				await activitypub.inbox.announce({
					body: this.activity,
				});

				const exists = await posts.exists(this.pid);
				assert.strictEqual(exists, false);
			});
		});

		describe('Create', () => {
			let uid;

			before(async () => {
				uid = await user.create({ username: utils.generateUUID() });
			});

			describe('(Note)', () => {
				it('should create a new topic in cid -1', async () => {
					const { note, id } = helpers.mocks.note();
					const { activity } = helpers.mocks.create(note);

					await db.sortedSetAdd(`followersRemote:${note.attributedTo}`, Date.now(), uid);
					await activitypub.inbox.create({ body: activity });

					assert(await posts.exists(id));

					const cid = await posts.getCidByPid(id);
					assert.strictEqual(cid, -1);
				});

				it('should not append to the tids_read sorted set', async () => {
					const { note, id } = helpers.mocks.note();
					const { activity } = helpers.mocks.create(note);

					await db.sortedSetAdd(`followersRemote:${note.attributedTo}`, Date.now(), uid);
					await activitypub.inbox.create({ body: activity });

					const exists = await db.exists(`uid:${note.attributedTo}:tids_read`);
					assert(!exists);
				});

				it('should create a new topic in a remote category if addressed (category same-origin)', async () => {
					const { id: remoteCid } = helpers.mocks.group();
					const { note, id } = helpers.mocks.note({
						audience: [remoteCid],
					});
					const { activity } = helpers.mocks.create(note);

					await activitypub.inbox.create({ body: activity });

					assert(await posts.exists(id));

					const cid = await posts.getCidByPid(id);
					assert.strictEqual(cid, remoteCid);
				});

				it('should create a new topic in cid -1 if a non-same origin remote category is addressed', async function () {
					const uid = await user.create({ username: utils.generateUUID() });
					const { id: remoteCid } = helpers.mocks.group({
						id: `https://example.com/${utils.generateUUID()}`,
					});
					const { note, id } = helpers.mocks.note({
						to: [remoteCid, activitypub._constants.publicAddress],
					});
					const { activity } = helpers.mocks.create(note);
					try {
						await activitypub.inbox.create({ uid, body: activity });
					} catch (err) {
						assert(false);
					}

					assert(await posts.exists(id));
					const cid = await posts.getCidByPid(id);
					assert.strictEqual(cid, -1);
				});
			});

			describe('(Question)', () => {
				it('Mocks.post should preserve FEP-9967 poll fields in _activitypub', async () => {
					// Minimal Question — core only needs to pass the poll fields through;
					// full poll fixtures live in the poll plugin's test suite.
					const question = {
						id: 'https://example.org/object/question',
						url: 'https://example.org/object/question',
						type: 'Question',
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						attributedTo: 'https://example.org/user/foobar',
						name: 'Test question',
						content: '<p>Test question</p>',
						published: new Date().toISOString(),
						oneOf: [
							{ type: 'Note', name: 'Option A', replies: { type: 'Collection', totalItems: 3 } },
							{ type: 'Note', name: 'Option B', replies: { type: 'Collection', totalItems: 7 } },
						],
						endTime: new Date().toISOString(),
						votersCount: 10,
					};
					const payload = await activitypub.mocks.post(question);
					assert(payload._activitypub, '_activitypub should exist');
					assert(Array.isArray(payload._activitypub.oneOf), 'oneOf should be preserved');
					assert.strictEqual(payload._activitypub.oneOf.length, 2);
					assert(payload._activitypub.endTime, 'endTime should be preserved');
					assert.strictEqual(payload._activitypub.votersCount, 10);
				});
			});
		});

		describe('attributedTo validation', () => {
			describe('private messages (non-public)', () => {
				before(async function () {
					await privileges.global.give(['groups:chat', 'groups:chat:privileged'], 'fediverse');
					this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				});

				it('should not create a message when attributedTo is numeric', async () => {
					const { note } = helpers.mocks.note({
						attributedTo: 1,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						object: note,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await messaging.messageExists(note.id), false);
				});

				it('should not create a message when attributedTo is null', async () => {
					const { note } = helpers.mocks.note({
						attributedTo: null,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						object: note,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await messaging.messageExists(note.id), false);
				});

				it('should not create a message when attributedTo is boolean', async () => {
					const { note } = helpers.mocks.note({
						attributedTo: true,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						object: note,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await messaging.messageExists(note.id), false);
				});

				it('should not create a message when attributedTo is non-URI string', async () => {
					const { note } = helpers.mocks.note({
						attributedTo: 'not-a-uri',
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						object: note,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await messaging.messageExists(note.id), false);
				});

				it('should not create a message when attributedTo is an array of non-URI values', async () => {
					const { note } = helpers.mocks.note({
						attributedTo: [1, 'not-a-uri'],
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						object: note,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await messaging.messageExists(note.id), false);
				});

				it('should not create a message when attributedTo is an object-wrapped array naming another origin', async function () {
					const { id: victim } = helpers.mocks.person({ id: `https://victim.example/user/${utils.generateUUID()}` });
					const { id: attacker } = helpers.mocks.person({ id: `https://attacker.example/user/${utils.generateUUID()}` });
					const { note } = helpers.mocks.note({
						attributedTo: { id: [victim] },
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						actor: attacker,
						object: note,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await messaging.messageExists(note.id), false);
				});

				it('should accept a Create(Note) with valid URI attributedTo', async function () {
					const { id: actor } = helpers.mocks.person();
					const { note } = helpers.mocks.note({
						attributedTo: actor,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						actor,
						object: note,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.notStrictEqual(result, null);
					assert.strictEqual(await messaging.messageExists(note.id), true);
				});

				it('should not create a message when a same-origin actor attributes it to another actor', async function () {
					const { id: victim } = helpers.mocks.person();
					const { id: attacker } = helpers.mocks.person(); // same host (example.org) as the victim
					const { note } = helpers.mocks.note({
						attributedTo: victim,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						actor: attacker,
						object: note,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await messaging.messageExists(note.id), false);
				});
			});

			describe('attachment rendering', () => {
				before(async function () {
					await privileges.global.give(['groups:chat', 'groups:chat:privileged'], 'fediverse');
					this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
					const remote = helpers.mocks.person();
					this.remoteId = remote.id;
					await activitypub.actors.assert([remote.id]);
				});

				const noteWithAttachments = (uid, remoteId, attachment) => helpers.mocks.note({
					attributedTo: remoteId,
					to: [`${nconf.get('url')}/uid/${uid}`],
					cc: [],
					attachment,
				});

				it('should not throw for a Link attachment without mediaType and append it as a link', async function () {
					const { note } = noteWithAttachments(this.uid, this.remoteId, [
						{ type: 'Link', href: `${helpers.mocks._baseUrl}/files/report.pdf`, name: 'report.pdf' },
					]);
					const { roomId } = await activitypub.notes.assertPrivate(note);
					assert.ok(roomId);
					const content = await messaging.getMessageField(note.id, 'content');
					assert.ok(content.includes(`<a href="${helpers.mocks._baseUrl}/files/report.pdf">report.pdf</a>`));
				});

				it('should escape hostile characters in attachment url and name', async function () {
					const hostileUrl = `${helpers.mocks._baseUrl}/files/a"b.png`;
					const hostileName = `x"onmouseover="alert(1)`;
					const { note } = noteWithAttachments(this.uid, this.remoteId, [
						{ type: 'Link', href: hostileUrl, name: hostileName },
					]);
					const { roomId } = await activitypub.notes.assertPrivate(note);
					assert.ok(roomId);
					const content = await messaging.getMessageField(note.id, 'content');
					assert.ok(content.includes(`<a href="${utils.escapeHTML(hostileUrl)}">${utils.escapeHTML(hostileName)}</a>`));
					assert.ok(!content.includes('onmouseover='));
				});

				it('should append image attachments as <img>', async function () {
					const { note } = noteWithAttachments(this.uid, this.remoteId, [
						{ type: 'Image', url: `${helpers.mocks._baseUrl}/files/pic.jpg`, mediaType: 'image/jpeg' },
					]);
					const { roomId } = await activitypub.notes.assertPrivate(note);
					assert.ok(roomId);
					const content = await messaging.getMessageField(note.id, 'content');
					assert.ok(content.includes(`<img class="img-fluid img-thumbnail" src="${helpers.mocks._baseUrl}/files/pic.jpg" />`));
				});

				it('should append audio and video attachments as media elements', async function () {
					const { note } = noteWithAttachments(this.uid, this.remoteId, [
						{ type: 'Link', href: `${helpers.mocks._baseUrl}/files/tune.mp3`, mediaType: 'audio/mpeg' },
						{ type: 'Link', href: `${helpers.mocks._baseUrl}/files/clip.mp4`, mediaType: 'video/mp4' },
					]);
					const { roomId } = await activitypub.notes.assertPrivate(note);
					assert.ok(roomId);
					const content = await messaging.getMessageField(note.id, 'content');
					assert.ok(content.includes(`<audio controls src="${helpers.mocks._baseUrl}/files/tune.mp3"></audio>`));
					assert.ok(content.includes(`<video controls src="${helpers.mocks._baseUrl}/files/clip.mp4"></video>`));
				});
			});

			describe('public posts', () => {
				it('should not create a post when attributedTo is numeric', async () => {
					const { note } = helpers.mocks.note({
						attributedTo: 42,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						object: note,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});

					const result = await activitypub.notes.assert(0, note, { skipChecks: true });
					assert.strictEqual(result, null);
				});

				it('should not create a post when attributedTo is object with numeric id', async () => {
					const { note } = helpers.mocks.note({
						attributedTo: { type: 'Person', id: 99 },
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						object: note,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});

					const result = await activitypub.notes.assert(0, note, { skipChecks: true });
					assert.strictEqual(result, null);
				});

				it('should accept a Create(Note) with valid URI attributedTo', async () => {
					const { id: actor } = helpers.mocks.person();
					const { note } = helpers.mocks.note({
						attributedTo: actor,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						actor,
						object: note,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});

					const result = await activitypub.notes.assert(0, note, { skipChecks: true });
					assert.notStrictEqual(result, null);
				});

				it('should not create a post via inbox.create when attributedTo is an object-wrapped array naming another origin', async () => {
					const { id: victim } = helpers.mocks.person({ id: `https://victim.example/user/${utils.generateUUID()}` });
					const { id: attacker } = helpers.mocks.person({ id: `https://attacker.example/user/${utils.generateUUID()}` });
					const { id, note } = helpers.mocks.note({
						id: `https://victim.example/object/${utils.generateUUID()}`,
						attributedTo: { id: [victim] },
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						actor: attacker,
						object: note,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await posts.exists(id), false);
				});

				it('should not create a post via inbox.create when a same-origin actor attributes a public Note to another actor', async () => {
					const { id: victim } = helpers.mocks.person();
					const { id: attacker } = helpers.mocks.person(); // same host (example.org) as the victim
					const { id, note } = helpers.mocks.note({
						attributedTo: victim,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						actor: attacker,
						object: note,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});
					// Seed a follower relation for the victim so the forged note
					// would otherwise be asserted (hasRelation) under victim's uid.
					const uid = await user.create({ username: utils.generateUUID() });
					await db.sortedSetAdd(`followersRemote:${victim}`, Date.now(), uid);

					const result = await activitypub.inbox.create({ body: activity });
					assert.strictEqual(result, null);
					assert.strictEqual(await posts.exists(id), false);
				});

				it('should create a post via inbox.create when a public Note attributedTo matches the actor', async () => {
					const { id: actor } = helpers.mocks.person();
					const { id, note } = helpers.mocks.note({
						attributedTo: actor,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});
					const { activity } = helpers.mocks.create({
						actor,
						object: note,
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});
					const uid = await user.create({ username: utils.generateUUID() });
					await db.sortedSetAdd(`followersRemote:${actor}`, Date.now(), uid);

					await activitypub.inbox.create({ body: activity });
					assert.strictEqual(await posts.exists(id), true);
				});

				it('should reject a note whose attributedTo is an object-wrapped array in Mocks._normalize', async () => {
					const { id: victim } = helpers.mocks.person();
					const { note } = helpers.mocks.note({
						attributedTo: { id: [victim] },
						to: ['https://www.w3.org/ns/activitystreams#Public'],
						cc: [],
					});

					await assert.rejects(activitypub.mocks.post(note), /activitypub\.invalid-id/);
				});
			});
		});

		describe('Announce', () => {
			let cid;

			before(async () => {
				({ cid } = await categories.create({ name: utils.generateUUID() }));
			});

			describe('(Create)', () => {
				describe('newly-discovered topic', () => {
					before(async function () {
						const { id: remoteCid } = helpers.mocks.group();
						const { id, note } = helpers.mocks.note({
							audience: [remoteCid],
						});
						this.id = id;
						this.remoteCid = remoteCid;
						let { activity } = helpers.mocks.create(note);
						({ activity } = helpers.mocks.announce({ actor: remoteCid, object: activity }));

						await activitypub.inbox.announce({ body: activity });
					});

					it('should create a new topic in a remote category if addressed', async function () {
						assert(await posts.exists(this.id));

						const cid = await posts.getCidByPid(this.id);
						assert.strictEqual(cid, this.remoteCid);
					});
				});

				describe('known topic in cid -1 (author domain != announcer domain)', async () => {
					/**
					 * This happens if follower receives object from microblog user before the community announces it.
					 * It's probably more likely to occur because the Create(Note) is a single hop whereas the reflected
					 * Announce(Create(Note)) takes two hops.
					 *
					 * If the author and announcer domain are the same, the object should already be correctly classified.
					 */
					before(async function () {
						const { id: remoteCid } = helpers.mocks.group({
							id: `https://example.social/${utils.generateUUID()}`,
						});
						await activitypub.actors.assertGroup([remoteCid]);
						const uid = await user.create({ username: utils.generateUUID().slice(0, 10) });

						this.uid = uid;
						this.remoteCid = remoteCid;
					});

					it('should create a topic in cid -1', async function () {
						const { id, note } = helpers.mocks.note({
							to: [activitypub._constants.publicAddress, this.remoteCid],
						});

						const { activity } = helpers.mocks.create(note);
						await activitypub.inbox.create({ uid: this.uid, body: activity });

						this.id = id;
						this.note = note;
						this.activity = activity;

						const cid = await posts.getCidByPid(this.id);
						assert.strictEqual(cid, -1);
					});

					it('should handle the Announce(Create) from the remote category', async function () {
						const { activity } = helpers.mocks.announce({ actor: this.remoteCid, object: this.activity });
						await activitypub.inbox.announce({ uid: this.uid, body: activity });
					});

					it('should be categorized in the remote category', async function () {
						const cid = await posts.getCidByPid(this.id);
						assert.strictEqual(cid, this.remoteCid);
					});
				});
			});

			describe('(Create) or (Note) referencing local post', () => {
				let uid;
				let topicData;
				let postData;
				let localNote;
				let announces = 0;

				before(async () => {
					uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
					({ topicData, postData } = await topics.post({
						cid,
						uid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					}));
					localNote = await activitypub.mocks.notes.public(postData);
				});

				it('should increment announces counter when a remote user shares', async () => {
					const { id } = helpers.mocks.person();
					const { activity } = helpers.mocks.announce({
						actor: id,
						object: localNote,
						cc: [`${nconf.get('url')}/uid/${topicData.uid}`],
					});

					await activitypub.inbox.announce({ body: activity });
					announces += 1;

					const count = await posts.getPostField(topicData.mainPid, 'announces');
					assert.strictEqual(count, announces);
				});

				it('should contain the remote user announcer id in the post announces zset', async () => {
					const { id } = helpers.mocks.person();
					const { activity } = helpers.mocks.announce({
						actor: id,
						object: localNote,
						cc: [`${nconf.get('url')}/uid/${topicData.uid}`],
					});

					await activitypub.inbox.announce({ body: activity });
					announces += 1;

					const exists = await db.isSortedSetMember(`pid:${topicData.mainPid}:announces`, id);
					assert(exists);
				});

				it('should NOT increment announces counter when a remote category shares', async () => {
					const { id } = helpers.mocks.group();
					const { activity } = helpers.mocks.announce({
						actor: id,
						object: localNote,
						cc: [`${nconf.get('url')}/uid/${topicData.uid}`],
					});

					await activitypub.inbox.announce({ body: activity });

					const count = await posts.getPostField(topicData.mainPid, 'announces');
					assert.strictEqual(count, announces);
				});

				it('should NOT contain the remote category announcer id in the post announces zset', async () => {
					const { id } = helpers.mocks.group();
					const { activity } = helpers.mocks.announce({
						actor: id,
						object: localNote,
						cc: [`${nconf.get('url')}/uid/${topicData.uid}`],
					});

					await activitypub.inbox.announce({ body: activity });

					const exists = await db.isSortedSetMember(`pid:${topicData.mainPid}:announces`, id);
					assert(!exists);
				});

				it('should send a notification to the post owner when a remote Person shares', async () => {
					const { id } = helpers.mocks.person();
					const { activity } = helpers.mocks.announce({
						actor: id,
						object: localNote,
						cc: [`${nconf.get('url')}/uid/${topicData.uid}`],
					});

					await activitypub.inbox.announce({ body: activity });
					announces += 1;

					const nid = `announce:post:${postData.pid}:uid:${id}`;
					const notif = await notifications.get(nid);
					assert(notif, 'expected a notification for a Person announcer');
				});

				it('should NOT notify the post owner when a remote non-Person shares, but should still log the share', async () => {
					const { id } = helpers.mocks.person({ type: 'Application' });
					const { activity } = helpers.mocks.announce({
						actor: id,
						object: localNote,
						cc: [`${nconf.get('url')}/uid/${topicData.uid}`],
					});

					await activitypub.inbox.announce({ body: activity });
					announces += 1;

					// Share topic event / announces counter is still updated (transparency)
					const count = await posts.getPostField(topicData.mainPid, 'announces');
					assert.strictEqual(count, announces);

					// But no user notification is sent
					const nid = `announce:post:${postData.pid}:uid:${id}`;
					const notif = await notifications.get(nid);
					assert(!notif, 'expected no notification for a non-Person announcer');
				});
			});

			describe('(Note)', () => {
				it('should create a new topic in cid -1 if category not addressed', async () => {
					const { note } = helpers.mocks.note();
					await activitypub.actors.assert([note.attributedTo]);
					const { activity } = helpers.mocks.announce({
						object: note,
					});
					const uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
					await db.sortedSetAdd(`followersRemote:${activity.actor}`, Date.now(), uid);

					const beforeCount = await db.sortedSetCard(`cid:-1:tids`);
					await activitypub.inbox.announce({ body: activity });
					const count = await db.sortedSetCard(`cid:-1:tids`);

					assert.strictEqual(count, beforeCount + 1);
				});

				it('should create a new topic in local category', async () => {
					const { note } = helpers.mocks.note({
						cc: [`${nconf.get('url')}/category/${cid}`],
					});
					await activitypub.actors.assert([note.attributedTo]);
					const { activity } = helpers.mocks.announce({
						object: note,
					});
					const uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
					await db.sortedSetAdd(`followersRemote:${activity.actor}`, Date.now(), uid);

					const beforeCount = await db.sortedSetCard(`cid:${cid}:tids`);
					await activitypub.inbox.announce({ body: activity });
					const count = await db.sortedSetCard(`cid:${cid}:tids`);

					assert.strictEqual(count, beforeCount + 1);
				});
			});

			describe('(Like)', () => {
				it('should upvote a local post', async () => {
					const uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
					const { id: actor, actor: groupActor } = helpers.mocks.group();
					await activitypub.actors.assertGroup(actor);
					const { postData } = await topics.post({
						cid: actor,
						uid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					});

					const { activity: like } = helpers.mocks.like({
						object: `${nconf.get('url')}/post/${postData.pid}`,
					});
					const { activity } = helpers.mocks.announce({
						actor,
						object: like,
					});

					let { upvotes } = await posts.getPostFields(postData.pid, 'upvotes');
					assert.strictEqual(upvotes, 0);

					await activitypub.inbox.announce({ body: activity });
					({ upvotes } = await posts.getPostFields(postData.pid, 'upvotes'));
					assert.strictEqual(upvotes, 1);
				});

				it('should upvote an asserted remote post', async () => {
					const { id: actor, actor: groupActor } = helpers.mocks.group();
					await activitypub.actors.assertGroup(actor);
					const { id, note } = helpers.mocks.note({
						audience: actor,
					});
					const assertion = await activitypub.notes.assert(0, id, { skipChecks: true });
					const { activity: like } = helpers.mocks.like({
						object: id,
					});
					const { activity } = helpers.mocks.announce({
						actor,
						object: like,
					});

					let { upvotes } = await posts.getPostFields(id, 'upvotes');
					assert.strictEqual(upvotes, 0);

					await activitypub.inbox.announce({ body: activity });

					({ upvotes } = await posts.getPostFields(id, 'upvotes'));
					assert.strictEqual(upvotes, 1);
				});
			});

			describe('(Update)', () => {
				it('should update a note\'s content', async () => {
					const { id: actor } = helpers.mocks.person();
					const { id: groupActor } = helpers.mocks.group();
					await activitypub.actors.assertGroup(actor);
					const { id, note } = helpers.mocks.note({
						attributedTo: actor,
						audience: groupActor,
					});
					await activitypub.notes.assert(0, id, { skipChecks: true });
					note.content = utils.generateUUID();
					// The Update's actor must be the note's author (the verified signer).
					const { activity: update } = helpers.mocks.update({ object: note, actor });
					const { activity } = helpers.mocks.announce({
						actor: groupActor,
						object: update,
					});

					await activitypub.inbox.announce({ body: activity });

					const content = await posts.getPostField(id, 'content');
					assert.strictEqual(content, note.content);
				});

				it('should NOT allow a non-author to update a note', async () => {
					const { id: author } = helpers.mocks.person();
					const { id: groupActor } = helpers.mocks.group();
					await activitypub.actors.assertGroup(author);
					const { id, note } = helpers.mocks.note({
						attributedTo: author,
						audience: groupActor,
					});
					await activitypub.notes.assert(0, id, { skipChecks: true });
					const originalContent = await posts.getPostField(id, 'content');
					note.content = utils.generateUUID();
					// A different (non-author) actor attempts the update.
					const { id: attacker } = helpers.mocks.person();
					const { activity: update } = helpers.mocks.update({ object: note, actor: attacker });
					const { activity } = helpers.mocks.announce({
						actor: groupActor,
						object: update,
					});
					await assert.rejects(activitypub.inbox.announce({ body: activity }), /no-privileges/);
					// Content must be unchanged
					const content = await posts.getPostField(id, 'content');
					assert.strictEqual(content, originalContent);
				});
			});

			describe('(Update) refetch origin binding', () => {
				async function setupCrossOriginScenario() {
					const { id: attackerGroup } = helpers.mocks.group({ id: `https://attacker.example/group/${utils.generateUUID()}` });
					const { id: victimActor } = helpers.mocks.person();
					const { id: attackerActor } = helpers.mocks.person({ id: `https://attacker.example/user/${utils.generateUUID()}` });

					// Mirror the victim's post into the attacker group's category (e.g. via a prior legitimate announce)
					const { note: victimNote } = helpers.mocks.note({
						attributedTo: victimActor,
						audience: [attackerGroup],
					});
					await activitypub.notes.assert(0, victimNote.id, { skipChecks: true });

					// The attacker mirrors their own post into the same category. Its URL is
					// served by attacker.example, a server the attacker controls.
					const attackerPostId = `https://attacker.example/object/${utils.generateUUID()}`;
					const { note: attackerNote } = helpers.mocks.note({
						id: attackerPostId,
						attributedTo: attackerActor,
						audience: [attackerGroup],
					});
					// mocks.note caches under the generated id; re-register under the overridden URL
					// so the mocked server serves it at the requested location.
					activitypub._cache.set(`0;${attackerPostId}`, attackerNote);
					await activitypub.notes.assert(0, attackerPostId, { skipChecks: true });

					return { attackerGroup, victimActor, attackerPostId, victimPostId: victimNote.id };
				}

				function buildWrappedUpdate({ actor, targetId }) {
					const { activity: update } = helpers.mocks.update({
						actor,
						object: {
							'@context': 'https://www.w3.org/ns/activitystreams',
							id: targetId,
							type: 'Note',
							to: ['https://www.w3.org/ns/activitystreams#Public'],
						},
					});
					return update;
				}

				it('should reject a refetched object whose id does not match the requested URI', async () => {
					const { attackerGroup, victimActor, attackerPostId, victimPostId } = await setupCrossOriginScenario();
					const originalContent = await posts.getPostField(victimPostId, 'content');

					// The attacker's server answers the refetch of their own post URL with a
					// forged document claiming the victim's post id and authorship.
					const { note: forged } = helpers.mocks.note({
						id: victimPostId,
						attributedTo: victimActor,
						content: '<p>pwned</p>',
					});
					activitypub._cache.set(`0;${attackerPostId}`, forged);

					const update = buildWrappedUpdate({ actor: victimActor, targetId: attackerPostId });
					const { activity } = helpers.mocks.announce({ actor: attackerGroup, object: update });

					await activitypub.inbox.announce({ body: activity });

					// The forged document must be rejected: its id origin does not match the
					// requested URI, so the victim's post is left untouched.
					const content = await posts.getPostField(victimPostId, 'content');
					assert.strictEqual(content, originalContent);
				});

				it('should reject a forged Tombstone for a foreign id', async () => {
					const { attackerGroup, victimActor, attackerPostId, victimPostId } = await setupCrossOriginScenario();

					// The attacker's server answers the refetch with a tombstone claiming the
					// victim's post id — which would delete the victim's post.
					activitypub._cache.set(`0;${attackerPostId}`, {
						'@context': 'https://www.w3.org/ns/activitystreams',
						id: victimPostId,
						type: 'Tombstone',
					});

					const update = buildWrappedUpdate({ actor: victimActor, targetId: attackerPostId });
					const { activity } = helpers.mocks.announce({ actor: attackerGroup, object: update });

					await activitypub.inbox.announce({ body: activity });

					const isDeleted = await posts.getPostField(victimPostId, 'deleted');
					assert.notStrictEqual(isDeleted, 1);
				});
			});

			describe('(Delete)', () => {
				it('should delete a remote post when announced', async () => {
					const { id: cid } = helpers.mocks.group();

					// Create a remote note first
					const { id } = helpers.mocks.note({
						audience: [cid],
					});
					await activitypub.notes.assert(0, id, { skipChecks: true });

					// Verify it exists before deletion
					assert(await posts.exists(id));

					// Create a delete activity for the remote post
					const { activity: deleteActivity } = helpers.mocks.delete({
						actor: cid,
						object: id,
					});

					// Wrap it in an announce
					const { activity } = helpers.mocks.announce({
						actor: cid,
						object: deleteActivity,
					});

					// Process the announce
					await activitypub.inbox.announce({ body: activity });

					// Verify post is deleted
					const exists = await posts.exists(id);
					const isDeleted = await posts.getPostField(id, 'deleted');
					assert.strictEqual(isDeleted, 1);
				});

				it('should NOT allow a non-author to delete a post', async () => {
					const { id: author } = helpers.mocks.person();
					const { id: cid } = helpers.mocks.group();
					await activitypub.actors.assertGroup(cid);
					const { id } = helpers.mocks.note({
						attributedTo: author,
						audience: [cid],
					});
					await activitypub.notes.assert(0, id, { skipChecks: true });
					const postUid = await posts.getPostField(id, 'uid');
					assert.strictEqual(postUid, author);
					// A different (non-author) actor attempts the delete.
					const { id: attacker } = helpers.mocks.person();
					const { activity: deleteActivity } = helpers.mocks.delete({ actor: attacker, object: id });
					await assert.rejects(
						activitypub.inbox.delete({ body: deleteActivity }),
						/no-privileges/
					);
					// Post must NOT be deleted
					const isDeleted = await posts.getPostField(id, 'deleted');
					assert.notStrictEqual(isDeleted, 1);
				});

				it('should NOT allow a non-author to delete a topic via context', async () => {
					// Regression: a remote Delete whose object resolves (via an
					// attacker-served context) to a victim topic's OP must not purge
					// that topic. The resolved post's author must be the verified signer.
					const uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
					const { id: cid } = helpers.mocks.group();
					await activitypub.actors.assertGroup(cid);
					const { postData } = await topics.post({
						cid,
						uid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					});

					// Attacker serves a context object on their own server whose
					// orderedItems reference the victim topic's OP (local pid).
					const contextUrl = `${helpers.mocks._baseUrl}/context/${utils.generateUUID()}`;
					activitypub._cache.set(`0;${contextUrl}`, {
						type: 'OrderedCollection',
						orderedItems: [postData.pid],
					});

					const { id: attacker } = helpers.mocks.person();
					// Tombstone => soft delete (regular users have topics:delete, not purge),
					// which is what made the pre-fix canDelete pass for the victim's OP.
					const { activity: deleteActivity } = helpers.mocks.delete({
						actor: attacker,
						object: { id: contextUrl, type: 'Tombstone' },
					});

					await assert.rejects(
						activitypub.inbox.delete({ body: deleteActivity }),
						/no-privileges/
					);

					// Topic must NOT be deleted
					const topicDeleted = await topics.getTopicField(postData.tid, 'deleted');
					assert.notStrictEqual(topicDeleted, 1);
				});

				it('should allow the author to delete their own topic via context', async () => {
					const { id: author } = helpers.mocks.person();
					const { id: cid } = helpers.mocks.group();
					await activitypub.actors.assertGroup(cid);
					const { id: noteId } = helpers.mocks.note({
						attributedTo: author,
						audience: [cid],
					});
					await activitypub.notes.assert(0, noteId, { skipChecks: true });

					// Local post is keyed by the remote URL for federated notes
					const localPid = await activitypub.helpers.resolveLocalId(noteId).then(r => r.id || noteId);
					const tid = await posts.getPostField(localPid, 'tid');
					assert(await topics.exists(tid));

					// Author serves a context object referencing their own OP.
					const contextUrl = `${helpers.mocks._baseUrl}/context/${utils.generateUUID()}`;
					activitypub._cache.set(`0;${contextUrl}`, {
						type: 'OrderedCollection',
						orderedItems: [localPid],
					});

					// Tombstone => soft delete (fediverse has topics:delete, not purge)
					const { activity: deleteActivity } = helpers.mocks.delete({
						actor: author,
						object: { id: contextUrl, type: 'Tombstone' },
					});

					await activitypub.inbox.delete({ body: deleteActivity });

					const topicDeleted = await topics.getTopicField(tid, 'deleted');
					assert.strictEqual(topicDeleted, 1);
				});

				it('should delete the topic if the post is the only post in the topic', async () => {
					const { id: cid } = helpers.mocks.group();
					await activitypub.actors.assertGroup(cid);

					// Create a remote note first (announced to the remote category)
					const { id: noteId } = helpers.mocks.note({
						audience: [cid],
					});
					await activitypub.notes.assert(0, noteId, { skipChecks: true });

					// Get the local post tid for verification
					const localPid = await activitypub.helpers.resolveLocalId(noteId).then(r => r.id || noteId);
					const tid = await posts.getPostField(localPid, 'tid');

					// Verify topic and post exist before deletion
					assert(await topics.exists(tid));

					// Create a delete activity for the remote post from the remote person
					const { activity: deleteActivity } = helpers.mocks.delete({
						actor: 'https://example.org/user/foobar',
						object: noteId,
					});

					// Wrap it in an announce from the remote category
					const { activity } = helpers.mocks.announce({
						actor: cid,
						object: deleteActivity,
					});

					// Process the announce
					await activitypub.inbox.announce({ body: activity });

					// Verify post is deleted
					const isDeleted = await posts.getPostField(localPid, 'deleted');
					assert.strictEqual(isDeleted, 1);

					// Verify topic is also deleted (only post in topic)
					const topicDeleted = await topics.getTopicField(tid, 'deleted');
					assert.strictEqual(topicDeleted, 1);
				});

				it('should NOT delete the topic if there are replies', async () => {
					const uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
					const { id: cid } = helpers.mocks.group();
					await activitypub.actors.assertGroup(cid);

					// Create a remote note first (announced to the remote category)
					const { id: noteId } = helpers.mocks.note({
						audience: [cid],
					});
					await activitypub.notes.assert(0, noteId, { skipChecks: true });

					// Get the local post tid
					const localPid = await activitypub.helpers.resolveLocalId(noteId).then(r => r.id || noteId);
					const tid = await posts.getPostField(localPid, 'tid');

					// Add a local reply to the topic so it has more than one post
					await topics.reply({
						tid,
						uid,
						content: utils.generateUUID(),
					});

					// Verify topic exists before deletion
					assert(await topics.exists(tid));

					// Create a delete activity for the remote post from the remote person
					const { activity: deleteActivity } = helpers.mocks.delete({
						actor: 'https://example.org/user/foobar',
						object: noteId,
					});

					// Wrap it in an announce from the remote category
					const { activity } = helpers.mocks.announce({
						actor: cid,
						object: deleteActivity,
					});

					// Process the announce
					await activitypub.inbox.announce({ body: activity });

					// Verify post is deleted
					const isDeleted = await posts.getPostField(localPid, 'deleted');
					assert.strictEqual(isDeleted, 1);

					// Verify topic still exists (not deleted because there are replies)
					const topicExistsAfter = await topics.exists(tid);
					assert.strictEqual(topicExistsAfter, true);
				});
			});

			describe('(Delete) with non-public notes (aka chat messages)', () => {
				before(async function () {
					this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
					const remote = helpers.mocks.person();
					this.remoteId = remote.id;
					const result = await activitypub.actors.assert([remote.id]);

					// Grant fediverse group global chat privileges for remote actor message deletion
					await privileges.global.give(['groups:chat', 'groups:chat:privileged'], 'fediverse');

					// Create a private chat room between the users
					const { note } = helpers.mocks.note({
						attributedTo: remote.id,
						to: [`${nconf.get('url')}/uid/${this.uid}`],
						cc: [],
					});
					this.mid = note.id;
					const { roomId } = await activitypub.notes.assertPrivate(note);
					this.roomId = roomId;
				});

				it('should soft-delete a chat message via inbox.delete', async function () {
					// Verify message exists before deletion
					const existsBefore = await messaging.messageExists(this.mid);
					assert.strictEqual(existsBefore, true);
					const deletedBefore = await messaging.getMessageField(this.mid, 'deleted');
					assert.strictEqual(deletedBefore, 0);

					// Create a Delete activity for the chat message
					const { activity: deleteActivity } = helpers.mocks.delete({
						actor: this.remoteId,
						object: this.mid,
					});
					await privileges.global.give(['groups:chat'], 'fediverse');
					// Process the delete directly
					await activitypub.inbox.delete({ body: deleteActivity });

					// Verify message is soft-deleted
					const existsAfter = await messaging.messageExists(this.mid);
					assert.strictEqual(existsAfter, true);
					const deletedAfter = await messaging.getMessageField(this.mid, 'deleted');
					assert.strictEqual(deletedAfter, 1);
				});

				it('should do nothing when deleting a non-existent message', async function () {
					const { hostname } = new URL(this.remoteId);
					const fakeMid = `https://${hostname}/note/9999999999`;
					const { activity: deleteActivity } = helpers.mocks.delete({
						actor: this.remoteId,
						object: fakeMid,
					});

					// This should not throw – it should hit the default case
					await activitypub.inbox.delete({ body: deleteActivity });

					// Verify message still doesn't exist
					const exists = await messaging.messageExists(fakeMid);
					assert.strictEqual(exists, false);
				});
			});
		});

		describe('Like', () => {
			before(async function () {
				const uid = await user.create({ username: utils.generateUUID() });
				const { cid } = await categories.create({ name: utils.generateUUID() });
				this.cid = cid;
				const { postData } = await topics.post({
					uid,
					cid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				this.postData = postData;
				const object = await activitypub.mocks.notes.public(postData);
				const { activity } = helpers.mocks.like({ object });
				this.voterUid = activity.actor;
				await activitypub.inbox.like({ body: activity });
			});

			it('should increment a like for the post', async function () {
				const voted = await posts.hasVoted(this.postData.pid, this.voterUid);
				const count = await posts.getPostField(this.postData.pid, 'upvotes');
				assert(voted);
				assert.strictEqual(count, 1);
			});

			it('should not append to the uid upvotes zset', async function () {
				const exists = await db.exists(`uid:${this.voterUid}:upvote`);
				assert(!exists);
			});

			describe('with privilege revoked (from fediverse pseudo-user)', () => {
				before(async function () {
					await privileges.categories.rescind(['groups:posts:upvote'], this.cid, 'fediverse');
					const object = await activitypub.mocks.notes.public(this.postData);
					const { activity } = helpers.mocks.like({ object });
					this.voterUid = activity.actor;
					try {
						await activitypub.inbox.like({ body: activity });
					} catch (e) {
						// expected
					}
				});

				after(async function () {
					await privileges.categories.give(['groups:posts:upvote'], this.cid, 'fediverse');
				});

				it('should not increment a like for the post', async function () {
					const { upvoted } = await posts.hasVoted(this.postData.pid, this.voterUid);
					const count = await posts.getPostField(this.postData.pid, 'upvotes');
					assert.strictEqual(upvoted, false);
					assert.strictEqual(count, 1);
				});
			});
		});
	});

	describe('Inbox Synchronization', () => {
		let cid;
		let uid;
		let topicData;

		before(async () => {
			({ cid } = await categories.create({ name: utils.generateUUID().slice(0, 8) }));
		});

		beforeEach(async () => {
			uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
			({ topicData } = await topics.post({
				cid,
				uid,
				title: utils.generateUUID(),
				content: utils.generateUUID(),
			}));
		});

		it('should add a topic to a user\'s inbox if user is a recipient in OP', async () => {
			await db.setAdd(`post:${topicData.mainPid}:recipients`, [uid]);
			await activitypub.notes.syncUserInboxes(topicData.tid);
			const inboxed = await db.isSortedSetMember(`uid:${uid}:inbox`, topicData.tid);

			assert.strictEqual(inboxed, true);
		});

		it('should add a topic to a user\'s inbox if a user is a recipient in a reply', async () => {
			const uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
			const { pid } = await topics.reply({
				tid: topicData.tid,
				uid,
				content: utils.generateUUID(),
			});
			await db.setAdd(`post:${pid}:recipients`, [uid]);
			await activitypub.notes.syncUserInboxes(topicData.tid);
			const inboxed = await db.isSortedSetMember(`uid:${uid}:inbox`, topicData.tid);

			assert.strictEqual(inboxed, true);
		});

		it('should maintain a list of recipients at the topic level', async () => {
			await db.setAdd(`post:${topicData.mainPid}:recipients`, [uid]);
			await activitypub.notes.syncUserInboxes(topicData.tid);
			const [isRecipient, count] = await Promise.all([
				db.isSetMember(`tid:${topicData.tid}:recipients`, uid),
				db.setCount(`tid:${topicData.tid}:recipients`),
			]);

			assert(isRecipient);
			assert.strictEqual(count, 1);
		});

		it('should add topic to a user\'s inbox if it is explicitly passed in as an argument', async () => {
			await activitypub.notes.syncUserInboxes(topicData.tid, uid);
			const inboxed = await db.isSortedSetMember(`uid:${uid}:inbox`, topicData.tid);

			assert.strictEqual(inboxed, true);
		});

		it('should remove a topic from a user\'s inbox if that user is no longer a recipient in any contained posts', async () => {
			await activitypub.notes.syncUserInboxes(topicData.tid, uid);
			await activitypub.notes.syncUserInboxes(topicData.tid);
			const inboxed = await db.isSortedSetMember(`uid:${uid}:inbox`, topicData.tid);

			assert.strictEqual(inboxed, false);
		});
	});

	describe('Inbox – uid:<uid>:cids sorted set', () => {
		/**
		 * Tests that verify the `uid:<uid>:cids` sorted set is correctly maintained
		 * when a remote post arrives via the ActivityPub inbox.
		 *
		 * The `:cids` sorted set stores category IDs as members with timestamps as scores,
		 * used to determine which categories a user has posted in (for the "Posts" tab
		 * filtering).
		 */

		describe('Create (Note) – remote user posting to local cid -1', () => {
			let remoteActor;
			let localUid;
			let pid;

			before(async () => {
				remoteActor = `https://example.org/user/${utils.generateUUID().slice(0, 10)}`;
				localUid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				// Set up follower relationship so assertRelation passes
				await db.sortedSetAdd(`followersRemote:${remoteActor}`, Date.now(), localUid);

				const { note, id } = helpers.mocks.note({
					attributedTo: remoteActor,
				});
				const { activity } = helpers.mocks.create({ actor: remoteActor, object: note });

				await activitypub.inbox.create({ body: activity });

				pid = id;
			});

			it('should create the post', async () => {
				assert(await posts.exists(pid));
			});

			it('should place the post in cid -1', async () => {
				const cid = await posts.getCidByPid(pid);
				assert.strictEqual(cid, -1);
			});

			it('should append the cid to the remote user\'s :cids sorted set', async () => {
				const isMember = await db.isSortedSetMember(`uid:${remoteActor}:cids`, -1);
				assert(isMember);
			});

			it('should have incremented the counter in the :cids sorted set', async () => {
				const score = await db.sortedSetScore(`uid:${remoteActor}:cids`, -1);
				assert(score > 0);
			});
		});

		describe('Create (Note) – remote user posting to a local category', () => {
			let remoteActor;
			let localUid;
			let cid;
			let pid;

			before(async () => {
				({ cid } = await categories.create({ name: utils.generateUUID() }));
				remoteActor = `https://example.org/user/${utils.generateUUID().slice(0, 10)}`;
				localUid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				await db.sortedSetAdd(`followersRemote:${remoteActor}`, Date.now(), localUid);

				const { note, id } = helpers.mocks.note({
					attributedTo: remoteActor,
					cc: [`${nconf.get('url')}/category/${cid}`],
				});
				const { activity } = helpers.mocks.create({ actor: remoteActor, object: note });

				await activitypub.inbox.create({ body: activity });

				pid = id;
			});

			it('should create the post', async () => {
				assert(await posts.exists(pid));
			});

			it('should place the post in the specified local category', async () => {
				const postCid = await posts.getCidByPid(pid);
				assert.strictEqual(postCid, cid);
			});

			it('should append the cid to the remote user\'s :cids sorted set', async () => {
				const isMember = await db.isSortedSetMember(`uid:${remoteActor}:cids`, String(cid));
				assert(isMember);
			});

			it('should have incremented the counter in the :cids sorted set', async () => {
				const score = await db.sortedSetScore(`uid:${remoteActor}:cids`, String(cid));
				assert(score > 0);
			});
		});

		describe('Create (Note) – remote user posting to a remote category', () => {
			let remoteActor;
			let localUid;
			let remoteCid;
			let pid;

			before(async () => {
				remoteActor = `https://example.org/user/${utils.generateUUID().slice(0, 10)}`;
				localUid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				// Use helpers.mocks.group() to generate a consistent remote category ID, then assert it
				({ id: remoteCid } = helpers.mocks.group());
				await activitypub.actors.assertGroup([remoteCid]);
				await db.sortedSetAdd(`followersRemote:${remoteActor}`, Date.now(), localUid);

				const { note, id } = helpers.mocks.note({
					attributedTo: remoteActor,
					audience: [remoteCid],
				});
				const { activity } = helpers.mocks.create({ actor: remoteActor, object: note });

				await activitypub.inbox.create({ body: activity });

				pid = id;
			});

			it('should create the post', async () => {
				assert(await posts.exists(pid));
			});

			it('should place the post in the remote category', async () => {
				const postCid = await posts.getCidByPid(pid);
				assert.strictEqual(postCid, remoteCid);
			});

			it('should append the remote cid to the remote user\'s :cids sorted set', async () => {
				const isMember = await db.isSortedSetMember(`uid:${remoteActor}:cids`, remoteCid);
				assert(isMember);
			});

			it('should have incremented the counter in the :cids sorted set', async () => {
				const score = await db.sortedSetScore(`uid:${remoteActor}:cids`, remoteCid);
				assert(score > 0);
			});
		});

		describe('Create (Note) – remote user posting to multiple categories', () => {
			let remoteActor;
			let localUid;
			let cid1;
			let cid2;

			before(async () => {
				remoteActor = `https://example.org/user/${utils.generateUUID().slice(0, 10)}`;
				localUid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				({ cid: cid1 } = await categories.create({ name: utils.generateUUID() }));
				({ cid: cid2 } = await categories.create({ name: utils.generateUUID() }));
				await db.sortedSetAdd(`followersRemote:${remoteActor}`, Date.now(), localUid);

				// First post to cid1
				const { note: note1, id: id1 } = helpers.mocks.note({
					attributedTo: remoteActor,
					cc: [`${nconf.get('url')}/category/${cid1}`],
				});
				const { activity: activity1 } = helpers.mocks.create({ actor: remoteActor, object: note1 });
				await activitypub.inbox.create({ body: activity1 });

				// Then post to cid2
				const { note: note2, id: id2 } = helpers.mocks.note({
					attributedTo: remoteActor,
					cc: [`${nconf.get('url')}/category/${cid2}`],
				});
				const { activity: activity2 } = helpers.mocks.create({ actor: remoteActor, object: note2 });
				await activitypub.inbox.create({ body: activity2 });
			});

			it('should have both cids in the sorted set', async () => {
				const isMember1 = await db.isSortedSetMember(`uid:${remoteActor}:cids`, String(cid1));
				const isMember2 = await db.isSortedSetMember(`uid:${remoteActor}:cids`, String(cid2));
				assert(isMember1);
				assert(isMember2);
			});

			it('should have correct counters for each cid', async () => {
				const score1 = await db.sortedSetScore(`uid:${remoteActor}:cids`, String(cid1));
				const score2 = await db.sortedSetScore(`uid:${remoteActor}:cids`, String(cid2));
				assert.strictEqual(score1, 1);
				assert.strictEqual(score2, 1);
			});

			it('should have a total card matching the number of categories', async () => {
				const card = await db.sortedSetCard(`uid:${remoteActor}:cids`);
				assert.strictEqual(card, 2);
			});
		});

		describe('Announce (Create) – remote user sharing a topic to local cid', () => {
			let remoteActor;
			let localUid;
			let cid;
			let remoteTid;

			before(async () => {
				({ cid } = await categories.create({ name: utils.generateUUID() }));
				remoteActor = `https://example.org/user/${utils.generateUUID().slice(0, 10)}`;
				localUid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				await db.sortedSetAdd(`followersRemote:${remoteActor}`, Date.now(), localUid);

				// Create a remote note that will be announced into this category
				const { note, id } = helpers.mocks.note({
					attributedTo: remoteActor,
					cc: [`${nconf.get('url')}/category/${cid}`],
				});
				const { activity: createActivity } = helpers.mocks.create({ actor: remoteActor, object: note });
				await activitypub.inbox.create({ body: createActivity });

				remoteTid = id;
			});

			it('should have the cid in the remote user\'s :cids sorted set', async () => {
				const isMember = await db.isSortedSetMember(`uid:${remoteActor}:cids`, String(cid));
				assert(isMember);
			});

			it('should have a positive counter for the cid', async () => {
				const score = await db.sortedSetScore(`uid:${remoteActor}:cids`, String(cid));
				assert(score > 0);
			});
		});
		describe('Relay', () => {
			const relayActor = 'https://relay.example.com/actor';

			it('should add a follower when the instance actor is followed', async () => {
				const { activity } = helpers.mocks.follow({
					actor: relayActor,
					object: { id: `${nconf.get('url')}/actor` },
				});

				await activitypub.inbox.follow({ body: activity });

				const score = await db.sortedSetScore('relays:state', relayActor);
				assert.strictEqual(score, -1);
			});

			it('should not report an unsolicited follower as a relay', async () => {
				const { activity } = helpers.mocks.follow({
					actor: relayActor,
					object: { id: `${nconf.get('url')}/actor` },
				});

				await activitypub.inbox.follow({ body: activity });

				// State -1 ("Follower") must not confer relay trust
				assert.strictEqual(await activitypub.relays.is(relayActor), false);

				await db.sortedSetRemove('relays:state', relayActor);
				await db.sortedSetRemove('relays:createtime', relayActor);
			});

			it('should not create a post from an Announce(Create(Note)) by an unsolicited follower', async () => {
				// Attacker writes itself into the relay list with a signed Follow of the instance actor
				const { activity: followActivity } = helpers.mocks.follow({
					actor: relayActor,
					object: { id: `${nconf.get('url')}/actor` },
				});
				await activitypub.inbox.follow({ body: followActivity });

				// Announce a Create(Note) with no category in to/cc, no local follower, no local mention
				const { note } = helpers.mocks.note({
					attributedTo: relayActor,
					cc: [`${relayActor}/followers`],
				});
				const { activity: createActivity } = helpers.mocks.create({ actor: relayActor, object: note });
				const { activity: announceActivity } = helpers.mocks.announce({
					actor: relayActor,
					object: createActivity,
				});

				// Must be dropped as orphan content, not written to the database
				await activitypub.inbox.announce({ body: announceActivity });

				const exists = await posts.exists(note.id);
				assert.strictEqual(exists, false, 'Announce from an unsolicited follower must not create a post');

				await db.sortedSetRemove('relays:state', relayActor);
				await db.sortedSetRemove('relays:createtime', relayActor);
			});

			it('should not escalate an unsolicited follower\'s state via a crafted Accept', async () => {
				await db.sortedSetAdd('relays:state', -1, relayActor);
				await db.sortedSetAdd('relays:createtime', Date.now(), relayActor);

				const body = {
					type: 'Accept',
					actor: relayActor,
					object: {
						id: `${nconf.get('url')}/actor`,
						type: 'Follow',
						object: { id: `${nconf.get('url')}/actor` },
					},
				};

				await activitypub.inbox.accept({ body });

				const score = await db.sortedSetScore('relays:state', relayActor);
				assert.strictEqual(score, -1);
				assert.strictEqual(await activitypub.relays.is(relayActor), false);
			});

			it('should not demote a solicited relay\'s state when it follows back', async () => {
				// NodeBB followed the relay first (pending, state 0)
				await db.sortedSetAdd('relays:state', 0, relayActor);
				await db.sortedSetAdd('relays:createtime', Date.now(), relayActor);

				const { activity } = helpers.mocks.follow({
					actor: relayActor,
					object: { id: `${nconf.get('url')}/actor` },
				});
				await activitypub.inbox.follow({ body: activity });

				const score = await db.sortedSetScore('relays:state', relayActor);
				assert.strictEqual(score, 0);
			});

			it('should remove a follower when a Follow activity is undone', async () => {
				await db.sortedSetAdd('relays:state', -1, relayActor);
				await db.sortedSetAdd('relays:createtime', Date.now(), relayActor);

				const followActivity = {
					id: `${nconf.get('url')}/actor#activity/follow/${relayActor}`,
					type: 'Follow',
					actor: relayActor,
					object: `${nconf.get('url')}/actor`,
				};
				const { activity: undoActivity } = helpers.mocks.undo({
					actor: relayActor,
					object: followActivity,
				});

				await activitypub.inbox.undo({ body: undoActivity });

				const score = await db.sortedSetScore('relays:state', relayActor);
				assert.strictEqual(score, null);
			});

			it('should broadcast a public activity received via announce to relay followers', async () => {
				// The announcing actor must be a trusted relay (state >= 1) for an unaddressed
				// Announce(Create) to be processed; unsolicited followers no longer confer relay trust.
				await db.sortedSetAdd('relays:state', 1, relayActor);
				await db.sortedSetAdd('relays:createtime', Date.now(), relayActor);

				// A separate unsolicited follower is the outbound broadcast target
				const followerActor = 'https://follower.example.com/actor';
				await db.sortedSetAdd('relays:state', -1, followerActor);
				await db.sortedSetAdd('relays:createtime', Date.now(), followerActor);

				const { note, id } = helpers.mocks.note();
				const { activity: createActivity } = helpers.mocks.create(note);
				const { activity: announceActivity } = helpers.mocks.announce({
					actor: relayActor,
					object: createActivity,
				});

				// Mock activitypub.send to verify broadcast
				const originalSend = activitypub.send;
				const sentTo = [];
				activitypub.send = async (type, id, targets, payload) => {
					sentTo.push({ targets, payload });
					return true;
				};

				// Mock resolveId so remote note IDs resolve to a local pid
				const originalResolveId = activitypub.resolveId;
				activitypub.resolveId = async () => 1;

				// Mock notes.assert to return a valid assertion
				const originalNotesAssert = activitypub.notes.assert;
				activitypub.notes.assert = async () => ({ tid: 1 });

				// Mock Notes.announce.add to avoid post/topic lookup errors
				const originalAnnounceAdd = activitypub.notes.announce.add;
				activitypub.notes.announce.add = async () => {};

				// Mock posts.getPostField so Feps.announce can resolve tid/cid
				const originalGetPostField = posts.getPostField;
				posts.getPostField = async (id, field) => {
					if (field === 'tid') return 1;
					if (field === 'cid') return 1;
					return originalGetPostField(id, field);
				};

				// Mock topics.getTopicField so Feps.announce can resolve cid
				const originalGetTopicField = topics.getTopicField;
				topics.getTopicField = async (id, field) => {
					if (field === 'cid') return 1;
					return originalGetTopicField(id, field);
				};

				// Mock relays.list so Feps.announce has relay targets
				const originalRelaysList = activitypub.relays.list;
				activitypub.relays.list = async () => [{ state: 2, url: relayActor }];

				await activitypub.inbox.announce({ body: announceActivity });

				// We expect a broadcast to relay followers
				// Feps.announce will call activitypub.send
				assert(sentTo.length > 0);
				const broadcast = sentTo.find(s => s.targets.includes(followerActor));
				assert(broadcast, 'Should have broadcast to relay follower');

				activitypub.send = originalSend;
				activitypub.resolveId = originalResolveId;
				activitypub.notes.assert = originalNotesAssert;
				activitypub.notes.announce.add = originalAnnounceAdd;
				posts.getPostField = originalGetPostField;
				topics.getTopicField = originalGetTopicField;
				activitypub.relays.list = originalRelaysList;
				await db.sortedSetRemove('relays:state', relayActor);
				await db.sortedSetRemove('relays:createtime', relayActor);
				await db.sortedSetRemove('relays:state', followerActor);
				await db.sortedSetRemove('relays:createtime', followerActor);
			});
		});

		describe('Announce(Lock)', () => {
			before(async function () {
				this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				// Use helpers.mocks.group() to generate a consistent remote category ID, then assert it
				({ id: this.remoteCid } = helpers.mocks.group());
				await activitypub.actors.assertGroup([this.remoteCid]);
				const { topicData } = await topics.post({
					cid: this.remoteCid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				this.tid = topicData.tid;
				this.remoteActor = 'https://example.org/user/alice';
			});

			it('should lock a topic when a category actor announces a Lock', async function () {
				const announceActivity = {
					type: 'Announce',
					actor: this.remoteCid,
					object: {
						id: `https://example.org/topic/${this.tid}#activity/lock/123`,
						type: 'Lock',
						actor: this.remoteActor,
						object: `${nconf.get('url')}/topic/${this.tid}`,
					},
				};

				await activitypub.inbox.announce({ body: announceActivity });

				const isLocked = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLocked, 1, 'topic should be locked');
			});

			it('should attribute the lock to the inner actor', async function () {
				const events = await topics.events.get(this.tid, this.uid);
				const lockEvent = events.filter(e => e.type === 'lock').pop();
				assert(lockEvent, 'lock event should be logged');
				assert.strictEqual(lockEvent.uid, this.remoteActor);
			});

			it('should not lock when the inner actor is not same-origin as the announcer', async function () {
				const { topicData } = await topics.post({
					cid: this.remoteCid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				const foreignActor = helpers.mocks.person({ id: 'https://foreign.example/user/alice' });
				const announceActivity = {
					type: 'Announce',
					actor: this.remoteCid,
					object: {
						id: `https://example.org/topic/${topicData.tid}#activity/lock/123`,
						type: 'Lock',
						actor: foreignActor.id,
						object: `${nconf.get('url')}/topic/${topicData.tid}`,
					},
				};

				await assert.rejects(
					activitypub.inbox.announce({ body: announceActivity }),
					{ message: '[[error:activitypub.origin-mismatch]]' },
				);

				const isLocked = await topics.getTopicField(topicData.tid, 'locked');
				assert.strictEqual(isLocked, 0, 'topic must not be locked');
			});

			it('should not lock a topic outside the announcing category', async function () {
				const { cid } = await categories.create({ name: utils.generateUUID() });
				const { topicData } = await topics.post({
					cid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				const announceActivity = {
					type: 'Announce',
					actor: this.remoteCid,
					object: {
						id: `https://example.org/topic/${topicData.tid}#activity/lock/123`,
						type: 'Lock',
						actor: this.remoteActor,
						object: `${nconf.get('url')}/topic/${topicData.tid}`,
					},
				};

				await activitypub.inbox.announce({ body: announceActivity });

				const isLocked = await topics.getTopicField(topicData.tid, 'locked');
				assert.strictEqual(isLocked, 0, 'topic in another category must not be locked');
			});

			describe('remote topic mirrored locally', () => {
				let originalGet;

				before(async function () {
					// A topic hosted on example.org, mirrored into a remote category
					// (its main post is stored locally under the remote URL as pid)
					const { topicData } = await topics.post({
						cid: this.remoteCid, uid: this.uid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					});
					this.remoteTid = topicData.tid;
					this.remoteTopicUrl = 'https://example.org/topic/10';
					this.remoteMainPid = 'https://example.org/post/101';
					await topics.setTopicField(this.remoteTid, 'mainPid', this.remoteMainPid);
					await db.setObject(`post:${this.remoteMainPid}`, {
						pid: this.remoteMainPid,
						uid: this.remoteActor,
						tid: String(this.remoteTid),
						content: utils.generateUUID(),
					});
					await db.sortedSetAdd(`tid:${this.remoteTid}:posts`, 1, this.remoteMainPid);

					// example.org serves its topic as a collection of post URLs
					originalGet = activitypub.get;
					activitypub.get = async (type, id, url, options) => {
						if (url === this.remoteTopicUrl) {
							return {
								'@context': 'https://www.w3.org/ns/activitystreams',
								id: this.remoteTopicUrl,
								type: 'OrderedCollection',
								totalItems: 1,
								orderedItems: [this.remoteMainPid],
							};
						}
						return originalGet(type, id, url, options);
					};
				});

				after(() => {
					activitypub.get = originalGet;
				});

				it('should lock a mirrored topic when a category actor announces a Lock with a remote topic URL', async function () {
					const announceActivity = {
						type: 'Announce',
						actor: this.remoteCid,
						object: {
							id: `${this.remoteTopicUrl}#activity/lock/123`,
							type: 'Lock',
							actor: this.remoteActor,
							object: this.remoteTopicUrl,
						},
					};

					await activitypub.inbox.announce({ body: announceActivity });

					const isLocked = await topics.getTopicField(this.remoteTid, 'locked');
					assert.strictEqual(isLocked, 1, 'mirrored topic should be locked');
				});
			});
		});

		describe('Announce(Undo)', () => {
			before(async function () {
				this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				// Use helpers.mocks.group() to generate a consistent remote category ID, then assert it
				({ id: this.remoteCid } = helpers.mocks.group());
				await activitypub.actors.assertGroup([this.remoteCid]);
				const { topicData } = await topics.post({
					cid: this.remoteCid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				this.tid = topicData.tid;
				this.remoteActor = 'https://example.org/user/alice';
				// Lock the topic so the Undo has something to undo
				await topics.tools.lock(this.tid, 'system');
			});

			it('should unlock a topic when a category actor announces an Undo of the Lock', async function () {
				const announceActivity = {
					type: 'Announce',
					actor: this.remoteCid,
					object: {
						id: `https://example.org/topic/${this.tid}#activity/undo/123`,
						type: 'Undo',
						actor: this.remoteActor,
						object: {
							id: `https://example.org/topic/${this.tid}#activity/lock/456`,
							type: 'Lock',
							actor: this.remoteActor,
							object: `${nconf.get('url')}/topic/${this.tid}`,
						},
					},
				};

				await activitypub.inbox.announce({ body: announceActivity });

				const isLocked = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLocked, 0, 'topic should be unlocked');
			});

			it('should attribute the unlock to the inner actor', async function () {
				const events = await topics.events.get(this.tid, this.uid);
				const unlockEvent = events.filter(e => e.type === 'unlock').pop();
				assert(unlockEvent, 'unlock event should be logged');
				assert.strictEqual(unlockEvent.uid, this.remoteActor);
			});

			describe('remote topic mirrored locally', () => {
				let originalGet;

				before(async function () {
					// A topic hosted on example.org, mirrored into a remote category
					const { topicData } = await topics.post({
						cid: this.remoteCid, uid: this.uid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					});
					this.remoteTid = topicData.tid;
					this.remoteTopicUrl = 'https://example.org/topic/20';
					this.remoteMainPid = 'https://example.org/post/201';
					await topics.setTopicField(this.remoteTid, 'mainPid', this.remoteMainPid);
					await db.setObject(`post:${this.remoteMainPid}`, {
						pid: this.remoteMainPid,
						uid: this.remoteActor,
						tid: String(this.remoteTid),
						content: utils.generateUUID(),
					});
					await db.sortedSetAdd(`tid:${this.remoteTid}:posts`, 1, this.remoteMainPid);
					// Lock the topic so the Undo has something to undo
					await topics.tools.lock(this.remoteTid, 'system');

					// example.org serves its topic as a collection of post URLs
					originalGet = activitypub.get;
					activitypub.get = async (type, id, url, options) => {
						if (url === this.remoteTopicUrl) {
							return {
								'@context': 'https://www.w3.org/ns/activitystreams',
								id: this.remoteTopicUrl,
								type: 'OrderedCollection',
								totalItems: 1,
								orderedItems: [this.remoteMainPid],
							};
						}
						return originalGet(type, id, url, options);
					};
				});

				after(() => {
					activitypub.get = originalGet;
				});

				it('should unlock a mirrored topic when a category actor announces an Undo of the Lock with a remote topic URL', async function () {
					const announceActivity = {
						type: 'Announce',
						actor: this.remoteCid,
						object: {
							id: `${this.remoteTopicUrl}#activity/undo/123`,
							type: 'Undo',
							actor: this.remoteActor,
							object: {
								id: `${this.remoteTopicUrl}#activity/lock/456`,
								type: 'Lock',
								actor: this.remoteActor,
								object: this.remoteTopicUrl,
							},
						},
					};

					await activitypub.inbox.announce({ body: announceActivity });

					const isLocked = await topics.getTopicField(this.remoteTid, 'locked');
					assert.strictEqual(isLocked, 0, 'mirrored topic should be unlocked');
				});
			});
		});

		describe('.lock', () => {
			before(async function () {
				this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				const { cid } = await categories.create({ name: utils.generateUUID() });
				const { postData, topicData } = await topics.post({
					cid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				this.tid = topicData.tid;
				this.pid = postData.pid;

				// Move the topic into a remote category
				this.remoteCid = 'https://example.org/category/1';
				this.remoteActor = 'https://example.org/user/alice';
				await db.setObject(`categoryRemote:${this.remoteCid}`, {
					cid: this.remoteCid,
					name: 'Remote Category',
					slug: 'remote-category',
				});
				await topics.setTopicField(this.tid, 'cid', this.remoteCid);
			});

			after(() => {
				activitypub._sent.clear();
			});

			it('should lock a topic in a remote category when the category actor sends a Lock activity', async function () {
				// Verify topic is unlocked
				const isLocked = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLocked, 0);

				// Create a Lock activity from the category actor itself
				const lockActivity = {
					type: 'Lock',
					actor: this.remoteCid,
					object: `${nconf.get('url')}/topic/${this.tid}`,
				};

				await activitypub.inbox.lock({ body: lockActivity });

				// Verify topic is now locked
				const isLockedAfter = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLockedAfter, 1);
			});

			it('should attribute the lock to the category actor in the topic event log', async function () {
				const events = await topics.events.get(this.tid, this.uid);
				const lockEvent = events.filter(e => e.type === 'lock').pop();
				assert(lockEvent, 'lock event should be logged');
				assert.strictEqual(lockEvent.uid, this.remoteCid);
			});

			it('should do nothing when the topic is already locked', async function () {
				// Topic is already locked from previous test
				const lockActivity = {
					type: 'Lock',
					actor: this.remoteCid,
					object: `${nconf.get('url')}/topic/${this.tid}`,
				};

				await activitypub.inbox.lock({ body: lockActivity });

				// Topic should still be locked (no error)
				const isLocked = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLocked, 1);
			});

			it('should drop requests for topics in local categories', async function () {
				const { cid } = await categories.create({ name: utils.generateUUID() });
				const { topicData } = await topics.post({
					cid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});

				const lockActivity = {
					type: 'Lock',
					actor: this.remoteActor,
					object: `${nconf.get('url')}/topic/${topicData.tid}`,
				};

				await activitypub.inbox.lock({ body: lockActivity });

				const isLocked = await topics.getTopicField(topicData.tid, 'locked');
				assert.strictEqual(isLocked, 0, 'topic in a local category must not be locked');
			});

			it('should throw when the actor is not the category actor', async function () {
				const foreignActor = helpers.mocks.person({ id: 'https://foreign.example/user/alice' });
				const lockActivity = {
					type: 'Lock',
					actor: foreignActor.id,
					object: `${nconf.get('url')}/topic/${this.tid}`,
				};

				// This should throw a privileges error
				await assert.rejects(
					activitypub.inbox.lock({ body: lockActivity }),
					{ message: '[[error:no-privileges]]' },
				);
			});

			it('should reject a Lock from a same-origin non-category actor', async function () {
				// Unlock first so a successful (unauthorized) lock would be visible
				await topics.tools.unlock(this.tid, 'system');
				const lockActivity = {
					type: 'Lock',
					actor: this.remoteActor, // regular account on the same host as the category
					object: `${nconf.get('url')}/topic/${this.tid}`,
				};

				await assert.rejects(
					activitypub.inbox.lock({ body: lockActivity }),
					{ message: '[[error:no-privileges]]' },
				);
				assert.strictEqual(await topics.getTopicField(this.tid, 'locked'), 0);
				// Restore locked state for subsequent tests
				await topics.tools.lock(this.tid, this.remoteCid);
			});

			it('should do nothing if the object does not resolve to a local topic', async function () {
				const lockActivity = {
					type: 'Lock',
					actor: this.remoteActor,
					object: `${nconf.get('url')}/post/999999`,
				};

				await activitypub.inbox.lock({ body: lockActivity });

				// No error should be thrown
				assert(true);
			});

			describe('remote topic mirrored locally', () => {
				let originalGet;

				before(async function () {
					// A topic hosted on example.org, mirrored into a remote category
					// (its main post is stored locally under the remote URL as pid)
					const { topicData } = await topics.post({
						cid: this.remoteCid, uid: this.uid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					});
					this.remoteTid = topicData.tid;
					this.remoteActor = 'https://example.org/user/alice';
					this.remoteTopicUrl = 'https://example.org/topic/5';
					this.remoteMainPid = 'https://example.org/post/42';
					await topics.setTopicField(this.remoteTid, 'mainPid', this.remoteMainPid);
					await db.setObject(`post:${this.remoteMainPid}`, {
						pid: this.remoteMainPid,
						uid: this.remoteActor,
						tid: String(this.remoteTid),
						content: utils.generateUUID(),
					});
					await db.sortedSetAdd(`tid:${this.remoteTid}:posts`, 1, this.remoteMainPid);

					// A remote reply whose URL tail collides with the pid of a post
					// in a *different* local topic (guards against extracting numeric
					// pids from remote URLs)
					const { cid: otherCid } = await categories.create({ name: utils.generateUUID() });
					const { topicData: otherTopic, postData: otherPost } = await topics.post({
						cid: otherCid, uid: this.uid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					});
					this.collidingTid = otherTopic.tid;
					this.remoteReplyUrl = `https://example.org/post/${otherPost.pid}`;

					// example.org serves its topic as a collection of post URLs
					originalGet = activitypub.get;
					activitypub.get = async (type, id, url, options) => {
						if (url === this.remoteTopicUrl) {
							return {
								'@context': 'https://www.w3.org/ns/activitystreams',
								id: this.remoteTopicUrl,
								type: 'OrderedCollection',
								totalItems: 2,
								orderedItems: [this.remoteMainPid, this.remoteReplyUrl],
							};
						}
						return originalGet(type, id, url, options);
					};
				});

				after(() => {
					activitypub.get = originalGet;
				});

				it('should lock the mirrored topic, not a topic with a colliding local pid', async function () {
					const lockActivity = {
						type: 'Lock',
						actor: this.remoteCid,
						object: this.remoteTopicUrl,
					};

					await activitypub.inbox.lock({ body: lockActivity });

					const [mirroredLocked, collidingLocked] = await Promise.all([
						topics.getTopicField(this.remoteTid, 'locked'),
						topics.getTopicField(this.collidingTid, 'locked'),
					]);
					assert.strictEqual(mirroredLocked, 1, 'mirrored topic should be locked');
					assert.notStrictEqual(collidingLocked, 1, 'colliding local topic must not be locked');
				});

				it('should unlock the mirrored topic afterwards', async function () {
					const undoActivity = {
						type: 'Undo',
						actor: this.remoteCid,
						object: {
							id: `${this.remoteTopicUrl}#activity/lock/123`,
							type: 'Lock',
							actor: this.remoteCid,
							object: this.remoteTopicUrl,
						},
					};

					await activitypub.inbox.undo({ body: undoActivity });

					const isLocked = await topics.getTopicField(this.remoteTid, 'locked');
					assert.strictEqual(isLocked, 0, 'mirrored topic should be unlocked');
				});
			});
		});

		describe('announcing an activity with invalid addressing', () => {
			before(async function () {
				this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				const { cid } = await categories.create({ name: utils.generateUUID() });
				const { postData } = await topics.post({
					cid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				this.postUrl = `${nconf.get('url')}/post/${postData.pid}`;
			});

			after(() => {
				activitypub._sent.clear();
			});

			it('should reject an Undo(Like) instead of leaving the error unhandled', async function () {
				const { id: actor } = helpers.mocks.person();
				const { activity: like } = helpers.mocks.like({ actor, object: this.postUrl });
				const { activity } = helpers.mocks.undo({ actor, object: like });
				activity.to = 5;

				await assert.rejects(activitypub.inbox.undo({ body: activity }), TypeError);
			});

			it('should reject an Update of a new reply instead of leaving the error unhandled', async function () {
				const { note } = helpers.mocks.note({ inReplyTo: this.postUrl });
				const { activity } = helpers.mocks.update({ actor: note.attributedTo, object: note });
				activity.to = 5;

				await assert.rejects(activitypub.inbox.update({ body: activity }), TypeError);
			});
		});

		describe('.undo', () => {
			before(async function () {
				this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				const { cid } = await categories.create({ name: utils.generateUUID() });
				const { postData, topicData } = await topics.post({
					cid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				this.tid = topicData.tid;
				this.pid = postData.pid;

				// Move the topic into a remote category and lock it first
				this.remoteCid = 'https://example.org/category/2';
				this.remoteActor = 'https://example.org/user/bob';
				await db.setObject(`categoryRemote:${this.remoteCid}`, {
					cid: this.remoteCid,
					name: 'Remote Category',
					slug: 'remote-category',
				});
				await topics.setTopicField(this.tid, 'cid', this.remoteCid);
				await topics.tools.lock(this.tid, 'system');
			});

			after(() => {
				activitypub._sent.clear();
			});

			it('should unlock a topic in a remote category when the category actor sends an Undo of the Lock', async function () {
				const undoActivity = {
					type: 'Undo',
					actor: this.remoteCid,
					object: {
						id: `${nconf.get('url')}/topic/${this.tid}#activity/lock/123`,
						type: 'Lock',
						actor: this.remoteCid,
						object: `${nconf.get('url')}/topic/${this.tid}`,
					},
				};

				await activitypub.inbox.undo({ body: undoActivity });

				// Verify topic is now unlocked
				const isLocked = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLocked, 0);
			});

			it('should do nothing when the topic is not locked', async function () {
				const undoActivity = {
					type: 'Undo',
					actor: this.remoteCid,
					object: {
						id: `${nconf.get('url')}/topic/${this.tid}#activity/lock/123`,
						type: 'Lock',
						actor: this.remoteCid,
						object: `${nconf.get('url')}/topic/${this.tid}`,
					},
				};

				await activitypub.inbox.undo({ body: undoActivity });

				// Topic should still be unlocked
				const isLocked = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLocked, 0);
			});

			it('should drop requests for topics in local categories', async function () {
				const { cid } = await categories.create({ name: utils.generateUUID() });
				const { topicData } = await topics.post({
					cid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				await topics.tools.lock(topicData.tid, 'system');

				const undoActivity = {
					type: 'Undo',
					actor: this.remoteActor,
					object: {
						id: `${nconf.get('url')}/topic/${topicData.tid}#activity/lock/123`,
						type: 'Lock',
						actor: this.remoteActor,
						object: `${nconf.get('url')}/topic/${topicData.tid}`,
					},
				};

				await activitypub.inbox.undo({ body: undoActivity });

				const isLocked = await topics.getTopicField(topicData.tid, 'locked');
				assert.strictEqual(isLocked, 1, 'topic in a local category must not be unlocked');
			});

			it('should throw when the actor is not the category actor', async function () {
				const foreignActor = helpers.mocks.person({ id: 'https://foreign.example/user/alice' });
				const undoActivity = {
					type: 'Undo',
					actor: foreignActor.id,
					object: {
						id: `${nconf.get('url')}/topic/${this.tid}#activity/lock/123`,
						type: 'Lock',
						actor: this.remoteActor,
						object: `${nconf.get('url')}/topic/${this.tid}`,
					},
				};

				// This should throw a privileges error
				await assert.rejects(
					activitypub.inbox.undo({ body: undoActivity }),
					{ message: '[[error:no-privileges]]' },
				);
			});

			it('should reject an Undo from a same-origin non-category actor', async function () {
				// Re-lock the topic first
				await topics.tools.lock(this.tid, 'system');
				const undoActivity = {
					type: 'Undo',
					actor: this.remoteActor, // regular account on the same host as the category
					object: {
						id: `${nconf.get('url')}/topic/${this.tid}#activity/lock/999`,
						type: 'Lock',
						actor: this.remoteActor,
						object: `${nconf.get('url')}/topic/${this.tid}`,
					},
				};

				await assert.rejects(
					activitypub.inbox.undo({ body: undoActivity }),
					{ message: '[[error:no-privileges]]' },
				);
				assert.strictEqual(await topics.getTopicField(this.tid, 'locked'), 1);
			});

			it('should resolve an embedded Lock activity reference', async function () {
				// Re-lock the topic first
				await topics.tools.lock(this.tid, 'system');

				const undoActivity = {
					type: 'Undo',
					actor: this.remoteCid,
					object: {
						id: `${nconf.get('url')}/topic/${this.tid}#activity/lock/456`,
						type: 'Lock',
						actor: this.remoteActor,
						object: `${nconf.get('url')}/topic/${this.tid}`,
					},
				};

				await activitypub.inbox.undo({ body: undoActivity });

				const isLocked = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLocked, 0, 'topic should be unlocked via embedded Lock reference');
			});

			it('should ignore an Undo that does not reference a Lock', async function () {
				// Re-lock the topic first
				await topics.tools.lock(this.tid, 'system');

				const undoActivity = {
					type: 'Undo',
					actor: this.remoteActor,
					object: {
						id: `${nconf.get('url')}/topic/${this.tid}#activity/announce/789`,
						type: 'Announce',
						actor: this.remoteActor,
					},
				};

				await activitypub.inbox.undo({ body: undoActivity });

				const isLocked = await topics.getTopicField(this.tid, 'locked');
				assert.strictEqual(isLocked, 1, 'topic must remain locked when Undo does not reference a Lock');
			});
		});

		describe('.remove/.move', () => {
			let originalGet;

			const setupMirroredTopic = async function (topicUrl, mainPid) {
				const { topicData } = await topics.post({
					cid: this.remoteCid, uid: this.uid,
					title: utils.generateUUID(),
					content: utils.generateUUID(),
				});
				const tid = topicData.tid;
				await topics.setTopicField(tid, 'mainPid', mainPid);
				await db.setObject(`post:${mainPid}`, {
					pid: mainPid,
					uid: this.remoteActor,
					tid: String(tid),
					content: utils.generateUUID(),
				});
				await db.sortedSetAdd(`tid:${tid}:posts`, 1, mainPid);
				this.topicUrls.set(topicUrl, mainPid);
				return tid;
			};

			before(async function () {
				this.uid = await user.create({ username: utils.generateUUID().slice(0, 10) });
				this.remoteCid = 'https://example.org/category/remove-move';
				this.remoteActor = 'https://example.org/user/mallory';
				this.topicUrls = new Map();
				originalGet = activitypub.get;
				const topicUrls = this.topicUrls;
				activitypub.get = async (type, id, url, options) => {
					if (topicUrls.has(url)) {
						return {
							'@context': 'https://www.w3.org/ns/activitystreams',
							id: url,
							type: 'OrderedCollection',
							totalItems: 1,
							orderedItems: [topicUrls.get(url)],
						};
					}
					return originalGet(type, id, url, options);
				};
			});

			after(() => {
				activitypub.get = originalGet;
			});

			it('should reject a Remove from a same-origin non-category actor', async function () {
				const topicUrl = 'https://example.org/topic/remove-1';
				const tid = await setupMirroredTopic.call(this, topicUrl, 'https://example.org/post/remove-1');
				await assert.rejects(
					activitypub.inbox.remove({
						body: {
							type: 'Remove',
							actor: this.remoteActor,
							object: { type: 'OrderedCollection', id: topicUrl },
							target: this.remoteCid,
						},
					}),
					{ message: '[[error:no-privileges]]' },
				);
				assert.strictEqual(await topics.getTopicField(tid, 'cid'), this.remoteCid);
			});

			it('should remove a mirrored topic when the category actor sends a Remove', async function () {
				const topicUrl = 'https://example.org/topic/remove-2';
				const tid = await setupMirroredTopic.call(this, topicUrl, 'https://example.org/post/remove-2');
				await activitypub.inbox.remove({
					body: {
						type: 'Remove',
						actor: this.remoteCid,
						object: { type: 'OrderedCollection', id: topicUrl },
						target: this.remoteCid,
					},
				});
				assert.strictEqual(await topics.getTopicField(tid, 'cid'), -1);
			});

			it('should reject a Move from a same-origin non-category actor', async function () {
				const topicUrl = 'https://example.org/topic/move-1';
				const tid = await setupMirroredTopic.call(this, topicUrl, 'https://example.org/post/move-1');
				await assert.rejects(
					activitypub.inbox.move({
						body: {
							type: 'Move',
							actor: this.remoteActor,
							object: { type: 'OrderedCollection', id: topicUrl },
							origin: this.remoteCid,
							target: 'https://example.org/category/other',
						},
					}),
					{ message: '[[error:no-privileges]]' },
				);
				assert.strictEqual(await topics.getTopicField(tid, 'cid'), this.remoteCid);
			});

			it('should move a mirrored topic when the source category actor sends a Move', async function () {
				const topicUrl = 'https://example.org/topic/move-2';
				const tid = await setupMirroredTopic.call(this, topicUrl, 'https://example.org/post/move-2');
				await activitypub.inbox.move({
					body: {
						type: 'Move',
						actor: this.remoteCid,
						object: { type: 'OrderedCollection', id: topicUrl },
						origin: this.remoteCid,
						target: 'https://example.org/category/other',
					},
				});
				assert.strictEqual(await topics.getTopicField(tid, 'cid'), 'https://example.org/category/other');
			});
		});
	});
});

