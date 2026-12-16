
'use strict';

const ipaddr = require('ipaddr.js');

const user = require('../user');
const meta = require('../meta');
const events = require('../events');

const SocketBlacklist = module.exports;

// CIDR ranges wider than these are rejected on the addRule path. Rules this
// broad cover such a large portion of the internet that they are almost
// certainly a mistake (or an attempt to lock everyone out, including the
// forum's own visitors). Bulk bans of wide ranges can still be applied via
// the admin settings page (blacklist.save), which is a deliberate action.
const maxPrefixLength = { ipv4: 8, ipv6: 16 };

SocketBlacklist.validate = async function (socket, data) {
	return meta.blacklist.validate(data.rules);
};

SocketBlacklist.save = async function (socket, rules) {
	await blacklist(socket, 'save', rules);
};

SocketBlacklist.addRule = async function (socket, rule) {
	await blacklist(socket, 'addRule', rule);
};

function assertSingleRule(rule) {
	if (typeof rule !== 'string' || !rule.trim()) {
		throw new Error('[[error:invalid-rule]]');
	}

	let parsed;
	try {
		parsed = ipaddr.parseCIDR(rule.trim());
	} catch (err) {
		// Not a CIDR rule; meta.blacklist.addRule validates single addresses and rejects junk
		return;
	}

	const [addr, prefix] = parsed;
	const max = maxPrefixLength[addr.kind()];
	if (max !== undefined && prefix < max) {
		throw new Error('[[error:blacklist-rule-too-broad]]');
	}
}

async function blacklist(socket, method, rule) {
	const isAdminOrGlobalMod = await user.isAdminOrGlobalMod(socket.uid);
	if (!isAdminOrGlobalMod) {
		throw new Error('[[error:no-privileges]]');
	}
	if (method === 'addRule') {
		assertSingleRule(rule);
	}
	if (socket.ip && String(rule).includes(socket.ip)) {
		throw new Error('[[error:cant-blacklist-self-ip]]');
	}

	await meta.blacklist[method](rule);
	await events.log({
		type: `ip-blacklist-${method}`,
		uid: socket.uid,
		ip: socket.ip,
		rule: rule,
	});
}

require('../promisify')(SocketBlacklist);
