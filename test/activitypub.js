'use strict';

const assert = require('assert');
const nconf = require('nconf');
const path = require('path');

const db = require('./mocks/databasemock');
const slugify = require('../src/slugify');
const utils = require('../src/utils');
const request = require('../src/request');

const file = require('../src/file');
const install = require('../src/install');
const meta = require('../src/meta');
const user = require('../src/user');
const categories = require('../src/categories');
const topics = require('../src/topics');
const posts = require('../src/posts');
const activitypub = require('../src/activitypub');

describe('ActivityPub integration', () => {
	before(async () => {
		meta.config.activitypubEnabled = 1;
		meta.config.activitypubAllowLoopback = 1;
		await install.giveWorldPrivileges();
	});

	after(() => {
		delete meta.config.activitypubEnabled;
	});

	describe('Outgoing AP logging for test runner', () => {
		it('should log an entry in ActivityPub._sent when .send is called', async () => {
			const uuid = utils.generateUUID();
			const uid = await user.create({ username: uuid });
			await activitypub.send('uid', 0, [`https://localhost/uid/${uid}`], { id: `${nconf.get('url')}/activity/${uuid}`, foo: 'bar' });

			assert(activitypub._sent.has(`${nconf.get('url')}/activity/${uuid}`));
		});
	});

	describe('Master toggle', () => {
		before(async () => {
			delete meta.config.activitypubEnabled;
		});

		it('calls to activitypub.get should throw', async () => {
			await assert.rejects(
				activitypub.get('uid', 0, 'https://example.org'),
				{ message: '[[error:activitypub.not-enabled]]' },
			);
		});

		it('calls to activitypub.send should silently log', async () => {
			await activitypub.send('uid', 0, ['https://example.org'], { foo: 'bar' });
			assert.strictEqual(activitypub.helpers.log(), '[activitypub/send] Federation not enabled; not sending.');
		});

		it('request for an activitypub route should return 404 Not Found', async () => {
			const uid = user.create({ username: utils.generateUUID() });
			const { response } = await request.get(`${nconf.get('url')}/uid/${uid}`, {
				headers: {
					Accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
				},
			});

			assert.strictEqual(response.statusCode, 404);
		});

		it('requests to the /ap endpoint should return 404 Not Found', async () => {
			const { response } = await request.get(`${nconf.get('url')}/ap?resource=${encodeURIComponent('https://example.org')}`);
			assert.strictEqual(response.statusCode, 404);
		});

		it('webfinger request to a local user should not indicate an application/activity+json endpoint', async () => {
			const username = utils.generateUUID().slice(0, 8);
			await user.create({ username });
			const { response, body } = await request.get(`${nconf.get('url')}/.well-known/webfinger?resource=acct%3a${username}%40${nconf.get('url_parsed').host}`);

			assert.strictEqual(response.statusCode, 200);
			assert(body && body.links && Array.isArray(body.links));
			assert(!body.links.some(obj => obj.type && obj.type === 'application/activity+json'));
		});

		it('actors.assert should skip webfinger for a remote @-handle', async () => {
			const result = await activitypub.actors.assert(`nobody@${utils.generateUUID()}.invalid`);
			assert.strictEqual(result, false);
		});

		it('user.getUidByUserslug should resolve to null for an @-handle', async () => {
			const uid = await user.getUidByUserslug(`nobody@${utils.generateUUID()}.invalid`);
			assert.strictEqual(uid, null);
		});

		after(() => {
			meta.config.activitypubEnabled = 1;
		});
	});

	describe('ActivityPub.get', () => {
		let originalGet;
		let uid;

		before(async () => {
			originalGet = request.get;
			uid = await user.create({ username: utils.generateUUID() });
		});

		afterEach(() => {
			request.get = originalGet;
		});

		async function getWithContext(id) {
			const uri = `https://${utils.generateUUID()}.example.org/object`;
			const body = { id: uri, type: 'Note' };
			let headers;
			request.get = async (url, options) => {
				assert.strictEqual(url, uri);
				({ headers } = options);
				return { response: { statusCode: 200 }, body, url };
			};

			const result = await activitypub.get('uid', id, uri, { cache: false });
			assert.strictEqual(result, body);
			assert.strictEqual(headers.Accept, 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"');
			return headers;
		}

		it('should sign requests using the application actor', async () => {
			const headers = await getWithContext(0);

			assert(headers.date);
			assert(headers.signature);
			assert(headers.signature.startsWith(`keyId="${nconf.get('url')}/actor#key"`));
		});

		it('should continue signing requests using the user actor', async () => {
			const headers = await getWithContext(uid);

			assert(headers.date);
			assert(headers.signature);
			assert(headers.signature.startsWith(`keyId="${nconf.get('url')}/uid/${uid}#key"`));
		});

		it('should leave requests from negative contexts unsigned', async () => {
			const headers = await getWithContext(-1);

			assert.strictEqual(headers.date, undefined);
			assert.strictEqual(headers.signature, undefined);
		});
	});

	describe('Helpers', () => {
		describe('.query()', () => {
			let webfingerCache;
			let originalGet;

			beforeEach(() => {
				webfingerCache = activitypub.helpers._webfingerCache;
				webfingerCache.reset();
				originalGet = request.get;
			});

			afterEach(() => {
				webfingerCache.reset();
				request.get = originalGet;
			});

			it('should return false when the subject hostname does not match the queried hostname', async () => {
				request.get = async () => ({
					response: { statusCode: 200 },
					body: {
						subject: 'https://evil.com/actor',
						links: [{ rel: 'self', type: 'application/activity+json', href: 'https://evil.com/actor' }],
					},
				});

				const result = await activitypub.helpers.query('user@trusted.com');
				assert.strictEqual(result, false);
			});

			it('should succeed when the subject hostname matches the queried hostname', async () => {
				request.get = async () => ({
					response: { statusCode: 200 },
					body: {
						subject: 'https://trusted.com/actor',
						links: [{ rel: 'self', type: 'application/activity+json', href: 'https://trusted.com/actor' }],
					},
				});

				const result = await activitypub.helpers.query('user@trusted.com');
				assert(result);
				assert.strictEqual(result.actorUri, 'https://trusted.com/actor');
			});

			it('should succeed for acct: subjects with matching hostname', async () => {
				request.get = async () => ({
					response: { statusCode: 200 },
					body: {
						subject: 'acct:user@trusted.com',
						links: [{ rel: 'self', type: 'application/activity+json', href: 'https://trusted.com/actor' }],
					},
				});

				const result = await activitypub.helpers.query('user@trusted.com');
				assert(result);
			});

			it('should allow rel=self href to point to a different domain when subject hostname matches', async () => {
				request.get = async () => ({
					response: { statusCode: 200 },
					body: {
						subject: 'acct:user@trusted.com',
						links: [{ rel: 'self', type: 'application/activity+json', href: 'https://otherdomain.com/actor' }],
					},
				});

				const result = await activitypub.helpers.query('user@trusted.com');
				assert(result);
				assert.strictEqual(result.actorUri, 'https://otherdomain.com/actor');
			});
		});

		describe('.generateKeys()', () => {

		});

		describe('.resolveId()', () => {
			let url;
			let resolved;

			before(() => {
				url = 'https://example.org/topic/foobar';
				resolved = 'https://example.org/tid/1234';
				activitypub._cache.set(`0;${url}`, {
					id: resolved,
				});
			});

			it('should return the resolved id when queried', async () => {
				const id = await activitypub.resolveId(0, url);
				assert.strictEqual(id, resolved);
			});

			it('should return null when the query fails', async () => {
				const id = await activitypub.resolveId(0, 'https://example.org/sdlknsdfnsd');
				assert.strictEqual(id, null);
			});

			it('should return null when the resolved host does not match the queried host', async () => {
				const url = 'https://example.com/topic/foobar'; // .com attempting to overwrite .org data
				const resolved = 'https://example.org/tid/1234'; // .org
				activitypub._cache.set(`0;${url}`, {
					id: resolved,
				});

				const id = await activitypub.resolveId(0, url);
				assert.strictEqual(id, null);
			});
		});

		describe('.resolveLocalId()', () => {
			let uid;
			let slug;

			beforeEach(async () => {
				slug = slugify(utils.generateUUID().slice(0, 8));
				uid = await user.create({ username: slug });
			});

			it('should return null when an invalid input is passed in', async () => {
				const { type, id } = await activitypub.helpers.resolveLocalId('ncl28h3qwhoiclwnevoinw3u');
				assert.strictEqual(type, null);
				assert.strictEqual(id, null);
			});

			it('should return null when valid input is passed but does not resolve', async () => {
				const { type, id } = await activitypub.helpers.resolveLocalId(`acct%3afoobar@${nconf.get('url_parsed').host}`);
				assert.strictEqual(type, 'user');
				assert.strictEqual(id, null);
			});

			it('should resolve to a local uid when given a webfinger-style string', async () => {
				const { id } = await activitypub.helpers.resolveLocalId(`acct%3a${slug}@${nconf.get('url_parsed').host}`);
				assert.strictEqual(id, uid);
			});

			it('should resolve even without the "acct:" prefix', async () => {
				const { id } = await activitypub.helpers.resolveLocalId(`${slug}@${nconf.get('url_parsed').host}`);
				assert.strictEqual(id, uid);
			});

			it('should resolve when passed a full URL', async () => {
				const { id } = await activitypub.helpers.resolveLocalId(`${nconf.get('url')}/user/${slug}`);
				assert.strictEqual(id, uid);
			});
		});

		describe('.remoteAnchorToLocalProfile', () => {
			const uuid1 = utils.generateUUID();
			const id1 = `https://example.org/uuid/${uuid1}`;
			const url1 = `https://example.org/test`;
			const uuid2 = utils.generateUUID();
			const id2 = `https://example.org/uuid/${uuid2}`;
			const localUsername = utils.generateUUID();
			const localSlug = slugify(localUsername);
			let localUid;
			before(async () => {
				// Mock up a fake remote user
				[,,,, localUid] = await Promise.all([
					db.setObjectField('remoteUrl:uid', url1, id1),
					db.sortedSetAdd('usersRemote:lastCrawled', Date.now(), id2),
					db.setObject(`userRemote:${id1}`, { uid: id1, userslug: uuid1 }),
					db.setObject(`userRemote:${id2}`, { uid: id2, userslug: id2 }),
					user.create({ username: localUsername }),
				]);
			});

			it('should convert an anchor pointing to a remote user URL', async () => {
				const content = `adsf <a href="${url1}">@${uuid1}</a> asdf`;
				const converted = await activitypub.helpers.remoteAnchorToLocalProfile(content);
				assert.strictEqual(converted, `adsf <a href="/user/${uuid1}">@${uuid1}</a> asdf`);
			});

			it('should convert an anchor pointing to a remote user id', async () => {
				const content = `adsf <a href="${id2}">@${uuid2}</a> asdf`;
				const converted = await activitypub.helpers.remoteAnchorToLocalProfile(content);
				assert.strictEqual(converted, `adsf <a href="/user/${encodeURIComponent(id2)}">@${uuid2}</a> asdf`);
			});

			it('should convert an anchor pointing to a local user URL', async () => {
				const content = `adsf <a href="${nconf.get('url')}/user/${localSlug}">@${localSlug}</a> asdf`;
				const converted = await activitypub.helpers.remoteAnchorToLocalProfile(content);
				assert.strictEqual(converted, `adsf <a href="/user/${localSlug}">@${localSlug}</a> asdf`);
			});

			it('should convert an anchor pointing to a local user URL', async () => {
				const content = `adsf <a href="${nconf.get('url')}/uid/${localUid}">@${localSlug}</a> asdf`;
				const converted = await activitypub.helpers.remoteAnchorToLocalProfile(content);
				assert.strictEqual(converted, `adsf <a href="/user/${localSlug}">@${localSlug}</a> asdf`);
			});

			it('should convert a markdown link pointing to a remote user URL', async () => {
				const content = `adsf [${uuid1}](${url1}) asdf`;
				const converted = await activitypub.helpers.remoteAnchorToLocalProfile(content, true);
				assert.strictEqual(converted, `adsf [${uuid1}](/user/${uuid1}) asdf`);
			});

			it('should not treat <abbr> as an <a> anchor', async () => {
				const content = `<abbr href="${url1}">@${uuid1}</abbr>`;
				const converted = await activitypub.helpers.remoteAnchorToLocalProfile(content);
				assert.strictEqual(converted, content);
			});

			it('should return a markdown payload of `[` characters unchanged', async () => {
				const content = '['.repeat(400000);
				const converted = await activitypub.helpers.remoteAnchorToLocalProfile(content, true);
				assert.strictEqual(converted, content);
			});

			it('should return HTML payloads of unterminated anchor runs unchanged', async () => {
				const contents = [
					'<abbr href="x">yyyy'.repeat(2000),
					'<a href="x">yyyy'.repeat(2000),
				];
				const converted = await Promise.all(contents.map(
					content => activitypub.helpers.remoteAnchorToLocalProfile(content)
				));
				assert.deepStrictEqual(converted, contents);
			});

			it('should skip matches longer than 255 characters', async () => {
				const mdContent = `[${'y'.repeat(300)}](${url1})`;
				assert.strictEqual(await activitypub.helpers.remoteAnchorToLocalProfile(mdContent, true), mdContent);
				const htmlContent = `<a href="${url1}">${'y'.repeat(300)}</a>`;
				assert.strictEqual(await activitypub.helpers.remoteAnchorToLocalProfile(htmlContent), htmlContent);
			});

			after(async () => {
				await Promise.all([
					db.deleteObjectField('remoteUrl:uid', url1),
					db.sortedSetRemove('usersRemote:lastCrawled', id2),
				]);
			});
		});
	});

	describe('ActivityPub screener middleware', () => {
		let uid;

		beforeEach(async () => {
			uid = await user.create({ username: slugify(utils.generateUUID().slice(0, 8)) });
		});

		it('should return regular user profile html if federation is disabled', async () => {
			delete meta.config.activitypubEnabled;

			const { response, body } = await request.get(`${nconf.get('url')}/uid/${uid}`, {
				headers: {
					Accept: 'text/html',
				},
			});

			assert(response);
			assert.strictEqual(response.statusCode, 200);
			assert(body.startsWith('<!DOCTYPE html>'));

			meta.config.activitypubEnabled = 1;
		});

		it('should return regular user profile html if Accept header is not ActivityPub-related', async () => {
			const { response, body } = await request.get(`${nconf.get('url')}/uid/${uid}`, {
				headers: {
					Accept: 'text/html',
				},
			});

			assert(response);
			assert.strictEqual(response.statusCode, 200);
			assert(body.startsWith('<!DOCTYPE html>'));
		});

		it('should return the ActivityPub Actor JSON-LD payload if the correct Accept header is provided', async () => {
			const { response, body } = await request.get(`${nconf.get('url')}/uid/${uid}`, {
				headers: {
					Accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
				},
			});

			assert(response);
			assert.strictEqual(response.statusCode, 200);
			assert(body.hasOwnProperty('@context'));
			assert(body['@context'].includes('https://www.w3.org/ns/activitystreams'));
		});
	});

	describe('Receipt of ActivityPub events to inboxes (federating IN)', () => {
		describe('Create', () => {
			describe('Note', () => {
				const slug = utils.generateUUID();
				const id = `https://example.org/status/${slug}`;
				const remoteNote = {
					'@context': 'https://www.w3.org/ns/activitystreams',
					id,
					url: id,
					type: 'Note',
					to: ['https://www.w3.org/ns/activitystreams#Public'],
					cc: ['https://example.org/user/foobar/followers'],
					inReplyTo: null,
					attributedTo: 'https://example.org/user/foobar',
					name: 'Foo Bar',
					content: '<b>Baz quux</b>',
					published: new Date().toISOString(),
					source: {
						content: '**Baz quux**',
						mediaType: 'text/markdown',
					},
				};
				const remoteUser = {
					'@context': 'https://www.w3.org/ns/activitystreams',
					id: 'https://example.org/user/foobar',
					url: 'https://example.org/user/foobar',

					type: 'Person',
					name: 'Foo Bar',
					preferredUsername: 'foobar',
					publicKey: {
						id: 'https://example.org/user/foobar#key',
						owner: 'https://example.org/user/foobar',
						publicKeyPem: 'publickey',
					},
				};

				let topic;

				before(async () => {
					const controllers = require('../src/controllers');

					activitypub._cache.set(`0;${id}`, remoteNote);
					activitypub._cache.set(`0;https://example.org/user/foobar`, remoteUser);
					await db.sortedSetAdd(`followersRemote:${remoteUser.id}`, Date.now(), 1); // fake a follow
					await controllers.activitypub.postInbox({
						body: {
							type: 'Create',
							actor: 'https://example.org/user/foobar',
							object: remoteNote,
						},
					}, { sendStatus: () => {} });
				});

				it('should create a new topic if Note is at root-level or its parent has not been seen before', async () => {
					const saved = await db.getObject(`post:${id}`);

					assert(saved);
					assert(saved.tid);

					topic = await topics.getTopicData(saved.tid);
					const { uid, mainPid } = topic;
					assert(uid && mainPid);
					const { content, sourceContent } = await posts.getPostData(mainPid);
					assert.strictEqual(uid, 'https://example.org/user/foobar');
					assert.strictEqual(content, '');
					assert.strictEqual(sourceContent, '**Baz quux**');
				});

				it('should properly save the topic title in the topic hash', async () => {
					assert.strictEqual(topic.title, 'Foo Bar');
				});

				it('should properly save the mainPid in the topic hash', async () => {
					assert.strictEqual(topic.mainPid, id);
				});

				// todo: test topic replies, too
			});
		});
	});

	describe('Serving of local assets to remote clients (mocking)', () => {
		describe('Note', () => {
			let cid;
			let uid;

			before(async () => {
				({ cid } = await categories.create({ name: utils.generateUUID().slice(0, 8) }));
				const slug = slugify(utils.generateUUID().slice(0, 8));
				uid = await user.create({ username: slug });
			});

			describe('Existing and resolvable', () => {
				let body;
				let response;
				let postData;

				before(async () => {
					({ postData } = await topics.post({
						uid,
						cid,
						title: 'Lorem "Lipsum" Ipsum',
						content: 'Lorem ipsum dolor sit amet',
					}));

					({ body, response } = await request.get(`${nconf.get('url')}/post/${postData.pid}`, {
						headers: {
							Accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
						},
					}));
				});

				it('should return a 404 on a non-existant post', async () => {
					const { response } = await request.get(`${nconf.get('url')}/post/${parseInt(postData.pid, 10) + 1}`, {
						headers: {
							Accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
						},
					});

					assert.strictEqual(response.statusCode, 404);
				});

				it('should return a 200 response on an existing post', () => {
					assert.strictEqual(response.statusCode, 200);
				});

				it('should return the expected Content-Type header', () => {
					assert.strictEqual(response.headers['content-type'], 'application/activity+json; charset=utf-8');
				});

				it('Topic title (`name`) should not be escaped', () => {
					assert.strictEqual(body.name, 'Lorem "Lipsum" Ipsum');
				});
			});

			describe('Soft deleted', () => {
				let body;
				let response;
				let postData;

				before(async () => {
					({ postData } = await topics.post({
						uid,
						cid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					}));

					await posts.delete(postData.pid, uid);

					({ body, response } = await request.get(`${nconf.get('url')}/post/${postData.pid}`, {
						headers: {
							Accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
						},
					}));
				});

				it('should return a 200 response on an existing post', () => {
					assert.strictEqual(response.statusCode, 200);
				});

				it('should return a Tombstone object', () => {
					assert.strictEqual(body.type, 'Tombstone');
				});

				it('should still retain the existing id and former type', () => {
					assert.strictEqual(body.id, `${nconf.get('url')}/post/${postData.pid}`);
					assert.strictEqual(body.formerType, 'Note');
				});

				it('should still contain contextual information (context, audience, attributedTo)', () => {
					assert(['context', 'audience', 'attributedTo'].every(prop => body.hasOwnProperty(prop) && body[prop]));
				});
			});

			// Regression coverage for CVE-2026-144490 / CVE-2026-144491: deleted and
			// scheduled topic content must not be served over the AP note/replies/topic
			// endpoints, even though the posts themselves still resolve.
			describe('Deleted topic content', () => {
				let tid;
				let mainPid;
				let replyPid;
				const apHeaders = { Accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"' };

				before(async () => {
					({ topicData: { tid }, postData: { pid: mainPid } } = await topics.post({
						uid,
						cid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					}));

					const reply = await topics.reply({ uid, tid, content: utils.generateUUID() });
					replyPid = reply.pid;
				});

				it('should serve the topic content while the topic is live', async () => {
					const { response } = await request.get(`${nconf.get('url')}/post/${replyPid}`, { headers: apHeaders });
					assert.strictEqual(response.statusCode, 200);
				});

				it('should return 404 for all topic content once the topic is deleted', async () => {
					await topics.delete(tid, uid);

					const main = await request.get(`${nconf.get('url')}/post/${mainPid}`, { headers: apHeaders });
					assert.strictEqual(main.response.statusCode, 404, 'main post of a deleted topic');

					const reply = await request.get(`${nconf.get('url')}/post/${replyPid}`, { headers: apHeaders });
					assert.strictEqual(reply.response.statusCode, 404, 'reply of a deleted topic');

					const replies = await request.get(`${nconf.get('url')}/post/${mainPid}/replies`, { headers: apHeaders });
					assert.strictEqual(replies.response.statusCode, 404, 'replies collection of a deleted topic');

					const topic = await request.get(`${nconf.get('url')}/topic/${tid}`, { headers: apHeaders });
					assert.strictEqual(topic.response.statusCode, 404, 'topic object of a deleted topic');
				});
			});

			describe('Scheduled topic content', () => {
				let tid;
				let mainPid;
				const apHeaders = { Accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"' };

				before(async () => {
					({ topicData: { tid }, postData: { pid: mainPid } } = await topics.post({
						uid,
						cid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
						timestamp: Date.now() + 86400000,
					}));
				});

				it('should return 404 for the main post of a scheduled topic', async () => {
					const { response } = await request.get(`${nconf.get('url')}/post/${mainPid}`, { headers: apHeaders });
					assert.strictEqual(response.statusCode, 404);
				});

				it('should return 404 for the topic object of a scheduled topic', async () => {
					const { response } = await request.get(`${nconf.get('url')}/topic/${tid}`, { headers: apHeaders });
					assert.strictEqual(response.statusCode, 404);
				});
			});

			// Signed (HTTP-signature) federation requests carry the actor's URI as req.uid.
			// The privilege checks expect a numeric uid, so the actor URI must be mapped
			// onto the fediverse pseudo-user; otherwise every signed fetch 404s.
			describe('Signed requests', () => {
				let keyData;
				let livePid;
				let deletedPid;

				before(async () => {
					keyData = await activitypub.getPrivateKey('uid', uid);

					const live = await topics.post({
						uid,
						cid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					});
					livePid = live.postData.pid;

					const deleted = await topics.post({
						uid,
						cid,
						title: utils.generateUUID(),
						content: utils.generateUUID(),
					});
					deletedPid = deleted.postData.pid;
					await topics.delete(deleted.postData.tid, uid);
				});

				async function signedGet(url) {
					const headers = await activitypub.sign(keyData, url, null);
					return request.get(url, { headers: { ...headers, Accept: 'application/ld+json; profile="https://www.w3.org/ns/activitystreams"' } });
				}

				it('should serve a live topic note to a signed request', async () => {
					const { response } = await signedGet(`${nconf.get('url')}/post/${livePid}`);
					assert.strictEqual(response.statusCode, 200);
				});

				it('should return 404 for a deleted topic note on a signed request', async () => {
					const { response } = await signedGet(`${nconf.get('url')}/post/${deletedPid}`);
					assert.strictEqual(response.statusCode, 404);
				});
			});
		});
	});

	describe('ActivityPub', async () => {
		let files;

		before(async () => {
			files = await file.walk(path.resolve(__dirname, './activitypub'));
		});

		it('subfolder tests', () => {
			files.forEach((filePath) => {
				require(filePath);
			});
		});
	});
});
