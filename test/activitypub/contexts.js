'use strict';

/*
 * Regression tests for the ActivityPub context-resolution origin checks.
 *
 * A remote server that controls its own object/collection URLs can inject posts
 * attributed to a victim on a *different* origin:
 *   1. inline items in a context collection (parseItem)
 *   2. URL items whose fetched body claims an id on another origin (parseString)
 *   3. inReplyTo parents whose attributedTo is on another origin (Mocks.post)
 *
 * These tests assert the forged items are rejected. They fail before the fix
 * (forged items are ingested) and pass after it.
 */

const assert = require('assert');
const nconf = require('nconf');

const db = require('../mocks/databasemock');
const meta = require('../../src/meta');
const install = require('../../src/install');
const posts = require('../../src/posts');
const utils = require('../../src/utils');
const activitypub = require('../../src/activitypub');
const helpers = require('./helpers');

const PUBLIC = 'https://www.w3.org/ns/activitystreams#Public';

// Seed an actor on an arbitrary origin so actors.assert() resolves offline.
function seedActor(id, preferredUsername) {
	const { hostname } = new URL(id);
	const actor = {
		'@context': 'https://www.w3.org/ns/activitystreams',
		id,
		url: id,
		inbox: `${id}/inbox`,
		outbox: `${id}/outbox`,
		type: 'Person',
		name: preferredUsername,
		preferredUsername,
		publicKey: { id: `${id}#key`, owner: id, publicKeyPem: 'todo' },
	};
	activitypub._cache.set(`0;${id}`, actor);
	activitypub.helpers._webfingerCache.set(`${preferredUsername}@${hostname}`, {
		actorUri: id,
		username: preferredUsername,
		hostname,
		subject: `acct:${preferredUsername}@${hostname}`,
		splitDomain: false,
		subjectHostname: hostname,
	});
	return actor;
}

