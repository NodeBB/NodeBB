'use strict';

// see https://gist.github.com/jfromaniello/4087861#gistcomment-1447029


process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const util = require('util');

const sleep = util.promisify(setTimeout);
const assert = require('assert');
const nconf = require('nconf');

const db = require('./mocks/databasemock');
const user = require('../src/user');
const groups = require('../src/groups');
const categories = require('../src/categories');
const topics = require('../src/topics');
const helpers = require('./helpers');
const meta = require('../src/meta');
const events = require('../src/events');
const utils = require('../src/utils');

const socketAdmin = require('../src/socket.io/admin');
const apiAdmin = require('../src/api/admin');
const messaging = require('../src/messaging');
const Sockets = require('../src/socket.io');
const request = require('../src/request');

describe('socket.io', () => {
	let io;
	let cid;
	let tid;
	let adminUid;
	let regularUid;

	before(async () => {
		adminUid = await user.create({ username: 'admin', password: 'adminpwd' });
		await groups.join('administrators', adminUid);
		regularUid = await user.create({ username: 'regular', password: 'regularpwd', email: 'regular@test.com' }, { emailVerification: 'verify' });
		({ cid } = await categories.create({
			name: 'Test Category',
			description: 'Test category created by testing script',
		}));

		await topics.post({
			uid: adminUid,
			cid: cid,
			title: 'Test Topic',
			content: 'Test topic content',
		});
	});


	it('should connect and auth properly', async () => {
		const { response, csrf_token } = await helpers.loginUser('admin', 'adminpwd');
		io = await helpers.connectSocketIO(response, csrf_token);
		assert(io);
		assert(io.emit);
	});

	it('should return error for unknown event', (done) => {
		io.emit('unknown.event', (err) => {
			assert(err);
			assert.equal(err.message, '[[error:invalid-event, unknown.event]]');
			done();
		});
	});

	it('should return error for unknown event', (done) => {
		io.emit('user.gdpr.__proto__.constructor.toString', (err) => {
			assert(err);
			assert.equal(err.message, '[[error:invalid-event, user.gdpr.__proto__.constructor.toString]]');
			done();
		});
	});

	it('should return error for unknown event', (done) => {
		io.emit('constructor.toString', (err) => {
			assert(err);
			assert.equal(err.message, '[[error:invalid-event, constructor.toString]]');
			done();
		});
	});

	it('should ban a user', async () => {
		const apiUser = require('../src/api/users');
		await apiUser.ban({ uid: adminUid }, { uid: regularUid, reason: 'spammer' });
		const data = await user.getLatestBanInfo(regularUid);
		assert(data.uid);
		assert(data.timestamp);
		assert(data.hasOwnProperty('banned_until'));
		assert(data.hasOwnProperty('banned_until_readable'));
		assert.equal(data.reason, 'spammer');
	});

	it('should return ban reason', (done) => {
		user.bans.getReason(regularUid, (err, reason) => {
			assert.ifError(err);
			assert.equal(reason, 'spammer');
			done();
		});
	});

	it('should unban a user', async () => {
		const apiUser = require('../src/api/users');
		await apiUser.unban({ uid: adminUid }, { uid: regularUid });
		const isBanned = await user.bans.isBanned(regularUid);
		assert(!isBanned);
	});

	describe('user create/delete', () => {
		let uid;
		const apiUsers = require('../src/api/users');
		it('should create a user', async () => {
			const userData = await apiUsers.create({ uid: adminUid }, { username: 'foo1' });
			uid = userData.uid;
			const isMember = await groups.isMember(userData.uid, 'registered-users');
			assert(isMember);
		});

		it('should delete users', async () => {
			await apiUsers.delete({ uid: adminUid }, { uid });
			await helpers.waitFor(async () => !(await groups.isMember(uid, 'registered-users')));
			const isMember = await groups.isMember(uid, 'registered-users');
			assert(!isMember);
		});

		it('should error if user does not exist', async () => {
			let err;
			try {
				await apiUsers.deleteMany({ uid: adminUid }, { uids: [uid] });
			} catch (_err) {
				err = _err;
			}
			assert.strictEqual(err.message, '[[error:no-user]]');
		});

		it('should delete users and their content', async () => {
			const userData = await apiUsers.create({ uid: adminUid }, { username: 'foo2' });
			await apiUsers.deleteMany({ uid: adminUid }, { uids: [userData.uid] });
			await helpers.waitFor(async () => !(await groups.isMember(userData.uid, 'registered-users')));
			const isMember = await groups.isMember(userData.uid, 'registered-users');
			assert(!isMember);
		});

		it('should error with invalid data', async () => {
			let err;
			try {
				await apiUsers.create({ uid: adminUid }, null);
			} catch (_err) {
				err = _err;
			}
			assert.strictEqual(err.message, '[[error:invalid-data]]');
		});
	});

	it('should load user groups', async () => {
		const { users } = await socketAdmin.user.loadGroups({ uid: adminUid }, [adminUid]);
		assert.strictEqual(users[0].username, 'admin');
		assert(Array.isArray(users[0].groups));
	});

	it('should error with invalid data set user reputation', async () => {
		await assert.rejects(
			socketAdmin.user.setReputation({ uid: adminUid }, null),
			{ message: '[[error:invalid-data]]' }
		);
		await assert.rejects(
			socketAdmin.user.setReputation({ uid: adminUid }, {}),
			{ message: '[[error:invalid-data]]' }
		);
		await assert.rejects(
			socketAdmin.user.setReputation({ uid: adminUid }, { uids: [], value: null }),
			{ message: '[[error:invalid-data]]' }
		);
	});

	it('should set user reputation', async () => {
		await socketAdmin.user.setReputation({ uid: adminUid }, { uids: [adminUid], value: 10 });
		assert.strictEqual(10, await db.sortedSetScore('users:reputation', adminUid));
	});

	it('should reset lockouts', (done) => {
		socketAdmin.user.resetLockouts({ uid: adminUid }, [regularUid], (err) => {
			assert.ifError(err);
			done();
		});
	});

	describe('validation emails', () => {
		const plugins = require('../src/plugins');

		async function dummyEmailerHook(data) {
			// pretend to handle sending emails
		}
		before(() => {
			// Attach an emailer hook so related requests do not error
			plugins.hooks.register('emailer-test', {
				hook: 'static:email.send',
				method: dummyEmailerHook,
			});
		});
		after(() => {
			plugins.hooks.unregister('emailer-test', 'static:email.send');
		});

		it('should validate emails', (done) => {
			socketAdmin.user.validateEmail({ uid: adminUid }, [regularUid], (err) => {
				assert.ifError(err);
				user.getUserField(regularUid, 'email:confirmed', (err, emailConfirmed) => {
					assert.ifError(err);
					assert.equal(parseInt(emailConfirmed, 10), 1);
					done();
				});
			});
		});

		it('should error with invalid uids', (done) => {
			socketAdmin.user.sendValidationEmail({ uid: adminUid }, null, (err) => {
				assert.equal(err.message, '[[error:invalid-data]]');
				done();
			});
		});

		it('should send validation email', (done) => {
			socketAdmin.user.sendValidationEmail({ uid: adminUid }, [regularUid], (err) => {
				assert.ifError(err);
				done();
			});
		});
	});

	it('should push unread notifications/chats on reconnect', async () => {
		const socketMeta = require('../src/socket.io/meta');
		const res = await socketMeta.reconnected({ uid: 1 }, {});
		assert.strictEqual(res['cache-buster'], meta.config['cache-buster']);
		// Hostname must not be disclosed to clients; an opaque instance token is sent instead
		assert.strictEqual(res.hostname, meta.instanceToken());
		assert.notStrictEqual(res.hostname, require('os').hostname());
	});

	it('should return a deterministic, non-reversible instance token', () => {
		const token = meta.instanceToken();
		assert.strictEqual(token.length, 64); // hex-encoded SHA-256 digest
		assert.strictEqual(token, meta.instanceToken());
		assert.notStrictEqual(token, require('os').hostname());
	});


	it('should error if the room is missing', (done) => {
		io.emit('meta.rooms.enter', null, (err) => {
			assert.equal(err.message, '[[error:invalid-data]]');
			done();
		});
	});

	it('should ignore forwarded IP when trust_proxy is false', async () => {
		const blacklist = require('../src/meta/blacklist');
		const oldTrustProxy = nconf.get('trust_proxy');
		const oldRules = await blacklist.get();
		let tempSocket;

		try {
			nconf.set('trust_proxy', false);
			await blacklist.save('203.0.113.1');

			const { response, csrf_token } = await helpers.loginUser('admin', 'adminpwd');
			tempSocket = await helpers.connectSocketIO(response, csrf_token, {
				'x-forwarded-for': '203.0.113.1',
			});

			const err = await new Promise((resolve) => {
				tempSocket.emit('meta.rooms.enter', null, resolve);
			});

			assert.strictEqual(err.message, '[[error:invalid-data]]');
		} finally {
			tempSocket?.close();
			nconf.set('trust_proxy', oldTrustProxy);
			await blacklist.save(oldRules || '');
		}
	});

	it('should trust forwarded IP when trust_proxy is true', async () => {
		const blacklist = require('../src/meta/blacklist');
		const oldTrustProxy = nconf.get('trust_proxy');
		const oldRules = await blacklist.get();
		let tempSocket;

		try {
			nconf.set('trust_proxy', true);
			await blacklist.save('203.0.113.1');

			const { response, csrf_token } = await helpers.loginUser('admin', 'adminpwd');
			tempSocket = await helpers.connectSocketIO(response, csrf_token, {
				'x-forwarded-for': '203.0.113.1',
			});

			const err = await new Promise((resolve) => {
				tempSocket.emit('meta.rooms.enter', null, resolve);
			});

			assert.strictEqual(err.message, '[[error:blacklisted-ip]]');
		} finally {
			tempSocket?.close();
			nconf.set('trust_proxy', oldTrustProxy);
			await blacklist.save(oldRules || '');
		}
	});

	it('should return if uid is 0', (done) => {
		const socketMeta = require('../src/socket.io/meta');
		socketMeta.rooms.enter({ uid: 0 }, null, (err) => {
			assert.ifError(err);
			done();
		});
	});

	it('should join a room', (done) => {
		io.emit('meta.rooms.enter', { enter: 'recent_topics' }, (err) => {
			assert.ifError(err);
			done();
		});
	});

	it('should leave current room', (done) => {
		io.emit('meta.rooms.leaveCurrent', {}, (err) => {
			assert.ifError(err);
			done();
		});
	});

	it('should get server time', (done) => {
		io.emit('admin.getServerTime', null, (err, time) => {
			assert.ifError(err);
			assert(time);
			done();
		});
	});

	it('should error to get daily analytics with invalid data', (done) => {
		io.emit('admin.analytics.get', null, (err) => {
			assert.equal(err.message, '[[error:invalid-data]]');
			done();
		});
	});

	it('should get daily analytics', (done) => {
		io.emit('admin.analytics.get', { graph: 'traffic', units: 'days' }, (err, data) => {
			assert.ifError(err);
			assert(data);
			assert(data.summary);
			done();
		});
	});

	it('should get hourly analytics', (done) => {
		io.emit('admin.analytics.get', { graph: 'traffic', units: 'hours' }, (err, data) => {
			assert.ifError(err);
			assert(data);
			assert(data.summary);
			done();
		});
	});

	it('should allow a custom date range for traffic graph analytics', (done) => {
		io.emit('admin.analytics.get', { graph: 'traffic', units: 'days', amount: '7' }, (err, data) => {
			assert.ifError(err);
			assert(data);
			assert(data.pageviews);
			assert(data.uniqueVisitors);
			assert.strictEqual(7, data.pageviews.length);
			assert.strictEqual(7, data.uniqueVisitors.length);
			done();
		});
	});

	it('should return error', (done) => {
		socketAdmin.before({ uid: 10 }, 'someMethod', {}, (err) => {
			assert.equal(err.message, '[[error:no-privileges]]');
			done();
		});
	});

	it('should get room stats', (done) => {
		io.emit('meta.rooms.enter', { enter: 'topic_1' }, (err) => {
			assert.ifError(err);
			socketAdmin.rooms.getAll({ uid: 10 }, {}, (err) => {
				assert.ifError(err);
				setTimeout(() => {
					socketAdmin.rooms.getAll({ uid: 10 }, {}, (err, data) => {
						assert.ifError(err);
						assert(data.hasOwnProperty('onlineGuestCount'));
						assert(data.hasOwnProperty('onlineRegisteredCount'));
						assert(data.hasOwnProperty('socketCount'));
						assert(data.hasOwnProperty('topTenTopics'));
						assert(data.hasOwnProperty('users'));
						done();
					});
				}, 1000);
			});
		});
	});

	it('should get room stats', (done) => {
		io.emit('meta.rooms.enter', { enter: 'category_1' }, (err) => {
			assert.ifError(err);
			socketAdmin.rooms.getAll({ uid: 10 }, {}, (err) => {
				assert.ifError(err);
				setTimeout(() => {
					socketAdmin.rooms.getAll({ uid: 10 }, {}, (err, data) => {
						assert.ifError(err);
						assert.equal(data.users.category, 1, JSON.stringify(data, null, 4));
						done();
					});
				}, 1000);
			});
		});
	});

	it('should get admin search dictionary', (done) => {
		socketAdmin.getSearchDict({ uid: adminUid }, {}, (err, data) => {
			assert.ifError(err);
			assert(Array.isArray(data));
			assert(data[0].namespace);
			assert(data[0].translations);
			assert(data[0].title);
			done();
		});
	});

	it('should fire event', (done) => {
		io.on('testEvent', (data) => {
			assert.equal(data.foo, 1);
			done();
		});
		socketAdmin.fireEvent({ uid: adminUid }, { name: 'testEvent', payload: { foo: 1 } }, (err) => {
			assert.ifError(err);
		});
	});

	it('should error with invalid data', (done) => {
		socketAdmin.themes.set({ uid: adminUid }, null, (err) => {
			assert.equal(err.message, '[[error:invalid-data]]');
			done();
		});
	});

	it('should set theme to bootswatch', (done) => {
		socketAdmin.themes.set({ uid: adminUid }, {
			type: 'bootswatch',
			src: '//maxcdn.bootstrapcdn.com/bootswatch/latest/darkly/bootstrap.min.css',
			id: 'darkly',
		}, (err) => {
			assert.ifError(err);
			meta.configs.getFields(['theme:src', 'bootswatchSkin'], (err, fields) => {
				assert.ifError(err);
				assert.equal(fields['theme:src'], '//maxcdn.bootstrapcdn.com/bootswatch/latest/darkly/bootstrap.min.css');
				assert.equal(fields.bootswatchSkin, 'darkly');
				done();
			});
		});
	});

	it('should set theme to local persona', async () => {
		const currentThemeId = await meta.configs.get('theme:id');
		assert.strictEqual(currentThemeId, 'nodebb-theme-harmony');
		await socketAdmin.themes.set({ uid: adminUid }, { type: 'local', id: 'nodebb-theme-persona' });
		const newId = await meta.configs.get('theme:id');
		assert.equal(newId, 'nodebb-theme-persona');
		await socketAdmin.themes.set({ uid: adminUid }, { type: 'local', id: currentThemeId });
	});

	it('should toggle plugin active', (done) => {
		apiAdmin.plugins.setActive({ uid: adminUid }, { id: 'nodebb-plugin-location-to-map', active: true }).then(() => {
			done();
		}).catch(err => assert.fail(err.message));
	});

	describe('chat enter/leave', () => {
		const socketModules = require('../src/socket.io/modules');

		it('should error for uid < 0', async () => {
			const socket = { uid: 0 };
			const error = { message: '[[error:not-allowed]]' };
			await assert.rejects(socketModules.chats.enter(socket, [1]), error);
			await assert.rejects(socketModules.chats.leave(socket, [1]), error);
			await assert.rejects(socketModules.chats.enterPublic(socket, [1]), error);
			await assert.rejects(socketModules.chats.leavePublic(socket, [1]), error);
		});

		it('should do nothing if roomIds is empty', async () => {
			const socket = { uid: adminUid };
			await socketModules.chats.enter(socket, []);
			await socketModules.chats.leave(socket, []);
			await socketModules.chats.enterPublic(socket, []);
			await socketModules.chats.leavePublic(socket, []);
		});

		it('should call socket.join/leave', async () => {
			let roomName = '';
			const socket = {
				uid: adminUid,
				join: (rn) => { roomName = rn; },
				leave: (rn) => { roomName = rn; },
			};
			await socketModules.chats.enter(socket, [1]);
			assert.equal(roomName, 'chat_room_1');

			await socketModules.chats.enterPublic(socket, [2]);
			assert.equal(roomName, 'chat_room_public_2');

			await socketModules.chats.leave(socket, 3); // non-array roomId works as well
			assert.equal(roomName, 'chat_room_3');

			await socketModules.chats.leavePublic(socket, 4);
			assert.equal(roomName, 'chat_room_public_4');
		});
	});

	describe('install/upgrade plugin', () => {
		it('should install a plugin', function (done) {
			this.timeout(0);
			const oldValue = process.env.NODE_ENV;
			process.env.NODE_ENV = 'development';
			apiAdmin.plugins.install({
				uid: adminUid,
			}, {
				id: 'nodebb-plugin-location-to-map',
				version: 'latest',
			}).then(() => {
				process.env.NODE_ENV = oldValue;
				done();
			}).catch(err => assert.fail(err.message));
		});

		it('should upgrade plugin', function (done) {
			this.timeout(0);
			const oldValue = process.env.NODE_ENV;
			process.env.NODE_ENV = 'development';
			apiAdmin.plugins.upgrade({
				uid: adminUid,
			}, {
				id: 'nodebb-plugin-markdown',
				version: 'latest',
			}).then((err) => {
				process.env.NODE_ENV = oldValue;
				done();
			}).catch(err => assert.fail(err.message));
		});

		it('should fail to upgrade plugin if it is not installed', function (done) {
			this.timeout(0);
			const oldValue = process.env.NODE_ENV;
			process.env.NODE_ENV = 'development';
			apiAdmin.plugins.uninstall({
				uid: adminUid,
			}, {
				id: 'nodebb-plugin-location-to-map',
			}).then(() => {
				apiAdmin.plugins.upgrade({
					uid: adminUid,
				}, {
					id: 'nodebb-plugin-location-to-map',
					version: 'latest',
				}).then(() => {
					assert.fail('Upgrade should have failed if plugin is not installed');
				}).catch((err) => {
					assert.strictEqual(err.message, '[[error:plugin-not-installed]]');
					process.env.NODE_ENV = oldValue;
					done();
				});
			}).catch(err => assert.fail(err.message));
		});
	});

	it('should get list of active plugins', (done) => {
		socketAdmin.plugins.getActive({ uid: adminUid }, {}, (err, data) => {
			assert.ifError(err);
			assert(Array.isArray(data));
			done();
		});
	});

	it('should order active plugins', (done) => {
		const data = [
			{ name: 'nodebb-theme-harmony', order: 0 },
			{ name: 'nodebb-plugin-dbsearch', order: 1 },
			{ name: 'nodebb-plugin-markdown', order: 2 },
			{ ignoreme: 'wrong data' },
		];
		socketAdmin.plugins.orderActivePlugins({ uid: adminUid }, data, (err) => {
			assert.ifError(err);
			db.sortedSetRank('plugins:active', 'nodebb-plugin-dbsearch', (err, rank) => {
				assert.ifError(err);
				assert.equal(rank, 1);
				done();
			});
		});
	});

	it('should error with invalid data', (done) => {
		socketAdmin.widgets.set({ uid: adminUid }, null, (err) => {
			assert.equal(err.message, '[[error:invalid-data]]');
			done();
		});
	});

	it('should error with invalid data', (done) => {
		const data = [
			{
				template: 'global',
				location: 'sidebar',
				widgets: [{ widget: 'html', data: { html: 'test', title: 'test', container: '' } }],
			},
		];
		socketAdmin.widgets.set({ uid: adminUid }, data, (err) => {
			assert.ifError(err);
			db.getObjectField('widgets:global', 'sidebar', (err, widgetData) => {
				assert.ifError(err);

				assert.equal(JSON.parse(widgetData)[0].data.html, 'test');
				done();
			});
		});
	});

	it('should clear sitemap cache', async () => {
		await socketAdmin.settings.clearSitemapCache({ uid: adminUid }, {});
	});

	it('should send test email', async () => {
		const tpls = ['digest', 'banned', 'verify', 'welcome', 'notification', 'invitation'];
		try {
			for (const tpl of tpls) {
				// eslint-disable-next-line no-await-in-loop
				await socketAdmin.email.test({ uid: adminUid }, { template: tpl });
			}
		} catch (err) {
			if (err.message !== '[[error:sendmail-not-found]]') {
				assert.ifError(err);
			}
		}
	});

	it('should not error when resending digests', async () => {
		await socketAdmin.digest.resend({ uid: adminUid }, { action: 'resend-day', uid: adminUid });
		await socketAdmin.digest.resend({ uid: adminUid }, { action: 'resend-day' });
	});

	it('should error with invalid interval', async () => {
		const oldValue = meta.config.dailyDigestFreq;
		meta.config.dailyDigestFreq = 'off';
		try {
			await socketAdmin.digest.resend({ uid: adminUid }, { action: 'resend-' });
		} catch (err) {
			assert.strictEqual(err.message, '[[error:digest-not-enabled]]');
		}
		meta.config.dailyDigestFreq = oldValue;
	});

	it('should get logs', (done) => {
		const fs = require('fs');
		const path = require('path');
		meta.logs.path = path.join(nconf.get('base_dir'), 'test/files', 'output.log');
		fs.appendFile(meta.logs.path, 'some logs', (err) => {
			assert.ifError(err);

			socketAdmin.logs.get({ uid: adminUid }, {}, (err, data) => {
				assert.ifError(err);
				assert(data);
				done();
			});
		});
	});

	it('should clear logs', (done) => {
		socketAdmin.logs.clear({ uid: adminUid }, {}, (err) => {
			assert.ifError(err);
			socketAdmin.logs.get({ uid: adminUid }, {}, (err, data) => {
				assert.ifError(err);
				assert.equal(data.length, 0);
				done();
			});
		});
	});

	it('should clear errors', (done) => {
		socketAdmin.errors.clear({ uid: adminUid }, {}, (err) => {
			assert.ifError(err);
			db.exists('error:404', (err, exists) => {
				assert.ifError(err);
				assert(!exists);
				done();
			});
		});
	});

	it('should delete a single event', (done) => {
		db.getSortedSetRevRange('events:time', 0, 0, (err, eids) => {
			assert.ifError(err);
			events.deleteEvents(eids, (err) => {
				assert.ifError(err);
				db.isSortedSetMembers('events:time', eids, (err, isMembers) => {
					assert.ifError(err);
					assert(!isMembers.includes(true));
					done();
				});
			});
		});
	});

	it('should delete all events', (done) => {
		events.deleteAll((err) => {
			assert.ifError(err);
			db.sortedSetCard('events:time', (err, count) => {
				assert.ifError(err);
				assert.equal(count, 0);
				done();
			});
		});
	});

	describe('logger', () => {
		const logger = require('../src/logger');
		const index = require('../src/socket.io');
		const fs = require('fs');
		const path = require('path');

		it('should enable logging', (done) => {
			meta.config.loggerStatus = 1;
			meta.config.loggerIOStatus = 1;
			const loggerPath = path.join(__dirname, '..', 'logs', 'logger.log');
			logger.monitorConfig({ io: index.server }, { key: 'loggerPath', value: loggerPath });
			setTimeout(() => {
				io.emit('meta.rooms.enter', { enter: 'recent_topics' }, (err) => {
					assert.ifError(err);
					fs.readFile(loggerPath, 'utf-8', (err, content) => {
						assert.ifError(err);
						assert(content);
						done();
					});
				});
			}, 500);
		});

		after((done) => {
			meta.config.loggerStatus = 0;
			meta.config.loggerIOStatus = 0;
			done();
		});
	});

	describe('password reset', () => {
		const socketUser = require('../src/socket.io/user');

		it('should error if uids is not array', (done) => {
			socketAdmin.user.sendPasswordResetEmail({ uid: adminUid }, null, (err) => {
				assert.strictEqual(err.message, '[[error:invalid-data]]');
				done();
			});
		});

		it('should error if uid doesnt have email', (done) => {
			socketAdmin.user.sendPasswordResetEmail({ uid: adminUid }, [adminUid], (err) => {
				assert.strictEqual(err.message, '[[error:user-doesnt-have-email, admin]]');
				done();
			});
		});

		it('should send password reset email', async () => {
			await user.setUserField(adminUid, 'email', 'admin_test@nodebb.org');
			await user.email.confirmByUid(adminUid);
			await socketAdmin.user.sendPasswordResetEmail({ uid: adminUid }, [adminUid]);
		});

		it('should error if uids is not array', (done) => {
			socketAdmin.user.forcePasswordReset({ uid: adminUid }, null, (err) => {
				assert.strictEqual(err.message, '[[error:invalid-data]]');
				done();
			});
		});

		it('should for password reset', async () => {
			const then = Date.now();
			const uid = await user.create({ username: 'forceme', password: '123345' });
			await socketAdmin.user.forcePasswordReset({ uid: adminUid }, [uid]);
			const pwExpiry = await user.getUserField(uid, 'passwordExpiry');
			// wait until the clock has advanced past the (immediate) expiry
			await helpers.waitFor(() => pwExpiry < Date.now());
			assert(pwExpiry > then && pwExpiry < Date.now());
		});

		it('should not error on valid email', async () => {
			await socketUser.reset.send({ uid: 0 }, 'regular@test.com');
			const [count, eventsData] = await Promise.all([
				db.sortedSetCount('reset:issueDate', 0, Date.now()),
				events.getEvents({ filter: '', start: 0, stop: 0 }),
			]);
			assert.strictEqual(count, 2);

			// Event validity
			assert.strictEqual(eventsData.length, 1);
			const event = eventsData[0];
			assert.strictEqual(event.type, 'password-reset');
			assert.strictEqual(event.text, '[[success:success]]');
			assert.strictEqual(event.email, 'regular@test.com');
			assert.strictEqual(Object.hasOwn(event, 'username'), false);
		});

		it('should accept an exact username and classify it correctly in the event log', async () => {
			const username = `reset-${utils.generateUUID().slice(0, 8)}`;
			const uid = await user.create({
				username,
				email: `${username}@nodebb.org`,
			}, { emailVerification: 'verify' });
			await socketUser.reset.send({ uid: 0 }, username);
			const [eventsData, codes] = await Promise.all([
				events.getEvents({ filter: '', start: 0, stop: 0 }),
				db.getObject('reset:uid'),
			]);
			const event = eventsData[0];
			assert.strictEqual(event.type, 'password-reset');
			assert.strictEqual(event.text, '[[success:success]]');
			assert.strictEqual(event.username, username);
			assert.strictEqual(Object.hasOwn(event, 'email'), false);
			assert(Object.values(codes).some(codeUid => parseInt(codeUid, 10) === uid));
			await user.reset.cleanByUid(uid);
		});

		it('should not generate code if rate limited', async () => {
			await socketUser.reset.send({ uid: 0 }, 'regular@test.com');
			const [count, eventsData] = await Promise.all([
				db.sortedSetCount('reset:issueDate', 0, Date.now()),
				events.getEvents({ filter: '', start: 0, stop: 0 }),
			]);
			assert.strictEqual(count, 2);

			// Event validity
			assert.strictEqual(eventsData.length, 1);
			const event = eventsData[0];
			assert.strictEqual(event.type, 'password-reset');
			assert.strictEqual(event.text, '[[error:reset-rate-limited]]');
		});

		it('should not error on invalid email (but not generate reset code)', async () => {
			await socketUser.reset.send({ uid: 0 }, 'irregular@test.com');
			const count = await db.sortedSetCount('reset:issueDate', 0, Date.now());
			assert.strictEqual(count, 2);
		});

		it('should error on no email', (done) => {
			socketUser.reset.send({ uid: 0 }, '', (err) => {
				assert(err instanceof Error);
				assert.strictEqual(err.message, '[[error:invalid-data]]');
				done();
			});
		});
	});

	it('should clear caches', async () => {
		await socketAdmin.cache.clear({ uid: adminUid }, { name: 'post' });
		await socketAdmin.cache.clear({ uid: adminUid }, { name: 'object' });
		await socketAdmin.cache.clear({ uid: adminUid }, { name: 'group' });
		await socketAdmin.cache.clear({ uid: adminUid }, { name: 'local' });
	});

	it('should toggle caches', async () => {
		const caches = {
			post: require('../src/posts/cache').getOrCreate(),
			object: require('../src/database').objectCache,
			group: require('../src/groups').cache,
			local: require('../src/cache'),
		};

		await socketAdmin.cache.toggle({ uid: adminUid }, { name: 'post', enabled: !caches.post.enabled });
		if (caches.object) {
			await socketAdmin.cache.toggle({ uid: adminUid }, { name: 'object', enabled: !caches.object.enabled });
		}
		await socketAdmin.cache.toggle({ uid: adminUid }, { name: 'group', enabled: !caches.group.enabled });
		await socketAdmin.cache.toggle({ uid: adminUid }, { name: 'local', enabled: !caches.local.enabled });

		// call again to return back to original state
		await socketAdmin.cache.toggle({ uid: adminUid }, { name: 'post', enabled: !caches.post.enabled });
		if (caches.object) {
			await socketAdmin.cache.toggle({ uid: adminUid }, { name: 'object', enabled: !caches.object.enabled });
		}
		await socketAdmin.cache.toggle({ uid: adminUid }, { name: 'group', enabled: !caches.group.enabled });
		await socketAdmin.cache.toggle({ uid: adminUid }, { name: 'local', enabled: !caches.local.enabled });
	});

	describe('session revocation disconnects sockets', () => {
		async function loginWithJar(jar, username, password) {
			const csrf_token = await helpers.getCsrfToken(jar);
			return await request.post(`${nconf.get('url')}/login`, {
				body: { username, password },
				jar,
				headers: { 'x-csrf-token': csrf_token },
			});
		}

		async function connectAndEnterRoom(jar, roomId) {
			const { response } = await loginWithJar(jar, 'revoke-victim', 'victimpwd123');
			const socket = await helpers.connectSocketIO(response, await helpers.getCsrfToken(jar));
			await new Promise((resolve) => socket.emit('modules.chats.enter', [roomId], resolve));
			return socket;
		}

		it('should disconnect an idle socket whose session was regenerated by a re-login on logout', async () => {
			const victimUid = await user.create({ username: 'revoke-victim', password: 'victimpwd123' });
			const otherUid = await user.create({ username: 'revoke-other', password: 'otherpwd1234' });
			const roomId = await messaging.newRoom(victimUid, { uids: [String(otherUid)], type: 'private' });

			const jar = request.jar();
			const socket = await connectAndEnterRoom(jar, roomId);
			await helpers.waitFor(() => Sockets.getCountInRoom(`uid_${victimUid}`) === 1);
			await helpers.waitFor(() => Sockets.getCountInRoom(`chat_room_${roomId}`) === 1);

			// A second, independent session for the same user must survive.
			const otherJar = request.jar();
			const otherSocket = await helpers.connectSocketIO(
				(await loginWithJar(otherJar, 'revoke-victim', 'victimpwd123')).response,
				await helpers.getCsrfToken(otherJar)
			);
			await helpers.waitFor(() => Sockets.getCountInRoom(`uid_${victimUid}`) === 2);

			// Re-login in the first browser: passport regenerates the session id,
			// destroying the one recorded by the connected socket.
			await loginWithJar(jar, 'revoke-victim', 'victimpwd123');
			assert.strictEqual(socket.connected, true);

			// Logout without any inbound emit from the stale socket.
			await helpers.logoutUser(jar);
			await helpers.waitFor(() => !socket.connected);
			await helpers.waitFor(() => Sockets.getCountInRoom(`chat_room_${roomId}`) === 0);
			assert.strictEqual(Sockets.getCountInRoom(`uid_${victimUid}`), 1);
			assert.strictEqual(otherSocket.connected, true);
			otherSocket.close();
		});

		it('should disconnect a socket on the first emit after its session was regenerated', async () => {
			const victimUid = await user.create({ username: 'revoke-stale', password: 'stalepwd1234' });
			const otherUid = await user.create({ username: 'revoke-stale-other', password: 'otherpwd5678' });
			const roomId = await messaging.newRoom(victimUid, { uids: [String(otherUid)], type: 'private' });

			const jar = request.jar();
			const csrf_token = await helpers.getCsrfToken(jar);
			const { response } = await request.post(`${nconf.get('url')}/login`, {
				body: { username: 'revoke-stale', password: 'stalepwd1234' },
				jar,
				headers: { 'x-csrf-token': csrf_token },
			});
			const socket = await helpers.connectSocketIO(response, await helpers.getCsrfToken(jar));
			await new Promise((resolve) => socket.emit('modules.chats.enter', [roomId], resolve));
			await helpers.waitFor(() => Sockets.getCountInRoom(`chat_room_${roomId}`) === 1);

			// Re-login regenerates the session; the socket keeps the destroyed id.
			await loginWithJar(jar, 'revoke-stale', 'stalepwd1234');
			const err = await new Promise((resolve) => socket.emit('meta.rooms.enter', { enter: 'recent_topics' }, resolve));
			assert.strictEqual(err.message, '[[error:revalidate-failure]]');
			await helpers.waitFor(() => !socket.connected);
			await helpers.waitFor(() => Sockets.getCountInRoom(`uid_${victimUid}`) === 0);
			await helpers.waitFor(() => Sockets.getCountInRoom(`chat_room_${roomId}`) === 0);
		});
	});
});
