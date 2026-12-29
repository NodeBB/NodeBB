'use strict';

const assert = require('assert');

const nconf = require('nconf');
const util = require('util');

const sleep = util.promisify(setTimeout);

const db = require('./mocks/databasemock');
const meta = require('../src/meta');
const User = require('../src/user');
const Groups = require('../src/groups');
const Messaging = require('../src/messaging');
const plugins = require('../src/plugins');
const api = require('../src/api');
const helpers = require('./helpers');
const request = require('../src/request');
const translator = require('../src/translator');
const utils = require('../src/utils');

describe('Messaging Library', () => {
	const mocks = {
		users: {
			foo: {}, // the admin
			bar: {},
			baz: {}, // the user with chat restriction enabled
			herp: {},
		},
	};
	let roomId;

	let chatMessageDelay;

	const callv3API = async (method, path, body, user) => {
		const options = {
			body,
			jar: mocks.users[user].jar,
		};

		if (method !== 'get') {
			options.headers = {
				'x-csrf-token': mocks.users[user].csrf,
			};
		}

		return request[method](`${nconf.get('url')}/api/v3${path}`, options);
	};

	before(async () => {
		mocks.users.foo.uid = await User.create({ username: 'foo', password: 'barbar' }); // admin
		mocks.users.bar.uid = await User.create({ username: 'bar', password: 'bazbaz' }); // admin
		mocks.users.baz.uid = await User.create({ username: 'baz', password: 'quuxquux' }); // restricted user
		mocks.users.herp.uid = await User.create({ username: 'herp', password: 'derpderp' }); // a regular user

		await Groups.join('administrators', mocks.users.foo.uid);
		await User.setSetting(mocks.users.baz.uid, 'disableIncomingChats', '1');

		({ jar: mocks.users.foo.jar, csrf_token: mocks.users.foo.csrf } = await helpers.loginUser('foo', 'barbar'));
		({ jar: mocks.users.bar.jar, csrf_token: mocks.users.bar.csrf } = await helpers.loginUser('bar', 'bazbaz'));
		({ jar: mocks.users.baz.jar, csrf_token: mocks.users.baz.csrf } = await helpers.loginUser('baz', 'quuxquux'));
		({ jar: mocks.users.herp.jar, csrf_token: mocks.users.herp.csrf } = await helpers.loginUser('herp', 'derpderp'));

		chatMessageDelay = meta.config.chatMessageDelay;
		meta.config.chatMessageDelay = 0;
	});

	after(() => {
		meta.configs.chatMessageDelay = chatMessageDelay;
	});

	describe('.canMessageUser() / canMessageRoom()', () => {
		it('should allow messages to be sent to an unrestricted user', (done) => {
			Messaging.canMessageUser(mocks.users.baz.uid, mocks.users.herp.uid, (err) => {
				assert.ifError(err);
				done();
			});
		});

		it('should NOT allow messages to be sent to a restricted user', async () => {
			await User.setSetting(mocks.users.baz.uid, 'disableIncomingMessages', '1');
			try {
				await Messaging.canMessageUser(mocks.users.herp.uid, mocks.users.baz.uid);
			} catch (err) {
				assert.strictEqual(err.message, '[[error:chat-restricted]]');
			}
		});

		it('should always allow admins through', (done) => {
			Messaging.canMessageUser(mocks.users.foo.uid, mocks.users.baz.uid, (err) => {
				assert.ifError(err);
				done();
			});
		});

		it('should respect allow/deny list when sending chat messages', async () => {
			const uid1 = await User.create({ username: 'allowdeny1', password: 'barbar' });
			const uid2 = await User.create({ username: 'allowdeny2', password: 'bazbaz' });
			const uid3 = await User.create({ username: 'allowdeny3', password: 'bazbaz' });
			await Messaging.canMessageUser(uid1, uid2);

			// rejects uid1 only allows uid3 to chat
			await User.setSetting(uid1, 'chatAllowList', JSON.stringify([uid3]));
			await assert.rejects(
				Messaging.canMessageUser(uid2, uid1),
				{ message: '[[error:chat-restricted]]' },
			);

			// rejects uid2 denies chat from uid1
			await User.setSetting(uid2, 'chatDenyList', JSON.stringify([uid1]));
			await assert.rejects(
				Messaging.canMessageUser(uid1, uid2),
				{ message: '[[error:chat-restricted]]' },
			);
		});

		it('should not allow messaging room if user is muted temporarily or permanently', async () => {
			const twoMinutesFromNow = Date.now() + (2 * 60 * 1000);
			const twoHoursFromNow = Date.now() + (2 * 60 * 60 * 1000);
			const roomId = 0;

			await User.setUserFields(mocks.users.herp.uid, {
				muted: 1,
				mutedUntil: twoMinutesFromNow,
				mutedReason: 'no reason',
			});
			await assert.rejects(Messaging.canMessageRoom(mocks.users.herp.uid, roomId), (err) => {
				assert(err.message.startsWith('[[error:user-muted-for-minutes,'));
				return true;
			});

			await User.setUserFields(mocks.users.herp.uid, {
				muted: 1,
				mutedUntil: twoHoursFromNow,
				mutedReason: 'no reason',
			});
			await assert.rejects(Messaging.canMessageRoom(mocks.users.herp.uid, roomId), (err) => {
				assert(err.message.startsWith('[[error:user-muted-for-hours,'));
				return true;
			});

			await User.setUserFields(mocks.users.herp.uid, {
				muted: 1,
				mutedUntil: 0,
				mutedReason: 'no reason',
			});
			await assert.rejects(Messaging.canMessageRoom(mocks.users.herp.uid, roomId), {
				message: '[[error:user-muted-indefinitely]]',
			});

			await db.deleteObjectFields(`user:${mocks.users.herp.uid}`, [
				'muted', 'mutedUntil', 'mutedReason',
			]);
			await assert.rejects(Messaging.canMessageRoom(mocks.users.herp.uid, roomId), {
				message: '[[error:no-room]]',
			});
		});

		it('should throw if roomId is an array', async () => {
			await assert.rejects(
				Messaging.canMessageRoom(mocks.users.herp.uid, [1, 2, 3]),
				{ message: '[[error:invalid-data]]' }
			);
		});
	});

	describe('rooms', () => {
		const _delay1 = meta.config.chatMessageDelay;
		const _delay2 = meta.config.newbieChatMessageDelay;
		before(async () => {
			meta.config.chatMessageDelay = 0;
			meta.config.newbieChatMessageDelay = 0;
		});

		after(async () => {
			meta.config.chatMessageDelay = _delay1;
			meta.config.newbieChatMessageDelay = _delay2;
		});

		it('should fail to create a new chat room with invalid data', async () => {
			const { body } = await callv3API('post', '/chats', {}, 'foo');
			assert.equal(body.status.message, await translator.translate('[[error:required-parameters-missing, uids]]'));
		});

		it('should return rate limit error on second try', async () => {
			const oldValue = meta.config.chatMessageDelay;
			meta.config.chatMessageDelay = 1000;

			await callv3API('post', '/chats', {
				uids: [mocks.users.baz.uid],
			}, 'foo');

			const { response, body } = await callv3API('post', `/chats`, {
				uids: [mocks.users.baz.uid],
			}, 'foo');

			assert.equal(response.statusCode, 400);
			assert.equal(body.status.code, 'bad-request');
			assert.equal(body.status.message, await translator.translate('[[error:too-many-messages]]'));
			meta.config.chatMessageDelay = oldValue;
		});

		it('should create a new chat room', async () => {
			await User.setSetting(mocks.users.baz.uid, 'disableIncomingMessages', '0');
			const { body } = await callv3API('post', `/chats`, {
				uids: [mocks.users.baz.uid],
				joinLeaveMessages: 1,
			}, 'foo');
			await User.setSetting(mocks.users.baz.uid, 'disableIncomingMessages', '1');

			roomId = body.response.roomId;
			assert(roomId);
		});

		it('should send a user-join system message when a chat room is created', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'foo');
			const { messages } = body.response;
			assert.equal(messages.length, 2);
			assert.strictEqual(messages[0].system, 1);
			assert.strictEqual(messages[0].type, 'user-join');
			assert.strictEqual(messages[0].content, `baz has joined the room <span class="timeago" title="${messages[0].timestampISO}"></span>`);

			const { response, body: body2 } = await callv3API('put', `/chats/${roomId}/messages/${messages[0].messageId}`, {
				message: 'test',
			}, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.equal(body2.status.message, await translator.translate('[[error:cant-edit-chat-message]]'));
		});

		it('should sanitize system messages', async () => {
			const oldValue = meta.config.showFullnameAsDisplayName;
			meta.config.showFullnameAsDisplayName = 1;
			meta.config.hideFullname = 0;
			const uid1 = await User.create({
				username: utils.generateUUID().slice(0, 8),
				fullname: '<script>alert("xss")</script>',
			});
			await User.setSetting(uid1, 'showfullname', 1);
			const uid2 = await User.create({
				username: utils.generateUUID().slice(0, 8),
				fullname: '<img src=x onerror="alert(origin)">',
			});
			await User.setSetting(uid2, 'showfullname', 1);

			const sessMock = {};
			const roomData = await api.chats.create({ uid: uid1, session: sessMock }, {
				joinLeaveMessages: 1,
				uids: [uid2],
			});

			const data = await api.chats.get({ uid: uid1, session: sessMock }, {
				roomId: roomData.roomId,
			});

			assert.strictEqual(data.messages[0].content, `&lt;img src&#x3D;&quot;x&quot; /&gt; has joined the room <span class="timeago" title="${data.messages[0].timestampISO}"></span>`);


			assert.strictEqual(data.messages[1].content, ` has joined the room <span class="timeago" title="${data.messages[1].timestampISO}"></span>`);
			meta.config.showFullnameAsDisplayName = oldValue;
		});

		it('should fail to add user to room with invalid data', async () => {
			let { response, body } = await callv3API('post', `/chats/${roomId}/users`, {}, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:required-parameters-missing, uids]]'));

			({ response, body } = await callv3API('post', `/chats/${roomId}/users`, { uids: [null] }, 'foo'));
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:no-user]]'));
		});

		it('should add a user to room', async () => {
			await callv3API('post', `/chats/${roomId}/users`, { uids: [mocks.users.herp.uid] }, 'foo');
			const isInRoom = await Messaging.isUserInRoom(mocks.users.herp.uid, roomId);
			assert(isInRoom);
		});

		it('should get users in room', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}/users`, {}, 'foo');
			assert(Array.isArray(body.response.users));
			assert.strictEqual(body.response.users.length, 3);
		});

		it('should throw error if user is not in room', async () => {
			const { response, body } = await callv3API('get', `/chats/${roomId}/users`, {}, 'bar');
			assert.strictEqual(response.statusCode, 403);
			assert.equal(body.status.message, await translator.translate('[[error:no-privileges]]'));
		});

		it('should fail to add users to room if max is reached', async () => {
			meta.config.maximumUsersInChatRoom = 2;
			const { response, body } = await callv3API('post', `/chats/${roomId}/users`, { uids: [mocks.users.bar.uid] }, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.equal(body.status.message, await translator.translate('[[error:cant-add-more-users-to-chat-room]]'));
			meta.config.maximumUsersInChatRoom = 0;
		});

		it('should fail to add users to room if user does not exist', async () => {
			const { response, body } = await callv3API('post', `/chats/${roomId}/users`, { uids: [98237498234] }, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:no-user]]'));
		});

		it('should fail to add self to room', async () => {
			const { response, body } = await callv3API('post', `/chats/${roomId}/users`, { uids: [mocks.users.foo.uid] }, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:cant-chat-with-yourself]]'));
		});

		it('should fail to leave room with invalid data', async () => {
			let { response, body } = await callv3API('delete', `/chats/${roomId}/users`, {}, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:required-parameters-missing, uids]]'));

			({ response, body } = await callv3API('delete', `/chats/${roomId}/users`, { uids: [98237423] }, 'foo'));
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:no-user]]'));
		});

		it('should leave the chat room', async () => {
			await callv3API('delete', `/chats/${roomId}/users/${mocks.users.baz.uid}`, {}, 'baz');
			const isUserInRoom = await Messaging.isUserInRoom(mocks.users.baz.uid, roomId);
			assert.equal(isUserInRoom, false);
			assert(await Messaging.isRoomOwner(mocks.users.foo.uid, roomId));
		});

		it('should send a user-leave system message when a user leaves the chat room', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'foo');
			const { messages } = body.response;
			const message = messages.pop();
			assert.strictEqual(message.system, 1);
			assert.strictEqual(message.type, 'user-leave');
			assert.strictEqual(message.content, `baz has left the room <span class="timeago" title="${message.timestampISO}"></span>`);
		});

		it('should not send a user-leave system message when a user tries to leave a room they are not in', async () => {
			await callv3API('delete', `/chats/${roomId}/users/${mocks.users.baz.uid}`, {}, 'baz');
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'foo');
			const { messages } = body.response;

			assert.equal(messages.length, 4);
			let message = messages.pop();
			assert.strictEqual(message.system, 1);
			assert.strictEqual(message.type, 'user-leave');
			assert.strictEqual(message.content, `baz has left the room <span class="timeago" title="${message.timestampISO}"></span>`);

			// The message before should still be a user-join
			message = messages.pop();
			assert.strictEqual(message.system, 1);
			assert.strictEqual(message.type, 'user-join');
			assert.strictEqual(message.content, `herp has joined the room <span class="timeago" title="${message.timestampISO}"></span>`);
		});

		it('should make both users owners on room creation', async () => {
			const { body } = await callv3API('post', '/chats', {
				uids: [mocks.users.foo.uid],
			}, 'herp');
			const { roomId } = body.response;
			assert.deepStrictEqual(
				await Messaging.isRoomOwner([mocks.users.herp.uid, mocks.users.foo.uid], roomId), [true, true]
			);
		});

		it('should change owner when owner leaves room', async () => {
			const { body } = await callv3API('post', '/chats', {
				uids: [mocks.users.foo.uid],
			}, 'herp');

			await callv3API('post', `/chats/${body.response.roomId}/users`, { uids: [mocks.users.baz.uid] }, 'herp');

			await callv3API('delete', `/chats/${body.response.roomId}/users/${mocks.users.herp.uid}`, {}, 'herp');

			assert(await Messaging.isRoomOwner(mocks.users.foo.uid, roomId));
		});

		it('should change owner if owner is deleted', async () => {
			const sender = await User.create({ username: 'deleted_chat_user', password: 'barbar' });
			const { jar: senderJar, csrf_token: senderCsrf } = await helpers.loginUser('deleted_chat_user', 'barbar');

			const receiver = await User.create({ username: 'receiver' });
			const { body } = await request.post(`${nconf.get('url')}/api/v3/chats`, {
				jar: senderJar,
				body: {
					uids: [receiver],
				},
				headers: {
					'x-csrf-token': senderCsrf,
				},
			});
			await User.deleteAccount(sender);
			assert(await Messaging.isRoomOwner(receiver, body.response.roomId));
		});

		it('should fail to remove user from room', async () => {
			let { response, body } = await callv3API('delete', `/chats/${roomId}/users`, {}, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:required-parameters-missing, uids]]'));

			({ response, body } = await callv3API('delete', `/chats/${roomId}/users`, { uids: [null] }, 'foo'));
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:no-user]]'));
		});

		it('should fail to remove user from room if user does not exist', async () => {
			const { response, body } = await callv3API('delete', `/chats/${roomId}/users`, { uids: [99] }, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:no-user]]'));
		});

		it('should remove user from room', async () => {
			const { response, body } = await callv3API('post', `/chats`, {
				uids: [mocks.users.herp.uid],
			}, 'foo');
			const { roomId } = body.response;
			assert.strictEqual(response.statusCode, 200);

			let isInRoom = await Messaging.isUserInRoom(mocks.users.herp.uid, roomId);
			assert(isInRoom);

			await callv3API('delete', `/chats/${roomId}/users`, { uids: [mocks.users.herp.uid] }, 'foo');
			isInRoom = await Messaging.isUserInRoom(mocks.users.herp.uid, roomId);
			assert(!isInRoom);
		});

		it('should fail to send a message to room with invalid data', async () => {
			let { body } = await callv3API('post', `/chats/abc`, { message: 'test' }, 'foo');
			assert.strictEqual(body.status.message, await translator.translate('[[error:invalid-data]]'));

			({ body } = await callv3API('post', `/chats/1`, {}, 'foo'));
			assert.strictEqual(body.status.message, await translator.translate('[[error:required-parameters-missing, message]]'));
		});

		it('should fail to send chat if content is empty', async () => {
			const { body } = await callv3API('post', `/chats/${roomId}`, {
				message: ' ',
			}, 'foo');
			const { status, response } = body;

			assert.deepStrictEqual(response, {});
			assert.equal(status.message, await translator.translate('[[error:invalid-chat-message]]'));
		});

		it('should send a message to a room', async () => {
			const { body } = await callv3API('post', `/chats/${roomId}`, { roomId: roomId, message: 'first chat message' }, 'foo');
			const messageData = body.response;
			assert(messageData);
			assert.equal(messageData.content, 'first chat message');
			assert(messageData.fromUser);
			assert(messageData.roomId, roomId);
			const { content: raw } = await api.chats.getRawMessage(
				{ uid: mocks.users.foo.uid }, { mid: messageData.messageId, roomId }
			);
			assert.equal(raw, 'first chat message');
		});

		it('should fail to send second message due to rate limit', async () => {
			const oldValue = meta.config.chatMessageDelay;
			meta.config.chatMessageDelay = 1000;

			await callv3API('post', `/chats/${roomId}`, { roomId: roomId, message: 'first chat message' }, 'foo');
			const { body } = await callv3API('post', `/chats/${roomId}`, { roomId: roomId, message: 'first chat message' }, 'foo');
			const { status } = body;
			assert.equal(status.message, await translator.translate('[[error:too-many-messages]]'));
			meta.config.chatMessageDelay = oldValue;
		});

		it('should return invalid-data error', async () => {
			await assert.rejects(
				api.chats.getRawMessage({ uid: mocks.users.foo.uid }, undefined),
				{ message: '[[error:invalid-data]]' }
			);


			await assert.rejects(
				api.chats.getRawMessage({ uid: mocks.users.foo.uid }, {}),
				{ message: '[[error:invalid-data]]' }
			);
		});

		it('should not return the raw content of a deleted message to other users', async () => {
			const otherUid = await User.create({ username: 'chatdeletereader' });
			const { body: roomBody } = await callv3API('post', '/chats', {
				uids: [otherUid],
			}, 'bar');
			const deleteRoomId = roomBody.response.roomId;

			const { body: msgBody } = await callv3API('post', `/chats/${deleteRoomId}`, {
				roomId: deleteRoomId, message: 'this message will be deleted',
			}, 'bar');
			const { messageId } = msgBody.response;

			await callv3API('delete', `/chats/${deleteRoomId}/messages/${messageId}/state`, {}, 'bar');

			await assert.rejects(
				api.chats.getRawMessage(
					{ uid: otherUid }, { mid: messageId, roomId: deleteRoomId }
				),
				{ message: '[[error:not-allowed]]' }
			);

			// the sender can still read their own deleted message
			const { content } = await api.chats.getRawMessage(
				{ uid: mocks.users.bar.uid }, { mid: messageId, roomId: deleteRoomId }
			);
			assert.equal(content, 'this message will be deleted');
		});

		it('should return not allowed error if user is not in room', async () => {
			const uids = await User.create({ username: 'dummy' });
			let { body } = await callv3API('post', '/chats', { uids: [uids] }, 'baz');
			const myRoomId = body.response.roomId;
			assert(myRoomId);

			try {
				await api.chats.getRawMessage({ uid: mocks.users.baz.uid }, { mid: 200 });
			} catch (err) {
				assert(err);
				assert.equal(err.message, '[[error:invalid-data]]');
			}

			({ body } = await callv3API('post', `/chats/${myRoomId}`, { roomId: myRoomId, message: 'admin will see this' }, 'baz'));
			const message = body.response;
			const { content } = await api.chats.getRawMessage(
				{ uid: mocks.users.foo.uid }, { mid: message.messageId, roomId: myRoomId }
			);
			assert.equal(content, 'admin will see this');
		});

		it('should not allow global moderators to read raw messages outside their rooms', async () => {
			const gmodUid = await User.create({ username: 'chatglobalmod', password: 'globalmod123' });
			await Groups.join([Groups.GLOBAL_MODERATORS], gmodUid);
			mocks.users.chatglobalmod = {};
			({ jar: mocks.users.chatglobalmod.jar, csrf_token: mocks.users.chatglobalmod.csrf } =
				await helpers.loginUser('chatglobalmod', 'globalmod123'));
			const gmodMateUid = await User.create({ username: 'chatglobalmodmate' });
			const privateMateUid = await User.create({ username: 'chatprivatemate' });

			// a room the global moderator is a member of
			const { body: gmodRoomBody } = await callv3API('post', '/chats', { uids: [gmodMateUid] }, 'chatglobalmod');
			const gmodRoomId = gmodRoomBody.response.roomId;

			// a private room between two other users
			const { body: privateRoomBody } = await callv3API('post', '/chats', { uids: [privateMateUid] }, 'bar');
			const privateRoomId = privateRoomBody.response.roomId;
			const { body: msgBody } = await callv3API('post', `/chats/${privateRoomId}`, {
				roomId: privateRoomId, message: 'private conversation content',
			}, 'bar');
			const privateMid = msgBody.response.messageId;

			const { response, body } = await callv3API('get', `/chats/${gmodRoomId}/messages/${privateMid}/raw`, {}, 'chatglobalmod');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:invalid-mid]]'));

			// the API check must reject it as well, even when called directly
			await assert.rejects(
				api.chats.getRawMessage({ uid: gmodUid }, { mid: privateMid, roomId: gmodRoomId }),
				{ message: '[[error:not-allowed]]' }
			);

			await Groups.leave([Groups.GLOBAL_MODERATORS], gmodUid);
		});

		it('should not return raw content of deleted messages to global moderators', async () => {
			const gmodUid = await User.create({ username: 'chatglobalmod2', password: 'globalmod123' });
			await Groups.join([Groups.GLOBAL_MODERATORS], gmodUid);

			const { body: roomBody } = await callv3API('post', '/chats', { uids: [gmodUid] }, 'bar');
			const roomId = roomBody.response.roomId;

			const { body: msgBody } = await callv3API('post', `/chats/${roomId}`, {
				roomId: roomId, message: 'deleted in a room the global mod is in',
			}, 'bar');
			const messageId = msgBody.response.messageId;

			await callv3API('delete', `/chats/${roomId}/messages/${messageId}/state`, {}, 'bar');

			await assert.rejects(
				api.chats.getRawMessage({ uid: gmodUid }, { mid: messageId, roomId: roomId }),
				{ message: '[[error:not-allowed]]' }
			);

			// admins can still read the raw content of deleted messages
			const { content } = await api.chats.getRawMessage(
				{ uid: mocks.users.foo.uid }, { mid: messageId, roomId: roomId }
			);
			assert.equal(content, 'deleted in a room the global mod is in');

			await Groups.leave([Groups.GLOBAL_MODERATORS], gmodUid);
		});

		it('should still return raw content to global moderators in rooms they belong to', async () => {
			const gmodUid = await User.create({ username: 'chatglobalmod3', password: 'globalmod123' });
			await Groups.join([Groups.GLOBAL_MODERATORS], gmodUid);

			const { body: roomBody } = await callv3API('post', '/chats', { uids: [gmodUid] }, 'bar');
			const roomId = roomBody.response.roomId;

			const { body: msgBody } = await callv3API('post', `/chats/${roomId}`, {
				roomId: roomId, message: 'visible to room members',
			}, 'bar');
			const messageId = msgBody.response.messageId;

			const { content } = await api.chats.getRawMessage({ uid: gmodUid }, { mid: messageId, roomId: roomId });
			assert.equal(content, 'visible to room members');

			await Groups.leave([Groups.GLOBAL_MODERATORS], gmodUid);
		});

		it('should notify offline users of message', async () => {
			meta.config.notificationSendDelay = 0.1;

			const { body } = await callv3API('post', '/chats', { uids: [mocks.users.baz.uid] }, 'foo');
			const { roomId } = body.response;
			assert(roomId);

			await callv3API('post', `/chats/${roomId}/users`, { uids: [mocks.users.herp.uid] }, 'foo');
			await db.sortedSetAdd('users:online', Date.now() - ((meta.config.onlineCutoff * 60000) + 50000), mocks.users.herp.uid);

			await callv3API('post', `/chats/${roomId}`, { roomId: roomId, message: 'second chat message **bold** text' }, 'foo');
			// herp has unread notifications from earlier tests in this file, so wait for the one for this room specifically
			const isThisRoom = (n) => n.nid.startsWith(`chat_${roomId}_${mocks.users.foo.uid}_`);
			const data = await helpers.waitFor(async () => {
				const notifs = await User.notifications.get(mocks.users.herp.uid);
				return notifs.unread.some(isThisRoom) ? notifs : undefined;
			});
			const notification = data.unread.find(isThisRoom);
			assert(notification);
			assert.strictEqual(notification.bodyShort, `New message in <strong>Room ${roomId}</strong>`);
			assert(notification.nid.startsWith(`chat_${roomId}_${mocks.users.foo.uid}_`));
			assert.strictEqual(notification.path, `${nconf.get('relative_path')}/chats/${roomId}`);
		});

		it('should get messages from room', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'foo');
			const { messages } = body.response;
			assert(Array.isArray(messages));

			// Filter out system messages
			const normalMessages = messages.filter(message => !message.system);
			assert.equal(normalMessages[0].roomId, roomId);
			assert.equal(normalMessages[0].fromuid, mocks.users.foo.uid);
		});

		it('should neutralize same-origin framing tags in remote (federated) chat messages', async () => {
			// A remote message has a non-numeric (URL) mid and its raw HTML
			// content must not be able to frame same-origin pages (CWE-601)
			const remoteMid = `https://remote.example.org/notes/${utils.generateUUID()}`;
			const content = 'hello <iframe src="/admin"></iframe> and <embed src="/login"> world';
			await db.setObject(`message:${remoteMid}`, {
				mid: remoteMid,
				content,
				timestamp: Date.now(),
				fromuid: mocks.users.baz.uid,
				roomId: roomId,
			});
			await Messaging.addMessageToRoom(roomId, remoteMid, Date.now());
			try {
				const messages = await Messaging.getMessagesData([remoteMid], mocks.users.foo.uid, roomId, false);
				assert.strictEqual(messages.length, 1);
				assert.ok(!messages[0].content.includes('/admin'), `same-origin iframe src must be neutralized: ${messages[0].content}`);
				assert.ok(!messages[0].content.includes('/login'), `same-origin embed src must be neutralized: ${messages[0].content}`);
				assert.ok(messages[0].content.includes('hello'), 'text content should be preserved');
			} finally {
				await db.delete(`message:${remoteMid}`);
				await db.sortedSetRemove(`chat:room:${roomId}:mids`, remoteMid);
			}
		});

		it('should keep cross-origin iframes in remote (federated) chat messages', async () => {
			// Legitimate embeds (e.g. video) from remote actors must keep working
			const remoteMid = `https://remote.example.org/notes/${utils.generateUUID()}`;
			const content = 'video <iframe src="https://www.youtube.com/embed/xyz"></iframe> embed';
			await db.setObject(`message:${remoteMid}`, {
				mid: remoteMid,
				content,
				timestamp: Date.now(),
				fromuid: mocks.users.baz.uid,
				roomId: roomId,
			});
			await Messaging.addMessageToRoom(roomId, remoteMid, Date.now());
			try {
				const messages = await Messaging.getMessagesData([remoteMid], mocks.users.foo.uid, roomId, false);
				assert.strictEqual(messages.length, 1);
				assert.ok(messages[0].content.includes('youtube.com/embed/xyz'), `cross-origin iframe should be kept: ${messages[0].content}`);
			} finally {
				await db.delete(`message:${remoteMid}`);
				await db.sortedSetRemove(`chat:room:${roomId}:mids`, remoteMid);
			}
		});

		it('should keep cross-origin iframes in local chat messages', async () => {
			// Local users may embed content in chat
			const { body } = await callv3API('post', `/chats/${roomId}`, {
				roomId: roomId,
				message: 'local <iframe src="https://www.youtube.com/embed/xyz"></iframe> embed',
			}, 'foo');
			assert.ok(body.response.content.includes('iframe'), `local iframe should be kept: ${body.response.content}`);
		});

		it('should neutralize same-origin iframe src in local chat messages', async () => {
			// Framing this site is never useful, only a clickjacking vector
			const { body } = await callv3API('post', `/chats/${roomId}`, {
				roomId: roomId,
				message: 'local <iframe src="/admin"></iframe> embed',
			}, 'foo');
			assert.ok(!body.response.content.includes('/admin'), `same-origin iframe src must be neutralized: ${body.response.content}`);
		});

		it('should fail to mark read with invalid data', async () => {
			let _err;
			try {
				await api.chats.mark({ uid: null }, { state: 0, roomId });
			} catch (err) {
				_err = err;
			}
			assert.strictEqual(_err.message, '[[error:invalid-data]]');

			try {
				await api.chats.mark({ uid: mocks.users.foo.uid }, null);
			} catch (err) {
				_err = err;
			}
			assert.strictEqual(_err.message, '[[error:invalid-data]]');
		});

		it('should not error if user is not in room', async () => {
			await api.chats.mark({ uid: mocks.users.herp.uid }, { state: 0, roomId: 10 });
		});

		it('should mark room read', async () => {
			await api.chats.mark({ uid: mocks.users.foo.uid }, { state: 0, roomId: roomId });
		});

		it('should fail to rename room with invalid data', async () => {
			const { body } = await callv3API('put', `/chats/${roomId}`, { name: null }, 'foo');
			assert.strictEqual(body.status.message, await translator.translate('[[error:invalid-data]]'));
		});

		it('should rename room', async () => {
			const { response } = await callv3API('put', `/chats/${roomId}`, { name: 'new room name' }, 'foo');
			assert.strictEqual(response.statusCode, 200);
		});

		it('should send a room-rename system message when a room is renamed', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'foo');
			const { messages } = body.response;

			const message = messages.pop();
			assert.strictEqual(message.system, 1);
			assert.strictEqual(message.type, 'room-rename');
			assert.strictEqual(message.content, `foo has renamed this room to "new room name" <span class="timeago" title="${message.timestampISO}"></span>`);
		});

		it('should fail to load room with invalid-data', async () => {
			const { body } = await callv3API('get', `/chats/abc`, {}, 'foo');
			assert.strictEqual(body.status.message, await translator.translate('[[error:invalid-data]]'));
		});

		it('should fail to load room if user is not in', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'baz');
			assert.strictEqual(body.status.message, await translator.translate('[[error:no-privileges]]'));
		});

		it('should load chat room', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'foo');
			assert.strictEqual(body.response.roomName, 'new room name');
		});

		it('should return true if user is dnd', async () => {
			await db.setObjectField(`user:${mocks.users.herp.uid}`, 'status', 'dnd');
			const { status } = await api.users.getStatus({ uid: mocks.users.foo.uid }, { uid: mocks.users.herp.uid });
			assert.strictEqual(status, 'dnd');
		});

		it('should fail to load recent chats with invalid data', async () => {
			await assert.rejects(
				api.chats.list({ uid: mocks.users.foo.uid }, undefined),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.chats.list({ uid: mocks.users.foo.uid }, { start: null }),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.chats.list({ uid: mocks.users.foo.uid }, { start: 0, uid: null }),
				{ message: '[[error:invalid-data]]' }
			);
		});

		it('should load recent chats of user', async () => {
			const { rooms } = await api.chats.list(
				{ uid: mocks.users.foo.uid }, { start: 0, stop: 9, uid: mocks.users.foo.uid }
			);
			assert(Array.isArray(rooms));
		});

		it('should escape teaser in the rendered html', async () => {
			await callv3API('post', `/chats/${roomId}`, { roomId: roomId, message: '<svg/onload=alert(document.location);' }, 'foo');
			const { rooms } = await api.chats.list(
				{ uid: mocks.users.foo.uid }, { start: 0, stop: 9, uid: mocks.users.foo.uid }
			);
			// in the api not escaped
			assert.equal(rooms[0].teaser.content, '<svg/onload=alert(document.location);');

			const { response, body } = await request.get(`${nconf.get('url')}/chats/${roomId}`, {
				jar: mocks.users.foo.jar,
			});
			// in the rendered output should be escaped
			assert(body.includes('&lt;svg/onload&#x3D;alert(document.location)'));
		});

		it('should not translate chat messages if they have translation keys', async () => {
			const message = '[[global:403.login]]';
			await callv3API('post', `/chats/${roomId}`, { roomId, message }, 'foo');
			const { rooms } = await api.chats.list(
				{ uid: mocks.users.foo.uid }, { start: 0, stop: 9, uid: mocks.users.foo.uid }
			);
			const room = await api.chats.get({ uid: mocks.users.foo.uid }, { uid: mocks.users.foo.uid, roomId });
			// in the api not escaped
			assert.strictEqual(room.messages[room.messages.length - 1].content, message);
			assert.strictEqual(rooms[0].teaser.content, message);

			// in the html escaped
			const { response, body } = await request.get(`${nconf.get('url')}/chats/${roomId}`, {
				jar: mocks.users.foo.jar,
			});
			assert(body.includes(message));
			assert(!body.includes('Perhaps you should'));
		});

		it('should escape chatWithMessage', async () => {
			const oldValue = meta.config.showFullnameAsDisplayName;
			meta.config.showFullnameAsDisplayName = true;

			const uid = await User.create({ username: 'escapedsender', fullname: '<svg/onload=alert(document.location);' });
			await User.setSetting(uid, 'showfullname', 1);

			await callv3API('post', '/chats', { uids: [uid] }, 'foo');

			const { rooms } = await api.chats.list(
				{ uid: mocks.users.foo.uid }, { start: 0, stop: 9, uid: mocks.users.foo.uid }
			);

			const { response, body } = await request.get(`${nconf.get('url')}/chats/${rooms[0].roomId}`, {
				jar: mocks.users.foo.jar,
			});

			assert(body.includes(`Chat with <a href="${nconf.get('relative_path')}/uid/${uid}">&lt;svg/onload&#x3D;alert(document.location);</a>`));

			const result = await request.get(`${nconf.get('url')}/api/user/foo/chats/${rooms[0].roomId}`, {
				jar: mocks.users.foo.jar,
			});
			assert.strictEqual(
				result.body.chatWithMessage,
				`[[modules:chat.chat-with-usernames-1, ${nconf.get('relative_path')}/uid/${uid}, &lt;svg/onload&#x3D;alert(document.location);]]`
			);

			meta.config.showFullnameAsDisplayName = oldValue;
		});

		it('should fail to check if user has private chat with invalid data', async () => {
			await assert.rejects(
				api.users.getPrivateRoomId({ uid: null }, undefined),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.users.getPrivateRoomId({ uid: mocks.users.foo.uid }, undefined),
				{ message: '[[error:invalid-data]]' }
			);
		});

		it('should check if user has private chat with another uid', async () => {
			const { roomId } = await api.users.getPrivateRoomId({ uid: mocks.users.foo.uid }, { uid: mocks.users.herp.uid });
			assert(roomId);
		});

		it('should create a public chat room', async () => {
			const data = await api.chats.create({
				uid: mocks.users.foo.uid,
				session: {},
			}, {
				name: 'public room',
				type: 'public',
				uids: [],
				groups: ['registered-users'],
			});
			assert(data.roomId);
			assert.strictEqual(data.public, true);
		});

		it('should throw if called with an array of roomIds', async () => {
			await assert.rejects(
				api.chats.get({ uid: mocks.users.foo.uid }, { roomId: [1, 2, 3] }),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.chats.post({ uid: mocks.users.foo.uid }, { roomId: [1, 2, 3] }),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.chats.update({ uid: mocks.users.foo.uid }, { roomId: [1, 2, 3] }),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.search.roomUsers({ uid: mocks.users.foo.uid }, { roomId: [1, 2, 3] }),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.chats.getPinnedMessages({ uid: mocks.users.foo.uid }, { roomId: [1, 2, 3] }),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.chats.watch({ uid: mocks.users.foo.uid }, { roomId: [1, 2, 3] }),
				{ message: '[[error:invalid-data]]' }
			);

			await assert.rejects(
				api.chats.users({ uid: mocks.users.foo.uid }, { roomId: [1, 2, 3] }),
				{ message: '[[error:invalid-data]]' }
			);
		});
	});

	describe('toMid', () => {
		let roomId;
		let firstMid;
		before(async () => {
			// create room
			const { body } = await callv3API('post', `/chats`, {
				uids: [mocks.users.bar.uid],
			}, 'foo');
			roomId = body.response.roomId;
			// send message
			const result = await callv3API('post', `/chats/${roomId}`, {
				roomId: roomId,
				message: 'first chat message',
			}, 'foo');

			firstMid = result.body.response.mid;
		});

		it('should fail if toMid is not a number', async () => {
			const result = await callv3API('post', `/chats/${roomId}`, {
				roomId: roomId,
				message: 'invalid',
				toMid: 'osmaosd',
			}, 'foo');
			assert.strictEqual(result.body.status.message, 'Invalid Chat Message ID');
		});

		it('should reply to firstMid using toMid', async () => {
			const { body } = await callv3API('post', `/chats/${roomId}`, {
				roomId: roomId,
				message: 'invalid',
				toMid: firstMid,
			}, 'bar');
			assert(body.response.mid);
		});

		it('should fail if user can not view toMid', async () => {
			// add new user
			await callv3API('post', `/chats/${roomId}/users`, { uids: [mocks.users.herp.uid] }, 'foo');
			// try to reply to firstMid that this user cant see
			const { body } = await callv3API('post', `/chats/${roomId}`, {
				roomId: roomId,
				message: 'invalid',
				toMid: firstMid,
			}, 'herp');
			assert.strictEqual(body.status.message, 'You do not have enough privileges for this action.');
		});
	});

	describe('edit/delete', () => {
		const socketModules = require('../src/socket.io/modules');
		let mid;
		let mid2;
		before(async () => {
			await callv3API('post', `/chats/${roomId}/users`, { uids: [mocks.users.baz.uid] }, 'foo');
			let { body } = await callv3API('post', `/chats/${roomId}`, { roomId: roomId, message: 'first chat message' }, 'foo');
			mid = body.response.messageId;
			({ body } = await callv3API('post', `/chats/${roomId}`, { roomId: roomId, message: 'second chat message' }, 'baz'));
			mid2 = body.response.messageId;
		});

		after(async () => {
			await callv3API('delete', `/chats/${roomId}/users/${mocks.users.baz.uid}`, {}, 'baz');
		});

		it('should fail to edit message with invalid data', async () => {
			let { response, body } = await callv3API('put', `/chats/1/messages/10000`, { message: 'foo' }, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:invalid-mid]]'));

			({ response, body } = await callv3API('put', `/chats/${roomId}/messages/${mid}`, {}, 'foo'));
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:invalid-chat-message]]'));
		});

		it('should fail to edit message if new content is empty string', async () => {
			const { response, body } = await callv3API('put', `/chats/${roomId}/messages/${mid}`, { message: ' ' }, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:invalid-chat-message]]'));
		});

		it('should fail to edit message if not own message', async () => {
			const { response, body } = await callv3API('put', `/chats/${roomId}/messages/${mid}`, { message: 'message edited' }, 'herp');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:cant-edit-chat-message]]'));
		});

		it('should fail to edit message if message not in room', async () => {
			const { response, body } = await callv3API('put', `/chats/${roomId}/messages/1014`, { message: 'message edited' }, 'herp');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, await translator.translate('[[error:invalid-mid]]'));
		});

		it('should edit message', async () => {
			let { response, body } = await callv3API('put', `/chats/${roomId}/messages/${mid}`, { message: 'message edited' }, 'foo');
			assert.strictEqual(response.statusCode, 200);
			assert.strictEqual(body.response.content, 'message edited');

			({ response, body } = await callv3API('get', `/chats/${roomId}/messages/${mid}`, {}, 'foo'));
			assert.strictEqual(response.statusCode, 200);
			assert.strictEqual(body.response.content, 'message edited');
		});

		it('should fail to delete message if not owner', async () => {
			const { response, body } = await callv3API('delete', `/chats/${roomId}/messages/${mid}/state`, {}, 'herp');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, 'You are not allowed to delete this message');
		});

		it('should mark the message as deleted', async () => {
			await callv3API('delete', `/chats/${roomId}/messages/${mid}/state`, {}, 'foo');
			const value = await db.getObjectField(`message:${mid}`, 'deleted');
			assert.strictEqual(1, parseInt(value, 10));
		});

		it('should show deleted message to original users', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'foo');
			const { messages } = body.response;

			// Reduce messages to their mids
			const mids = messages.reduce((mids, cur) => {
				mids.push(cur.messageId);
				return mids;
			}, []);

			assert(mids.includes(mid));
		});

		it('should not show deleted message to other users', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}`, {}, 'herp');
			const { messages } = body.response;
			messages.forEach((msg) => {
				assert(!msg.deleted || msg.content === '[[modules:chat.message-deleted]]', msg.content);
			});
		});

		it('should not show deleted message to other users', async () => {
			const { body } = await callv3API('get', `/chats/${roomId}/messages/${mid}`, {}, 'herp');
			const message = body.response;
			assert.strictEqual(message.deleted, 1);
			assert.strictEqual(message.content, '[[modules:chat.message-deleted]]');
		});

		it('should error out if a message is deleted again', async () => {
			const { response, body } = await callv3API('delete', `/chats/${roomId}/messages/${mid}/state`, {}, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, 'This chat message has already been deleted.');
		});

		it('should restore the message', async () => {
			await callv3API('post', `/chats/${roomId}/messages/${mid}`, {}, 'foo');
			const value = await db.getObjectField(`message:${mid}`, 'deleted');
			assert.strictEqual(0, parseInt(value, 10));
		});

		it('should error out if a message is restored again', async () => {
			const { response, body } = await callv3API('post', `/chats/${roomId}/messages/${mid}`, {}, 'foo');
			assert.strictEqual(response.statusCode, 400);
			assert.strictEqual(body.status.message, 'This chat message has already been restored.');
		});

		it('should reduce messageCount property of chat room when a message is purged', async () => {
			const { body: roomBody } = await callv3API('post', '/chats', {
				uids: [mocks.users.baz.uid],
			}, 'foo');
			const purgeRoomId = roomBody.response.roomId;

			// Send 3 messages
			const { body: msg1 } = await callv3API('post', `/chats/${purgeRoomId}`, {
				roomId: purgeRoomId, message: 'message one',
			}, 'foo');
			const { body: msg2 } = await callv3API('post', `/chats/${purgeRoomId}`, {
				roomId: purgeRoomId, message: 'message two',
			}, 'foo');
			const { body: msg3 } = await callv3API('post', `/chats/${purgeRoomId}`, {
				roomId: purgeRoomId, message: 'message three',
			}, 'foo');

			const mids = [msg1.response.messageId, msg2.response.messageId, msg3.response.messageId];

			// Verify messageCount is 3
			let msgCount = await db.getObjectField(`chat:room:${purgeRoomId}`, 'messageCount');
			assert.strictEqual(parseInt(msgCount, 10), 3);

			// Purge one message
			await Messaging.purgeMessage(mids[1]);

			// Verify messageCount is now 2
			msgCount = await db.getObjectField(`chat:room:${purgeRoomId}`, 'messageCount');
			assert.strictEqual(parseInt(msgCount, 10), 2);
		});

		describe('disabled via ACP', () => {
			before(async () => {
				meta.config.disableChatMessageEditing = true;
			});

			after(async () => {
				meta.config.disableChatMessageEditing = false;
			});

			it('should error out for regular users', async () => {
				const { response, body } = await callv3API('delete', `/chats/${roomId}/messages/${mid2}/state`, {}, 'baz');
				assert.strictEqual(response.statusCode, 400);
				assert.strictEqual(body.status.message, 'Chat messaging editing is disabled.');
			});

			it('should succeed for administrators', async () => {
				await callv3API('delete', `/chats/${roomId}/messages/${mid2}/state`, {}, 'foo');
				await callv3API('post', `/chats/${roomId}/messages/${mid2}`, {}, 'foo');
			});

			it('should succeed for global moderators', async () => {
				await Groups.join([Groups.GLOBAL_MODERATORS], mocks.users.baz.uid);

				await callv3API('delete', `/chats/${roomId}/messages/${mid2}/state`, {}, 'baz');
				await callv3API('post', `/chats/${roomId}/messages/${mid2}`, {}, 'baz');

				await Groups.leave([Groups.GLOBAL_MODERATORS], mocks.users.baz.uid);
			});
		});
	});

	describe('searchRecentChats', () => {
		const searchPlugin = 'messaging-search-test';
		const searchHook = 'filter:messaging.searchMessages';
		let alice;
		let bob;
		let carol;
		let namedRoom;
		let contentRoom;
		let joinCutoffRoom;
		let blockedRoom;
		let filterDeleted = true;
		const _delay = meta.config.newbieChatMessageDelay;

		// stand-in for a search plugin: a naive substring scan over the rooms the
		// core asked about, so the tests exercise the core side of the hook
		async function fakeMessageSearch(data) {
			const perRoom = await Promise.all((data.roomId || []).map(async (roomId) => {
				const mids = await db.getSortedSetRange(`chat:room:${roomId}:mids`, 0, -1);
				const messages = await Messaging.getMessagesFields(mids, ['content', 'deleted', 'system']);
				return mids.filter((mid, idx) => {
					const msg = messages[idx];
					return msg && (!filterDeleted || (!msg.deleted && !msg.system)) &&
						String(msg.content).toLowerCase().includes(String(data.content).toLowerCase());
				});
			}));
			data.ids = data.ids.concat(perRoom.flat().slice(0, data.limit || 100));
			return data;
		}

		async function search(uid, query) {
			const { rooms } = await Messaging.searchRecentChats(uid, uid, query);
			return rooms;
		}

		before(async () => {
			meta.config.newbieChatMessageDelay = 0;
			alice = await User.create({ username: 'alice-search' });
			bob = await User.create({ username: 'bob-search' });
			carol = await User.create({ username: 'carol-search' });

			namedRoom = await Messaging.newRoom(alice, {
				uids: [bob], roomName: 'Roadmap planning',
			});
			await Messaging.addMessage({ uid: bob, roomId: namedRoom, content: 'the last word here' });

			contentRoom = await Messaging.newRoom(alice, { uids: [bob] });
			await Messaging.addMessage({ uid: bob, roomId: contentRoom, content: 'pineapple on pizza' });
			await Messaging.addMessage({ uid: bob, roomId: contentRoom, content: 'something else entirely' });

			blockedRoom = await Messaging.newRoom(alice, { uids: [carol] });
			await Messaging.addMessage({ uid: carol, roomId: blockedRoom, content: 'aubergine casserole' });
		});

		after(async () => {
			meta.config.newbieChatMessageDelay = _delay;
		});

		it('should match a room by its name', async () => {
			const rooms = await search(alice, 'roadmap');
			assert.strictEqual(rooms.length, 1);
			assert.strictEqual(rooms[0].roomId, namedRoom);
		});

		it('should match a room by a participant username', async () => {
			const rooms = await search(alice, 'bob-search');
			assert.strictEqual(rooms.length, 2);
			assert.deepStrictEqual(
				rooms.map(room => room.roomId).sort(), [namedRoom, contentRoom].sort()
			);
		});

		it('should not match message content without a search plugin', async () => {
			// dbsearch ships with core and is active here, so the hook has to be
			// emptied to get at the no-listener behaviour
			const listeners = plugins.loadedHooks[searchHook];
			delete plugins.loadedHooks[searchHook];
			try {
				assert.deepStrictEqual(await search(alice, 'pineapple'), []);
			} finally {
				plugins.loadedHooks[searchHook] = listeners;
			}
		});

		describe('with a search plugin', () => {
			let listeners;

			before(() => {
				// replace the hook rather than adding to it: with dbsearch also
				// listening, results would depend on whether it has indexed these
				// messages yet, which is not the same across database backends
				listeners = plugins.loadedHooks[searchHook];
				plugins.loadedHooks[searchHook] = [];
				plugins.hooks.register(searchPlugin, {
					hook: searchHook,
					method: fakeMessageSearch,
				});
			});

			after(() => {
				plugins.loadedHooks[searchHook] = listeners;
			});

			it('should match a room by message content', async () => {
				const rooms = await search(alice, 'pineapple');
				assert.strictEqual(rooms.length, 1);
				assert.strictEqual(rooms[0].roomId, contentRoom);
			});

			it('should show the matching message as the teaser', async () => {
				const [room] = await search(alice, 'pineapple');
				assert.strictEqual(room.teaser.content, 'pineapple on pizza');
				assert.strictEqual(room.teaser.user.uid, bob);
			});

			it('should expose the position of the matching message', async () => {
				const [room] = await search(alice, 'pineapple');
				assert(room.teaser.index > 0, `expected a position, got ${room.teaser.index}`);
			});

			it('should keep the last message as teaser when the room matched by name', async () => {
				const [room] = await search(alice, 'roadmap');
				assert.strictEqual(room.teaser.content, 'the last word here');
			});

			it('should ignore queries shorter than three characters', async () => {
				assert.deepStrictEqual(await search(alice, 'pi'), []);
			});

			it('should not match messages sent before the user joined a private room', async () => {
				joinCutoffRoom = await Messaging.newRoom(alice, { uids: [bob] });
				await Messaging.addMessage({
					uid: bob, roomId: joinCutoffRoom, content: 'kumquat marmalade',
				});
				await sleep(50);
				await Messaging.addUsersToRoom(alice, [carol], joinCutoffRoom);

				assert.deepStrictEqual(await search(carol, 'kumquat'), []);
				const rooms = await search(alice, 'kumquat');
				assert.strictEqual(rooms.length, 1);
				assert.strictEqual(rooms[0].roomId, joinCutoffRoom);
			});

			it('should not match messages from blocked users', async () => {
				assert.strictEqual((await search(alice, 'aubergine')).length, 1);

				await User.blocks.add(carol, alice);
				assert.deepStrictEqual(await search(alice, 'aubergine'), []);
				await User.blocks.remove(carol, alice);
			});

			it('should not match deleted messages even if the plugin returns them', async () => {
				const deletedRoom = await Messaging.newRoom(alice, { uids: [bob] });
				const { mid } = await Messaging.addMessage({
					uid: bob, roomId: deletedRoom, content: 'persimmon smoothie',
				});
				assert.strictEqual((await search(alice, 'persimmon')).length, 1);

				await Messaging.deleteMessage(mid, bob);
				filterDeleted = false;
				try {
					assert.deepStrictEqual(await search(alice, 'persimmon'), []);
				} finally {
					filterDeleted = true;
				}
			});
		});
	});

	describe('controller', () => {
		it('should 404 if chat is disabled', async () => {
			meta.config.disableChat = 1;
			const { response } = await request.get(`${nconf.get('url')}/user/baz/chats`);

			assert.equal(response.statusCode, 404);
		});

		it('should 401 for guest with not-authorised status code', async () => {
			meta.config.disableChat = 0;
			const { response, body } = await request.get(`${nconf.get('url')}/api/user/baz/chats`);

			assert.equal(response.statusCode, 401);
			assert.equal(body.status.code, 'not-authorised');
		});

		it('should 404 for non-existent user', async () => {
			const { response } = await request.get(`${nconf.get('url')}/user/doesntexist/chats`);
			assert.equal(response.statusCode, 404);
		});
	});

	describe('logged in chat controller', () => {
		let jar;
		before(async () => {
			({ jar } = await helpers.loginUser('herp', 'derpderp'));
		});

		it('should return chats page data', async () => {
			const { response, body } = await request.get(`${nconf.get('url')}/api/user/herp/chats`, { jar });

			assert.equal(response.statusCode, 200);
			assert(Array.isArray(body.rooms));
			assert.equal(body.rooms.length, 3);
			assert.equal(body.title, '[[pages:chats]]');
		});

		it('should return room data', async () => {
			const { response, body } = await request.get(`${nconf.get('url')}/api/user/herp/chats/${roomId}`, { jar });

			assert.equal(response.statusCode, 200);
			assert.equal(body.roomId, roomId);
			assert.equal(body.isOwner, false);
		});

		it('should redirect to chats page', async () => {
			const { response, body } = await request.get(`${nconf.get('url')}/api/chats`, { jar });

			assert.equal(response.statusCode, 200);
			assert.equal(response.headers['x-redirect'], encodeURIComponent('/user/herp/chats'));
			assert.equal(body, '/user/herp/chats');
		});

		it('should search the chats of the uid passed in', async () => {
			const method = async (data) => {
				data.canGet = true;
				return data;
			};
			plugins.hooks.register('test', { hook: 'filter:messaging.canGetRecentChats', method });
			try {
				const query = 'ba';
				const [ownRooms, fooRooms] = await Promise.all([
					Messaging.searchRecentChats(mocks.users.herp.uid, mocks.users.herp.uid, query),
					Messaging.searchRecentChats(mocks.users.foo.uid, mocks.users.foo.uid, query),
				]);
				const { body } = await request.get(`${nconf.get('url')}/api/v3/chats/search?query=${query}&uid=${mocks.users.foo.uid}`, { jar });

				const roomIds = body.response.rooms.map(room => room.roomId);
				assert.deepStrictEqual(roomIds, fooRooms.rooms.map(room => room.roomId));
				assert.notDeepStrictEqual(roomIds, ownRooms.rooms.map(room => room.roomId));
			} finally {
				plugins.hooks.unregister('test', 'filter:messaging.canGetRecentChats', method);
			}
		});

		it('should not search the chats of another user without privileges', async () => {
			const { response } = await request.get(`${nconf.get('url')}/api/v3/chats/search?query=ba&uid=${mocks.users.foo.uid}`, { jar });

			assert.notStrictEqual(response.statusCode, 200);
		});

		it('should return 404 if user is not in room', async () => {
			const data = await helpers.loginUser('baz', 'quuxquux');
			const { response } = await request.get(`${nconf.get('url')}/api/user/baz/chats/${roomId}`, { jar: data.jar });

			assert.equal(response.statusCode, 404);
		});
	});

	describe('public room groups', () => {
		it('should remove members who lose access when the room\'s groups change', async () => {
			const memberUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			await Groups.create({ name: 'public-room-before' });
			await Groups.create({ name: 'public-room-after' });
			await Groups.join('public-room-before', memberUid);

			const roomId = await Messaging.newRoom(mocks.users.foo.uid, {
				type: 'public',
				roomName: utils.generateUUID(),
				groups: ['public-room-before'],
			});
			await Messaging.loadRoom(memberUid, { roomId });
			assert(await Messaging.isUserInRoom(memberUid, roomId));

			await api.chats.update({ uid: mocks.users.foo.uid }, { roomId, groups: ['public-room-after'] });

			assert.strictEqual(await Messaging.isUserInRoom(memberUid, roomId), false);
			assert.strictEqual(await Messaging.isUserInRoom(mocks.users.foo.uid, roomId), true);
		});

		it('should prevent members from inviting users outside the room\'s groups', async () => {
			const memberUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			const outsiderUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			await Groups.create({ name: 'invite-restricted-room' });
			await Groups.join('invite-restricted-room', memberUid);

			const roomId = await Messaging.newRoom(mocks.users.foo.uid, {
				type: 'public',
				roomName: utils.generateUUID(),
				groups: ['invite-restricted-room'],
			});
			await Messaging.loadRoom(memberUid, { roomId });
			assert(await Messaging.isUserInRoom(memberUid, roomId));

			await assert.rejects(
				api.chats.invite({ uid: memberUid }, { roomId, uids: [outsiderUid] }),
				{ message: '[[error:cant-add-users-to-chat-room]]' }
			);
			assert.strictEqual(await Messaging.isUserInRoom(outsiderUid, roomId), false);

			// users who are in the room's groups can still be invited
			const groupMemberUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			await Groups.join('invite-restricted-room', groupMemberUid);
			await api.chats.invite({ uid: memberUid }, { roomId, uids: [groupMemberUid] });
			assert.strictEqual(await Messaging.isUserInRoom(groupMemberUid, roomId), true);
		});
	});

	describe('unread count pushes', () => {
		it('should follow membership changes in a private room', async () => {
			const ownerUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			const leaverUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			const lateUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			const roomId = await Messaging.newRoom(ownerUid, { uids: [leaverUid] });

			const pushedTo = [];
			const { pushUnreadCount } = Messaging;
			Messaging.pushUnreadCount = (uids, data) => {
				pushedTo.push(uids.map(String));
				return pushUnreadCount(uids, data);
			};
			try {
				let message = await Messaging.sendMessage({ uid: ownerUid, roomId, content: 'before the leave' });
				await Messaging.notifyUsersInRoom(ownerUid, roomId, message);

				await Messaging.leaveRoom([leaverUid], roomId);
				await Messaging.addUsersToRoom(ownerUid, [lateUid], roomId);

				message = await Messaging.sendMessage({ uid: ownerUid, roomId, content: 'after the leave' });
				await Messaging.notifyUsersInRoom(ownerUid, roomId, message);
			} finally {
				Messaging.pushUnreadCount = pushUnreadCount;
			}

			const lastPush = pushedTo.pop();
			assert(!lastPush.includes(String(leaverUid)));
			assert(lastPush.includes(String(lateUid)));
		});
	});

	describe('.getTeasers() with blocked users', () => {
		it('should not leak a blocked sender\'s message, falling back to the previous visible message', async () => {
			const blockerUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			const blockeeUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			const roomId = await Messaging.newRoom(blockerUid, { uids: [blockeeUid] });

			await Messaging.sendMessage({ uid: blockerUid, roomId, content: 'visible hello' });
			await Messaging.sendMessage({ uid: blockeeUid, roomId, content: 'BLOCK-BYPASS-SECRET' });

			let [teaser] = await Messaging.getTeasers(blockerUid, [roomId]);
			assert.strictEqual(teaser.content, 'BLOCK-BYPASS-SECRET');

			await User.blocks.add(blockeeUid, blockerUid);
			try {
				[teaser] = await Messaging.getTeasers(blockerUid, [roomId]);
				assert(teaser);
				assert.strictEqual(teaser.content, 'visible hello');
				assert.strictEqual(parseInt(teaser.fromuid, 10), blockerUid);

				const single = await Messaging.getTeaser(blockerUid, roomId);
				assert.strictEqual(single.content, 'visible hello');

				const { rooms } = await api.chats.list({ uid: blockerUid }, { start: 0, stop: 9, uid: blockerUid });
				const room = rooms.find(r => parseInt(r.roomId, 10) === parseInt(roomId, 10));
				assert(room);
				assert.strictEqual(room.teaser.content, 'visible hello');
			} finally {
				await User.blocks.remove(blockeeUid, blockerUid);
			}
		});

		it('should return no teaser when the only messages are from a blocked user', async () => {
			const blockerUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			const blockeeUid = await User.create({ username: utils.generateUUID().slice(0, 10) });
			const roomId = await Messaging.newRoom(blockerUid, { uids: [blockeeUid] });

			await Messaging.sendMessage({ uid: blockeeUid, roomId, content: 'BLOCK-BYPASS-SECRET' });

			await User.blocks.add(blockeeUid, blockerUid);
			try {
				const [teaser] = await Messaging.getTeasers(blockerUid, [roomId]);
				assert.strictEqual(teaser, null);
			} finally {
				await User.blocks.remove(blockeeUid, blockerUid);
			}
		});
	});

	describe('.markRead()', () => {
		const plugins = require('../src/plugins');
		let markReadRoomId;

		before(async () => {
			markReadRoomId = await Messaging.newRoom(mocks.users.foo.uid, {
				uids: [mocks.users.herp.uid],
			});
		});

		async function markReadAndCaptureHook(uid, roomId) {
			const fired = new Promise((resolve) => {
				plugins.hooks.register('my-test-plugin', {
					hook: 'action:messaging.markRead',
					method: resolve,
				});
			});
			await Messaging.markRead(uid, roomId);
			const data = await fired;
			plugins.hooks.unregister('my-test-plugin', 'action:messaging.markRead');
			return data;
		}

		it('should fire action:messaging.markRead with no previous timestamp on first read', async () => {
			const data = await markReadAndCaptureHook(mocks.users.herp.uid, markReadRoomId);

			assert.strictEqual(parseInt(data.uid, 10), mocks.users.herp.uid);
			assert.strictEqual(parseInt(data.roomId, 10), parseInt(markReadRoomId, 10));
			assert(data.timestamp > 0);
			assert.strictEqual(data.prevTimestamp, 0);
		});

		it('should hand the timestamp of the previous read to the hook', async () => {
			const first = await markReadAndCaptureHook(mocks.users.herp.uid, markReadRoomId);
			await sleep(5);
			const second = await markReadAndCaptureHook(mocks.users.herp.uid, markReadRoomId);

			assert.strictEqual(second.prevTimestamp, first.timestamp);
			assert(second.timestamp > second.prevTimestamp);
		});
	});

	describe('.isRoomMember()', () => {
		const plugins = require('../src/plugins');
		let memberRoomId;

		before(async () => {
			memberRoomId = await Messaging.newRoom(mocks.users.foo.uid, {
				uids: [mocks.users.bar.uid],
			});
		});

		it('should report actual membership', async () => {
			assert.strictEqual(await Messaging.isRoomMember(mocks.users.foo.uid, memberRoomId), true);
			assert.strictEqual(await Messaging.isRoomMember(mocks.users.herp.uid, memberRoomId), false);
		});

		it('should accept an array of roomIds', async () => {
			assert.deepStrictEqual(
				await Messaging.isRoomMember(mocks.users.bar.uid, [memberRoomId, 0]),
				[true, false]
			);
		});

		it('should not be overridable via filter:messaging.isUserInRoom', async () => {
			plugins.hooks.register('my-test-plugin', {
				hook: 'filter:messaging.isUserInRoom',
				method: async data => ({ ...data, inRoom: true }),
			});

			try {
				assert.strictEqual(
					await Messaging.isUserInRoom(mocks.users.herp.uid, memberRoomId), true
				);
				assert.strictEqual(
					await Messaging.isRoomMember(mocks.users.herp.uid, memberRoomId), false
				);
			} finally {
				plugins.hooks.unregister('my-test-plugin', 'filter:messaging.isUserInRoom');
			}
		});
	});
});