describe('ActivityPub context origin checks', () => {
	before(async () => {
		meta.config.activitypubEnabled = 1;
		await install.giveWorldPrivileges();
		helpers.mocks.mockRequests();
	});

	after(() => {
		helpers.mocks.restoreRequests();
	});

	describe('Mocks.post origin consistency', () => {
		it('should refuse to mock an object whose attributedTo is on a different origin than its id', async () => {
			const victim = seedActor('https://example.org/user/victim', 'victim');
			const forged = {
				id: 'https://evil.example.org/object/forged',
				type: 'Note',
				attributedTo: victim.id,
				content: '<p>forged</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			};
			const result = await activitypub.mocks.post(forged);
			assert.strictEqual(result, null);
		});

		it('should mock an object whose attributedTo is on the same origin as its id', async () => {
			const actor = seedActor('https://example.org/user/legit', 'legit');
			const note = {
				id: 'https://example.org/object/legit',
				type: 'Note',
				attributedTo: actor.id,
				content: '<p>legit</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			};
			const result = await activitypub.mocks.post(note);
			assert(result);
			assert.strictEqual(result.uid, actor.id);
		});
	});

	describe('context collection inline items', () => {
		it('should not ingest an inline item hosted on a different origin than the collection', async () => {
			const victim = seedActor('https://example.org/user/victim', 'victim');
			const collectionUrl = 'https://evil.example.org/ctx/forged';
			const forgedId = 'https://example.org/object/forged-reply';
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [{
					id: forgedId,
					type: 'Note',
					attributedTo: victim.id,
					content: '<p>FORGED</p>',
					published: new Date().toISOString(),
					to: [PUBLIC],
				}],
			});

			const chain = await activitypub.contexts.getItems(0, collectionUrl, {});
			const pids = Array.from(chain).map(p => p && p.pid);
			assert(!pids.includes(forgedId), 'forged inline item must not be ingested');
		});

		it('should ingest an inline item hosted on the same origin as the collection', async () => {
			const actor = seedActor('https://example.org/user/legit', 'legit');
			const collectionUrl = 'https://example.org/ctx/legit';
			const itemId = 'https://example.org/object/legit-reply';
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [{
					id: itemId,
					type: 'Note',
					attributedTo: actor.id,
					content: '<p>legit</p>',
					published: new Date().toISOString(),
					to: [PUBLIC],
				}],
			});

			const chain = await activitypub.contexts.getItems(0, collectionUrl, {});
			const pids = Array.from(chain).map(p => p && p.pid);
			assert(pids.includes(itemId), 'same-origin inline item must be ingested');
		});
	});

	describe('context collection URL items (id vs source URL)', () => {
		it('should not ingest an object whose id origin differs from the URL it was fetched from', async () => {
			const victim = seedActor('https://example.org/user/victim', 'victim');
			const collectionUrl = 'https://evil.example.org/ctx/urlitem';
			const evilObjUrl = 'https://evil.example.org/objs/spoofed';
			const forgedId = 'https://example.org/object/forged-url';
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [evilObjUrl],
			});
			// The object served at evilObjUrl claims an id (and author) on example.org
			activitypub._cache.set(`0;${evilObjUrl}`, {
				id: forgedId,
				type: 'Note',
				attributedTo: victim.id,
				content: '<p>FORGED</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			});

			const chain = await activitypub.contexts.getItems(0, collectionUrl, {});
			const pids = Array.from(chain).map(p => p && p.pid);
			assert(!pids.includes(forgedId), 'id/URL mismatch object must not be ingested');
		});

		it('should ingest a URL item whose id matches its source URL even when cross-origin to the collection', async () => {
			// A collection hosted on evil.example.org legitimately references a note on a
			// *different* origin (remote.example.org). The item is cross-origin relative to the
			// collection, but its id matches the URL it is fetched from — so it is legitimate
			// and must be ingested. parseString must hand parseItem the fetch-source hostname,
			// not the collection's origin, or this item would be wrongly rejected.
			const actor = seedActor('https://remote.example.org/user/remote', 'remote');
			const collectionUrl = 'https://evil.example.org/ctx/crossorigin';
			const itemUrl = 'https://remote.example.org/objects/remote-note';
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [itemUrl],
			});
			activitypub._cache.set(`0;${itemUrl}`, {
				id: itemUrl,
				type: 'Note',
				attributedTo: actor.id,
				content: '<p>A legitimately cross-origin remote note.</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			});

			const chain = await activitypub.contexts.getItems(0, collectionUrl, {});
			const pids = Array.from(chain).map(p => p && p.pid);
			assert(pids.includes(itemUrl), 'cross-origin URL item with matching id must be ingested');
		});
	});

	describe('context collection pagination guards', () => {
		let originalGet;
		let fetchCount;

		function seedCollectionPage(url, items, next) {
			activitypub._cache.set(`0;${url}`, {
				type: 'OrderedCollection',
				id: url,
				orderedItems: items,
				next,
			});
		}

		function makeNote(actor, url) {
			return {
				id: url,
				type: 'Note',
				attributedTo: actor.id,
				content: '<p>pagination test note</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			};
		}

		beforeEach(() => {
			originalGet = activitypub.get;
			fetchCount = 0;
			activitypub.get = async function (...args) {
				// Count only context collection page fetches, not internal lookups
				if (typeof args[2] === 'string' && args[2].includes('/ctx/')) {
					fetchCount += 1;
				}
				return originalGet.apply(activitypub, args);
			};
		});

		afterEach(() => {
			activitypub.get = originalGet;
			delete meta.config.activitypubContextTraversalDepth;
		});

		it('should terminate when a collection page references itself via next', async () => {
			const actor = seedActor(`https://example.org/user/pager-${utils.generateUUID()}`, `pager${utils.generateUUID()}`);
			const collectionUrl = `https://example.org/ctx/selfref-${utils.generateUUID()}`;
			const noteId = `https://example.org/object/selfref-note-${utils.generateUUID()}`;
			seedCollectionPage(collectionUrl, [makeNote(actor, noteId)], collectionUrl);

			const chain = await activitypub.contexts.getItems(0, collectionUrl, {});

			assert(chain instanceof Set);
			assert(fetchCount === 1, `self-referencing page must not be refetched, got ${fetchCount} fetches`);
			const pids = Array.from(chain).map(p => p && p.pid);
			assert(pids.includes(noteId), 'first-page items must still be returned');
		});

		it('should terminate when pages loop back to an earlier page', async () => {
			const actor = seedActor(`https://example.org/user/pager2-${utils.generateUUID()}`, `pager2${utils.generateUUID()}`);
			const urlA = `https://example.org/ctx/cycle-a-${utils.generateUUID()}`;
			const urlB = `https://example.org/ctx/cycle-b-${utils.generateUUID()}`;
			seedCollectionPage(urlA, [makeNote(actor, `https://example.org/object/a1-${utils.generateUUID()}`)], urlB);
			seedCollectionPage(urlB, [makeNote(actor, `https://example.org/object/b1-${utils.generateUUID()}`)], urlA);

			const chain = await activitypub.contexts.getItems(0, urlA, {});

			assert(chain instanceof Set);
			assert(fetchCount === 2, `page cycle must terminate after both pages, got ${fetchCount} fetches`);
		});

		it('should stop walking pages at the configured traversal depth', async () => {
			meta.config.activitypubContextTraversalDepth = 3;

			const actor = seedActor(`https://example.org/user/pager3-${utils.generateUUID()}`, `pager3${utils.generateUUID()}`);
			const pageCount = 8;
			const urls = [];
			for (let i = 0; i < pageCount; i += 1) {
				urls.push(`https://example.org/ctx/deep-${i}-${utils.generateUUID()}`);
			}
			urls.forEach((url, i) => {
				seedCollectionPage(url, [makeNote(actor, `https://example.org/object/deep-${i}-${utils.generateUUID()}`)], urls[(i + 1) % pageCount]);
			});

			const chain = await activitypub.contexts.getItems(0, urls[0], {});

			assert(chain instanceof Set);
			// Root page plus at most `activitypubContextTraversalDepth` recursive fetches
			assert(fetchCount <= 4, `walk must respect the page cap, got ${fetchCount} fetches`);
			assert(chain.size <= 4, `collected items must be bounded, got ${chain.size}`);
		});
	});

	describe('non-string context and unknown origin', () => {
		it('should refuse a note whose context is an array instead of a string', async () => {
			const collectionUrl = `https://evil.example.org/ctx/array-${utils.generateUUID()}`;
			const noteId = `https://evil.example.org/objects/array-ctx-${utils.generateUUID()}`;
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [],
			});
			activitypub._cache.set(`0;${noteId}`, {
				id: noteId,
				type: 'Note',
				attributedTo: 'https://evil.example.org/user/mallory',
				context: [collectionUrl],
				content: '<p>array context</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			});

			const result = await activitypub.contexts.get(0, noteId);
			assert.strictEqual(result, false, 'array context must not be resolved');
		});

		it('should not ingest items when the collection id is an array (unknown origin)', async () => {
			const victim = seedActor('https://victim.test/u/alice', 'alice');
			const collectionUrl = `https://peer.test/ctx/array-id-${utils.generateUUID()}`;
			const forgedId = `https://victim.test/objects/forged-${utils.generateUUID()}`;
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [{
					id: forgedId,
					type: 'Note',
					attributedTo: victim.id,
					content: '<p>FORGED via array id</p>',
					published: new Date().toISOString(),
					to: [PUBLIC],
				}],
			});

			const chain = await activitypub.contexts.getItems(0, [collectionUrl], {});
			assert.strictEqual(chain, false, 'non-URI collection id must be refused');
		});

		it('should not ingest inline items from an inlined collection with no known origin', async () => {
			const victim = seedActor('https://victim.test/u/alice', 'alice');
			const forgedId = `https://victim.test/objects/forged-inline-${utils.generateUUID()}`;
			const collection = {
				type: 'OrderedCollection',
				id: `https://peer.test/ctx/inline-${utils.generateUUID()}`,
				orderedItems: [{
					id: forgedId,
					type: 'Note',
					attributedTo: victim.id,
					content: '<p>FORGED via unknown origin</p>',
					published: new Date().toISOString(),
					to: [PUBLIC],
				}],
			};

			const chain = await activitypub.contexts.getItems(0, false, { object: collection });
			assert(chain instanceof Set, 'inlined collection should still return a chain');
			const pids = Array.from(chain).map(p => p && p.pid);
			assert(!pids.includes(forgedId), 'items with unknown origin must not be ingested');
		});

		it('should not ingest inline items claiming local /post/ or /topic/ ids from a remote collection', async () => {
			const localUrl = nconf.get('url');
			const collectionUrl = `https://peer.test/ctx/local-forge-${utils.generateUUID()}`;
			const forgedPostId = `${localUrl}/post/${utils.generateUUID()}`;
			const forgedTopicId = `${localUrl}/topic/${utils.generateUUID()}`;
			const makeLocalItem = (id) => ({
				id,
				type: 'Note',
				attributedTo: `${localUrl}/uid/1`,
				content: '<p>FORGED as local post</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			});
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [makeLocalItem(forgedPostId), makeLocalItem(forgedTopicId)],
			});

			const chain = await activitypub.contexts.getItems(0, collectionUrl, {});
			const pids = Array.from(chain).map(p => p && p.pid);
			assert(!pids.includes(forgedPostId), 'local /post/ forgery must not be ingested');
			assert(!pids.includes(forgedTopicId), 'local /topic/ forgery must not be ingested');
		});
	});

	describe('parent chain (inReplyTo) origin', () => {
		it('should not attribute a parent to an actor on a different origin than the parent id', async () => {
			const victim = seedActor('https://example.org/user/victim', 'victim');
			const mallory = seedActor('https://evil.example.org/user/mallory', 'mallory');
			const parentId = 'https://evil.example.org/objs/parent';
			const childId = 'https://evil.example.org/objs/child';

			const childObj = {
				id: childId,
				type: 'Note',
				attributedTo: mallory.id,
				inReplyTo: parentId,
				content: '<p>child</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			};
			activitypub._cache.set(`0;${childId}`, childObj);
			activitypub._cache.set(`0;${parentId}`, {
				id: parentId,
				type: 'Note',
				attributedTo: victim.id, // victim on a different origin than parentId
				content: '<p>parent</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			});

			const chain = await activitypub.notes.getParentChain(0, childId, new Set(), childObj);
			const uids = Array.from(chain).map(p => p && p.uid);
			assert(!uids.includes(victim.id), 'forged parent must not be attributed to the victim');
		});
	});

	describe('end-to-end: forged reply via remote context collection', () => {
		it('should not store a forged reply injected via a remote context collection', async () => {
			const victim = seedActor('https://example.org/user/victim', 'victim');
			const mallory = seedActor('https://evil.example.org/user/mallory', 'mallory');
			await activitypub.actors.assert([victim.id, mallory.id]);

			const forgedId = `https://example.org/objects/forged-reply-${utils.generateUUID()}`;
			const collectionUrl = `https://evil.example.org/context/forged-${utils.generateUUID()}`;
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [{
					id: forgedId,
					type: 'Note',
					attributedTo: victim.id,
					content: '<p>This is a forged reply with more than enough content to be stored.</p>',
					published: new Date().toISOString(),
					to: [PUBLIC],
				}],
			});

			const attackerNoteId = `https://evil.example.org/objects/attacker-note-${utils.generateUUID()}`;
			activitypub._cache.set(`0;${attackerNoteId}`, {
				id: attackerNoteId,
				type: 'Note',
				attributedTo: mallory.id,
				context: collectionUrl,
				content: '<p>This is the attacker note with more than enough content to be stored.</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			});

			await activitypub.notes.assert(0, attackerNoteId, { skipChecks: true });

			// The forged reply (attributed to the victim, hosted on the victim's origin but
			// served from the attacker's collection) must not be stored.
			assert.strictEqual(await posts.exists(forgedId), false, 'forged reply must not be stored');
		});

		it('should not store a forged reply when the note context is an array', async () => {
			const victim = seedActor('https://victim.test/u/alice', 'alice');
			const mallory = seedActor('https://peer.test/u/mallory', 'mallory');
			await activitypub.actors.assert([victim.id, mallory.id]);

			const forgedId = `https://victim.test/objects/forged-array-${utils.generateUUID()}`;
			const collectionUrl = `https://peer.test/context/forged-array-${utils.generateUUID()}`;
			activitypub._cache.set(`0;${collectionUrl}`, {
				type: 'OrderedCollection',
				id: collectionUrl,
				orderedItems: [{
					id: forgedId,
					type: 'Note',
					attributedTo: victim.id,
					content: '<p>This is a forged reply with more than enough content to be stored.</p>',
					published: new Date().toISOString(),
					to: [PUBLIC],
				}],
			});

			const attackerNoteId = `https://peer.test/objects/attacker-array-${utils.generateUUID()}`;
			activitypub._cache.set(`0;${attackerNoteId}`, {
				id: attackerNoteId,
				type: 'Note',
				attributedTo: mallory.id,
				context: [collectionUrl],
				content: '<p>This is the attacker note with more than enough content to be stored.</p>',
				published: new Date().toISOString(),
				to: [PUBLIC],
			});

			await activitypub.notes.assert(0, attackerNoteId, { skipChecks: true });

			assert.strictEqual(await posts.exists(forgedId), false, 'forged reply via array context must not be stored');
		});
	});
});