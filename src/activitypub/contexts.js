'use strict';

const db = require('../database');
const meta = require('../meta');
const posts = require('../posts');
const topics = require('../topics');

const activitypub = module.parent.exports;
const Contexts = module.exports;

// Returns the hostname of a URL, or null if the value is not a valid URI.
function getHostname(url) {
	try {
		return activitypub.helpers.isUri(url) ? new URL(url).hostname : null;
	} catch (e) {
		return null;
	}
}

Contexts.get = async (uid, id) => {
	let context;
	let type;
	let locked;

	// Generate digest for If-None-Match if locally cached
	const tid = await posts.getPostField(id, 'tid');
	const headers = {};
	if (tid) {
		const [mainPid, pids] = await Promise.all([
			topics.getTopicField(tid, 'mainPid'),
			db.getSortedSetMembers(`tid:${tid}:posts`),
		]);
		pids.push(mainPid);
		const digest = activitypub.helpers.generateDigest(new Set(pids));
		headers['If-None-Match'] = `"${digest}"`;
	}

	try {
		({ id, type, context, locked } = await activitypub.get('uid', uid, id, { headers, cache: false }));
		if (activitypub._constants.acceptable.contextTypes.has(type)) { // is context
			activitypub.helpers.log(`[activitypub/context] ${id} is the context.`);
			return { context: id, locked };
		} else if (!context) {
			activitypub.helpers.log(`[activitypub/context] ${id} contains no context.`);
			return false;
		} else if (typeof context !== 'string' || !activitypub.helpers.isUri(context)) {
			activitypub.helpers.log(`[activitypub/context] ${id} context is not a URI string; refusing.`);
			return false;
		}

		// context provided; try to resolve it.
		({ type, locked } = await activitypub.get('uid', uid, context, { cache: false }));
	} catch (e) {
		if (e.code === 'ap_get_304') {
			activitypub.helpers.log(`[activitypub/context] ${id} context unchanged.`);
			return { tid };
		}

		activitypub.helpers.log(`[activitypub/context] ${id} context not resolvable.`);
		return false;
	}

	if (activitypub._constants.acceptable.contextTypes.has(type)) {
		return { context, locked };
	}

	return false;
};

Contexts.getItems = async (uid, id, options) => {
	if (!options.hasOwnProperty('root')) {
		options.root = true;
	}

	// circular/malicious pagination guard
	if (!options._traversal) {
		options._traversal = { visited: new Set(), pages: 0 };
	}
	const traversal = options._traversal;

	if (!options.object && id && !activitypub.helpers.isUri(id)) {
		activitypub.helpers.log(`[activitypub/context] Refusing non-URI collection id.`);
		return false;
	}

	// Page object instead of id
	let object;
	if (!id && options.object) {
		object = options.object;
	} else {
		activitypub.helpers.log(`[activitypub/context] Retrieving context/page ${id}`);
		if (activitypub.helpers.isUri(id)) {
			traversal.visited.add(id);
		}
		try {
			object = await activitypub.get('uid', uid, id, { cache: false });
		} catch (e) {
			return false;
		}
	}
	let { type, items, orderedItems, first, next } = object;

	if (!activitypub._constants.acceptable.contextTypes.has(type)) {
		return false;
	}

	if (type.startsWith('Ordered') && orderedItems) {
		items = orderedItems;
	}

	let collectionOrigin = options.origin || null;
	if (activitypub.helpers.isUri(id)) {
		collectionOrigin = getHostname(id);
	}

	if (items) {
		if (options.returnRootId) {
			return items.pop();
		}

		items = await Promise.all(items
			.map(async item => (activitypub.helpers.isUri(item) ?
				parseString(uid, item) :
				parseItem(uid, item, collectionOrigin))));
		items = items.filter(Boolean);
		activitypub.helpers.log(`[activitypub/context] Found ${items.length} items.`);
	}

	const chain = new Set(items || []);
	if (!next && options.root && first) {
		next = first;
	}

	// Early breakout on empty collection
	if (!next && !chain.size) {
		return new Set();
	}

	if (next) {
		const isUrl = activitypub.helpers.isUri(next);
		const maxPages = meta.config.activitypubContextTraversalDepth || 50;
		if (isUrl && traversal.visited.has(next)) {
			activitypub.helpers.log(`[activitypub/context] Context page ${next} already visited, terminating collection walk.`);
			return chain;
		}
		if (traversal.pages >= maxPages) {
			activitypub.helpers.log(`[activitypub/context] Page limit reached (${maxPages}), terminating collection walk.`);
			return chain;
		}
		traversal.pages += 1;
		if (isUrl) {
			traversal.visited.add(next);
		}

		activitypub.helpers.log('[activitypub/context] Fetching next page...');
		Array
			.from(await Contexts.getItems(uid, isUrl && next, {
				...options,
				root: false,
				object: !isUrl && next,
				origin: collectionOrigin,
			}))
			.forEach((item) => {
				chain.add(item);
			});

		return chain;
	}

	return chain;
};

async function parseString(uid, item) {
	const { type, id } = await activitypub.helpers.resolveLocalId(item);
	const pid = type === 'post' && id ? id : item;
	const postData = await posts.getPostData(pid);
	if (postData && postData.pid) {
		// Already cached
		return postData;
	}

	// No local copy, fetch from source
	try {
		const object = await activitypub.get('uid', uid, pid);
		activitypub.helpers.log(`[activitypub/context] Retrieved ${pid}`);

		// fetched item is cross-origin or loopback: ❌
		const sourceHostname = getHostname(item);
		if (!sourceHostname || !activitypub.helpers.isUri(object && object.id) ||
			getHostname(object.id) !== sourceHostname) {
			activitypub.helpers.log(`[activitypub/context(parseString)] Object ${object && object.id} origin does not match its source ${item}; skipping.`);
			return null;
		}

		return parseItem(uid, object, sourceHostname);
	} catch (e) {
		// Unresolvable, either temporarily or permanent, ignore for now.
		activitypub.helpers.log(`[activitypub/context] Cannot retrieve ${pid}`);
		return null;
	}
}

async function parseItem(uid, item, sourceOrigin) {
	// Handle activity wrapper
	if (item.type === 'Create') {
		item = item.object;
		if (activitypub.helpers.isUri(item)) {
			return parseString(uid, item);
		}
	} else if (!activitypub._constants.acceptedPostTypes.includes(item.type)) {
		// Not a note, silently skip.
		return null;
	}

	const { type, id } = await activitypub.helpers.resolveLocalId(item.id);
	const pid = type === 'post' && id ? id : item.id;
	const postData = await posts.getPostData(pid);
	if (postData && postData.pid) {
		// Already cached
		return postData;
	}

	// Inlined (or expanded, via parseString) item is cross origin: ❌
	const itemHostname = activitypub.helpers.isUri(item.id) ? getHostname(item.id) : null;
	if (!sourceOrigin || !itemHostname || itemHostname !== sourceOrigin) {
		activitypub.helpers.log(`[activitypub/context] Skipping item ${item.id}: origin does not match source origin ${sourceOrigin}.`);
		return null;
	}

	activitypub.helpers.log(`[activitypub/context] Parsing ${pid}`);
	return await activitypub.mocks.post(item);
}
