'use strict';

const assert = require('assert');
const nconf = require('nconf');

const db = require('./mocks/databasemock');

const user = require('../src/user');
const groups = require('../src/groups');
const privileges = require('../src/privileges');
const utils = require('../src/utils');
const request = require('../src/request');
const helpers = require('./helpers');
const plugins = require('../src/plugins');

describe('Middlewares', () => {
	describe('expose', () => {
		let adminUid;

		before(async () => {
			adminUid = await user.create({ username: 'admin', password: '123456' });
			await groups.join('administrators', adminUid);
		});

		it('should expose res.locals.isAdmin = false', (done) => {
			const middleware = require('../src/middleware');
			const resMock = { locals: {} };
			middleware.exposeAdmin({}, resMock, () => {
				assert.strictEqual(resMock.locals.isAdmin, false);
				done();
			});
		});

		it('should expose res.locals.isAdmin = true', (done) => {
			const middleware = require('../src/middleware');
			const reqMock = { user: { uid: adminUid } };
			const resMock = { locals: {} };
			middleware.exposeAdmin(reqMock, resMock, () => {
				assert.strictEqual(resMock.locals.isAdmin, true);
				done();
			});
		});

		it('should expose privileges in res.locals.privileges and isSelf=true', (done) => {
			const middleware = require('../src/middleware');
			const reqMock = { uid: adminUid, params: { uid: adminUid } };
			const resMock = { locals: {} };
			middleware.exposePrivileges(reqMock, resMock, () => {
				assert(resMock.locals.privileges);
				assert.strictEqual(resMock.locals.privileges.isAdmin, true);
				assert.strictEqual(resMock.locals.privileges.isGmod, false);
				assert.strictEqual(resMock.locals.privileges.isPrivileged, true);
				assert.strictEqual(resMock.locals.privileges.isSelf, true);
				done();
			});
		});

		it('should expose privileges in res.locals.privileges and isSelf=false', (done) => {
			const middleware = require('../src/middleware');
			const reqMock = { uid: 0, params: { uid: adminUid } };
			const resMock = { locals: {} };
			middleware.exposePrivileges(reqMock, resMock, () => {
				assert(resMock.locals.privileges);
				assert.strictEqual(resMock.locals.privileges.isAdmin, false);
				assert.strictEqual(resMock.locals.privileges.isGmod, false);
				assert.strictEqual(resMock.locals.privileges.isPrivileged, false);
				assert.strictEqual(resMock.locals.privileges.isSelf, false);
				done();
			});
		});

		it('should expose privilege set', (done) => {
			const middleware = require('../src/middleware');
			const reqMock = { uid: adminUid };
			const resMock = { locals: {} };
			middleware.exposePrivilegeSet(reqMock, resMock, () => {
				assert(resMock.locals.privileges);
				assert.deepStrictEqual(resMock.locals.privileges, {
					chat: true,
					'chat:privileged': true,
					'upload:post:image': true,
					'upload:post:file': true,
					signature: true,
					invite: true,
					'group:create': true,
					'search:content': true,
					'search:users': true,
					'search:tags': true,
					'view:users': true,
					'view:tags': true,
					'view:groups': true,
					'local:login': true,
					ban: true,
					mute: true,
					'view:users:info': true,
					'admin:dashboard': true,
					'admin:categories': true,
					'admin:privileges': true,
					'admin:admins-mods': true,
					'admin:users': true,
					'admin:groups': true,
					'admin:tags': true,
					'admin:settings': true,
					superadmin: true,
				});
				done();
			});
		});
	});

	describe('route helpers', () => {
		it('should pass the errors of async middlewares on to next()', async () => {
			const routeHelpers = require('../src/routes/helpers');
			const router = require('express').Router();
			const failing = async () => {
				throw new Error('failed');
			};
			routeHelpers.setupApiRoute(router, 'get', '/failing', [[failing]], (req, res) => res.end());

			const { stack } = router.stack[0].route;
			const { handle } = stack[stack.length - 2]; // the last one is the controller
			const err = await new Promise((resolve, reject) => {
				Promise.resolve(handle({}, {}, resolve)).catch(reject);
			});
			assert.strictEqual(err.message, 'failed');
		});

		it('should answer if a shorthand redirect fails', async () => {
			const routes = [
				[privileges.topics, 'canRead', '/api/v3/posts/byIndex/0?tid=1'],
				[user, 'getUidByUserslug', '/api/v3/users/bySlug/foo'],
			];
			for (const [module, method, path] of routes) {
				const original = module[method];
				module[method] = async () => {
					throw new Error('failed');
				};
				try {
					// eslint-disable-next-line no-await-in-loop
					const { response } = await request.get(`${nconf.get('url')}${path}`);
					// Shorthand redirectors now go through setupApiRoute: an error
					// thrown in the controller is formatted as an API 400, while
					// one thrown in exposeUid middleware propagates as a 500.
					assert.strictEqual(response.statusCode, path.includes('posts') ? 400 : 500);
				} finally {
					module[method] = original;
				}
			}
		});

		it('should fire response:router.page for shorthand redirectors', async () => {
			// Session-gating plugins (e.g. two-factor enforcement) block via
			// this hook; bare router.all shorthand routes never fired it.
			const gate = async ({ req, res }) => {
				if (req.path.includes('byIndex') || req.path.includes('bySlug')) {
					res.sendStatus(403);
				}
			};
			plugins.hooks.register('shorthand-gate-test', {
				hook: 'response:router.page',
				method: gate,
			});
			try {
				// Note: the route pattern '/+byIndex' matches a literal slash
				// (the '+' quantifies the slash), so the matching form is 'byIndex'.
				const { response: postsResponse } = await request.get(`${nconf.get('url')}/api/v3/posts/byIndex/0?tid=1`);
				assert.strictEqual(postsResponse.statusCode, 403);
				const { response: usersResponse } = await request.get(`${nconf.get('url')}/api/v3/users/bySlug/foo`);
				assert.strictEqual(usersResponse.statusCode, 403);
			} finally {
				plugins.hooks.unregister('shorthand-gate-test', 'response:router.page', gate);
			}
		});

		it('should not let guests enumerate userslugs when view:users is disabled', async () => {
			const userslug = `slugprobe${utils.generateUUID().slice(0, 8)}`;
			await user.create({ username: userslug, password: '123456' });
			await privileges.global.rescind(['groups:view:users'], 'guests');
			try {
				const { response } = await request.get(`${nconf.get('url')}/api/v3/users/bySlug/${userslug}`);
				assert.strictEqual(response.statusCode, 401);
			} finally {
				await privileges.global.give(['groups:view:users'], 'guests');
			}
		});
	});

	describe('cache-control header', () => {
		let uid;
		let jar;

		before(async () => {
			uid = await user.create({ username: 'testuser', password: '123456' });
			({ jar } = await helpers.loginUser('testuser', '123456'));
		});

		it('should be absent on non-existent routes, for guests', async () => {
			const { response } = await request.get(`${nconf.get('url')}/${utils.generateUUID()}`);

			assert.strictEqual(response.statusCode, 404);
			assert(!Object.keys(response.headers).includes('cache-control'));
		});

		it('should be set to "private, no-cache" on non-existent routes, for logged in users', async () => {
			const { response } = await request.get(`${nconf.get('url')}/${utils.generateUUID()}`, {
				jar,
				headers: {
					accept: 'text/html',
				},
			});

			assert.strictEqual(response.statusCode, 404);
			assert.strictEqual(response.headers['cache-control'], 'private, no-cache');
		});

		it('should be set to "private, no-cache" on regular routes, for guests', async () => {
			const { response } = await request.get(nconf.get('url'));

			assert.strictEqual(response.statusCode, 200);
			assert.strictEqual(response.headers['cache-control'], 'private, no-cache');
		});

		it('should be set to "private, no-cache" on api routes, for guests', async () => {
			const { response } = await request.get(`${nconf.get('url')}/api`);

			assert.strictEqual(response.statusCode, 200);
			assert.strictEqual(response.headers['cache-control'], 'private, no-cache');
		});

		it('should be set to "private, no-cache" on the config route, for guests', async () => {
			const { response } = await request.get(`${nconf.get('url')}/api/config`);

			assert.strictEqual(response.statusCode, 200);
			assert.strictEqual(response.headers['cache-control'], 'private, no-cache');
		});

		it('should be set to "private, no-cache" on regular routes, for logged-in users', async () => {
			const { response } = await request.get(nconf.get('url'), { jar });

			assert.strictEqual(response.statusCode, 200);
			assert.strictEqual(response.headers['cache-control'], 'private, no-cache');
		});

		it('should be set to "private, no-cache" on api routes, for logged-in users', async () => {
			const { response } = await request.get(`${nconf.get('url')}/api`, { jar });

			assert.strictEqual(response.statusCode, 200);
			assert.strictEqual(response.headers['cache-control'], 'private, no-cache');
		});

		it('should be set to "private" on apiv3 routes, for logged-in users', async () => {
			const { response } = await request.get(`${nconf.get('url')}/api/v3/users/${uid}`, { jar });

			assert.strictEqual(response.statusCode, 200);
			assert(Object.keys(response.headers).includes('cache-control'));
			assert.strictEqual(response.headers['cache-control'], 'private');
		});
	});
});

