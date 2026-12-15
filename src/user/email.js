'use strict';

const nconf = require('nconf');
const winston = require('winston');

const user = require('./index');
const utils = require('../utils');
const plugins = require('../plugins');
const db = require('../database');
const meta = require('../meta');
const emailer = require('../emailer');
const groups = require('../groups');
const events = require('../events');

const UserEmail = module.exports;

// hardcoded for now, ACP option in the future?
UserEmail.MAX_EMAILS = 5;

// Normalizes an email address for storage and comparison (trim + lowercase)
UserEmail.normalize = function (email) {
	return String(email || '').trim().toLowerCase();
};

const { normalize } = UserEmail;

UserEmail.exists = async function (email) {
	const uid = await user.getUidByEmail(normalize(email));
	return !!uid;
};

UserEmail.available = async function (email) {
	const exists = await db.isSortedSetMember('email:uid', normalize(email));
	return !exists;
};

// Returns all confirmed email addresses mapped to the uid (`email:uid` zset members)
UserEmail.getEmails = async function (uid) {
	return await db.getSortedSetRangeByScore('email:uid', 0, -1, uid, uid);
};

// Removes a single email mapping from the index sets. Does not touch user hash fields or sessions.
UserEmail.removeMapping = async function (uid, email) {
	const lowered = normalize(email);
	await db.sortedSetRemoveBulk([
		['email:uid', lowered],
		['email:sorted', `${lowered}:${uid}`],
	]);
};

// Removes all confirmed email mappings for a uid; the user hash fields are cleared separately.
UserEmail.removeAllMappings = async function (uid) {
	const emails = await UserEmail.getEmails(uid);
	const primary = await user.getUserField(uid, 'email');
	const lowered = new Set(emails.map(normalize));
	if (primary) {
		lowered.add(normalize(primary));
	}
	await db.sortedSetRemoveBulk([...lowered].flatMap(email => ([
		['email:uid', email],
		['email:sorted', `${email}:${uid}`],
	])));
};

// Removes all email addresses from an account (hash fields, mappings, validation state, sessions)
UserEmail.remove = async function (uid, sessionId) {
	const primary = await user.getUserField(uid, 'email');
	const emails = await UserEmail.getEmails(uid);
	if (!emails.length && !primary) {
		return;
	}

	await Promise.all([
		user.setUserFields(uid, {
			email: '',
			'email:confirmed': 0,
		}),
		UserEmail.removeAllMappings(uid),
		UserEmail.expireValidation(uid),
		user.reset.cleanByUid(uid),
		user.auth.revokeAllSessions(uid, sessionId),
		events.log({
			targetUid: uid,
			type: 'email-change',
			email: primary || emails[0],
			newEmail: '',
		}),
	]);
};

UserEmail.getEmailForValidation = async (uid) => {
	let email = '';
	// check email from confirmObj
	const code = await db.get(`confirm:byUid:${uid}`);
	const confirmObj = code ? await db.getObject(`confirm:${code}`) : null;
	if (confirmObj && confirmObj.email && parseInt(uid, 10) === parseInt(confirmObj.uid, 10)) {
		email = confirmObj.email;
	}

	if (!email) {
		email = await user.getUserField(uid, 'email');
	}
	return email;
};

UserEmail.getValidationCodes = async function (uid) {
	const codes = await db.getSortedSetRange(`confirm:pending:${uid}`, 0, -1);
	const valid = [];
	for (const code of codes) {
		const confirmObj = await db.getObject(`confirm:${code}`);
		if (!confirmObj || !confirmObj.expires || Date.now() >= parseInt(confirmObj.expires, 10)) {
			await db.sortedSetRemove(`confirm:pending:${uid}`, code);
			continue;
		}
		valid.push(code);
	}
	return valid;
};

UserEmail.getValidationCode = async function (uid, email) {
	const codes = await UserEmail.getValidationCodes(uid);
	for (const code of codes) {
		const confirmObj = await db.getObject(`confirm:${code}`);
		if (!confirmObj || !confirmObj.expires || Date.now() >= parseInt(confirmObj.expires, 10)) {
			continue;
		}
		if (!email || normalize(confirmObj.email) === normalize(email)) {
			return code;
		}
	}
	return null;
};

UserEmail.isValidationPending = async (uid, email) => {
	const code = await UserEmail.getValidationCode(uid, email);
	return !!code;
};

UserEmail.getValidationExpiry = async (uid, email) => {
	const code = await UserEmail.getValidationCode(uid, email);
	if (!code) {
		return null;
	}
	const confirmObj = await db.getObject(`confirm:${code}`);
	return confirmObj ? Math.max(0, parseInt(confirmObj.expires, 10) - Date.now()) : null;
};

UserEmail.expireValidation = async function (uid) {
	const keys = [`confirm:byUid:${uid}`, `confirm:pending:${uid}`];
	const code = await db.get(`confirm:byUid:${uid}`);
	if (code) {
		keys.push(`confirm:${code}`);
	}
	const codes = await db.getSortedSetRange(`confirm:pending:${uid}`, 0, -1);
	keys.push(...codes.map(code => `confirm:${code}`));
	await db.deleteAll(keys);
};

UserEmail.expireValidationCode = async function (uid, code) {
	await Promise.all([
		db.delete(`confirm:${code}`),
		db.sortedSetRemove(`confirm:pending:${uid}`, code),
	]);
	const currentCode = await db.get(`confirm:byUid:${uid}`);
	if (currentCode === code) {
		await db.delete(`confirm:byUid:${uid}`);
	}
};

UserEmail.canSendValidation = async (uid, email) => {
	const ttl = await UserEmail.getValidationExpiry(uid, email);
	if (!ttl) {
		// no pending validation for this email
		return true;
	}

	const max = meta.config.emailConfirmExpiry * 60 * 60 * 1000;
	const interval = meta.config.emailConfirmInterval * 60 * 1000;

	return ttl + interval < max;
};

UserEmail.sendValidationEmail = async function (uid, options) {
	/*
	 * Options:
	 * - email, overrides email retrieval
	 * - force, sends email even if it is too soon to send another
	 * - template, changes the template used for email sending
	 * - mode, 'secondary' confirms as an additional email without replacing the
	 *   primary address (default: replaces the primary on confirmation)
	 */

	if (meta.config.sendValidationEmail !== 1) {
		winston.verbose(`[user/email] Validation email for uid ${uid} not sent due to config settings`);
		return;
	}

	options = options || {};

	// Fallback behaviour (email passed in as second argument)
	if (typeof options === 'string') {
		options = {
			email: options,
		};
	}

	// If no email passed in (default), retrieve email from uid
	if (!options.email || !options.email.length) {
		options.email = await user.getUserField(uid, 'email');
	}
	if (!options.email) {
		winston.warn(`[user/email] No email found for uid ${uid}`);
		return;
	}

	const isSecondary = options.mode === 'secondary';
	const { emailConfirmInterval, emailConfirmExpiry } = meta.config;
	if (!options.force && !await UserEmail.canSendValidation(uid, options.email)) {
		throw new Error(`[[error:confirm-email-already-sent, ${emailConfirmInterval}]]`);
	}

	const confirm_code = utils.generateUUID();
	const confirm_link = `${nconf.get('url')}/confirm/${confirm_code}`;
	const username = await user.getUserField(uid, 'username');
	const data = await plugins.hooks.fire('filter:user.verify', {
		uid,
		username,
		confirm_link,
		confirm_code,
		email: options.email,

		subject: options.subject || '[[email:email.verify-your-email.subject]]',
		template: options.template || 'verify-email',
	});

	const expires = Date.now() + (emailConfirmExpiry * 60 * 60 * 1000);
	await db.setObject(`confirm:${confirm_code}`, {
		email: normalize(options.email),
		uid: uid,
		expires: expires,
		isSecondary: isSecondary ? 1 : 0,
	});
	await db.sortedSetAdd(`confirm:pending:${uid}`, expires, confirm_code);

	if (!isSecondary) {
		// Primary-mode validation replaces the single pending slot (legacy behaviour)
		const prevCode = await db.get(`confirm:byUid:${uid}`);
		if (prevCode && prevCode !== confirm_code) {
			await Promise.all([
				db.delete(`confirm:${prevCode}`),
				db.sortedSetRemove(`confirm:pending:${uid}`, prevCode),
			]);
		}
		await db.set(`confirm:byUid:${uid}`, confirm_code);
	}

	winston.verbose(`[user/email] Validation email for uid ${uid} sent to ${options.email}`);
	events.log({
		type: 'email-confirmation-sent',
		uid,
		confirm_code,
		...options,
	});

	if (plugins.hooks.hasListeners('action:user.verify')) {
		plugins.hooks.fire('action:user.verify', { uid: uid, data: data });
	} else {
		await emailer.send(data.template, uid, data);
	}
	return confirm_code;
};

// Confirm email by code sent by confirmation email
UserEmail.confirmByCode = async function (code, sessionId) {
	const confirmObj = await db.getObject(`confirm:${code}`);
	if (!confirmObj || !confirmObj.uid || !confirmObj.email) {
		throw new Error('[[error:invalid-data]]');
	}

	if (!confirmObj.expires || Date.now() > parseInt(confirmObj.expires, 10)) {
		throw new Error('[[error:confirm-email-expired]]');
	}

	const uid = parseInt(confirmObj.uid, 10);
	const email = normalize(confirmObj.email);

	if (parseInt(confirmObj.isSecondary, 10) === 1) {
		await confirmSecondaryEmail(uid, email, code, sessionId);
	} else {
		await confirmPrimaryEmail(uid, email, code, sessionId);
	}
};

// Confirms an additional email address. The primary address is untouched unless the account
// has no confirmed primary email, in which case this address is promoted to primary.
async function confirmSecondaryEmail(uid, email, code, sessionId) {
	const oldUid = await db.sortedSetScore('email:uid', email);
	if (oldUid && parseInt(oldUid, 10) !== uid) {
		throw new Error('[[error:email-taken]]');
	}

	const alreadyMapped = await db.isSortedSetMember('email:uid', email);
	if (!alreadyMapped) {
		const emails = await UserEmail.getEmails(uid);
		if (emails.length >= UserEmail.MAX_EMAILS) {
			throw new Error(`[[error:email-limit-reached, ${UserEmail.MAX_EMAILS}]]`);
		}
		await db.sortedSetAddBulk([
			['email:uid', uid, email],
			['email:sorted', 0, `${email}:${uid}`],
			[`user:${uid}:emails`, Date.now(), `${email}:${Date.now()}:${uid}`],
		]);
	}

	const userData = await user.getUserFields(uid, ['email', 'email:confirmed']);
	const hasConfirmedPrimary = !!(userData && userData.email && parseInt(userData['email:confirmed'], 10) === 1);
	if (!hasConfirmedPrimary) {
		// No confirmed primary email on file: promote this address to primary
		await Promise.all([
			UserEmail.setPrimary(uid, email, uid, false),
			user.auth.revokeAllSessions(uid, sessionId),
			user.reset.cleanByUid(uid),
		]);
	}

	await UserEmail.expireValidationCode(uid, code);
	await events.log({
		type: 'email-added',
		email,
		targetUid: uid,
	});
	await plugins.hooks.fire('action:user.email.confirmed', { uid: uid, email });
}

// Confirms a primary email change. Replaces the previous primary mapping while keeping any
// secondary email mappings intact.
async function confirmPrimaryEmail(uid, email, code, sessionId) {
	// If another uid has the same email, transfer it from that account without touching
	// its other confirmed addresses; if it was their primary, promote the next one or clear it
	const oldUid = await db.sortedSetScore('email:uid', email);
	if (oldUid && parseInt(oldUid, 10) !== uid) {
		await UserEmail.removeMapping(oldUid, email);
		const oldPrimary = normalize(await user.getUserField(oldUid, 'email'));
		if (oldPrimary === email) {
			const remaining = await UserEmail.getEmails(oldUid);
			if (remaining.length) {
				await UserEmail.setPrimary(oldUid, remaining[0], oldUid, false);
			} else {
				await Promise.all([
					user.setUserFields(oldUid, { email: '', 'email:confirmed': 0 }),
					groups.leave('verified-users', oldUid),
					groups.join('unverified-users', oldUid),
					user.auth.revokeAllSessions(oldUid, sessionId),
					user.reset.cleanByUid(oldUid),
				]);
			}
		}
	}

	const oldEmail = await user.getUserField(uid, 'email');
	if (oldEmail && normalize(oldEmail) !== email) {
		// Replace only the previous primary mapping; secondary mappings are preserved
		await UserEmail.removeMapping(uid, oldEmail);
	}

	await db.sortedSetAddBulk([
		['email:uid', uid, email],
		['email:sorted', 0, `${email}:${uid}`],
		[`user:${uid}:emails`, Date.now(), `${email}:${Date.now()}:${uid}`],
	]);

	await Promise.all([
		user.setUserFields(uid, { email, 'email:confirmed': 1 }),
		groups.join('verified-users', uid),
		groups.leave('unverified-users', uid),
		user.auth.revokeAllSessions(uid, sessionId),
		user.reset.cleanByUid(uid),
	]);

	await UserEmail.expireValidationCode(uid, code);
	await events.log({
		type: 'email-change',
		oldEmail,
		newEmail: email,
		targetUid: uid,
	});
	await plugins.hooks.fire('action:user.email.confirmed', { uid: uid, email });
}

UserEmail.setPrimary = async function (uid, email, callerUid, recordHistory = true) {
	const lowered = normalize(email);
	const oldEmail = await user.getUserField(uid, 'email');

	const bulk = [
		['email:uid', uid, lowered],
		['email:sorted', 0, `${lowered}:${uid}`],
	];
	if (recordHistory) {
		bulk.push([`user:${uid}:emails`, Date.now(), `${email}:${Date.now()}:${callerUid || uid}`]);
	}

	await Promise.all([
		db.sortedSetAddBulk(bulk),
		user.setUserFields(uid, { email: lowered, 'email:confirmed': 1 }),
		groups.join('verified-users', uid),
		groups.leave('unverified-users', uid),
	]);

	if (oldEmail && normalize(oldEmail) !== lowered) {
		await events.log({
			type: 'email-change',
			oldEmail,
			newEmail: lowered,
			targetUid: uid,
		});
	}
};

UserEmail.addConfirmedEmail = async function (uid, email, callerUid) {
	const lowered = normalize(email);
	const alreadyMapped = await db.isSortedSetMember('email:uid', lowered);
	if (!alreadyMapped) {
		const emails = await UserEmail.getEmails(uid);
		if (emails.length >= UserEmail.MAX_EMAILS) {
			throw new Error(`[[error:email-limit-reached, ${UserEmail.MAX_EMAILS}]]`);
		}
		await db.sortedSetAddBulk([
			['email:uid', uid, lowered],
			['email:sorted', 0, `${lowered}:${uid}`],
			[`user:${uid}:emails`, Date.now(), `${email}:${Date.now()}:${callerUid || uid}`],
		]);
		await events.log({
			type: 'email-added',
			email,
			targetUid: uid,
		});
	}

	const userData = await user.getUserFields(uid, ['email', 'email:confirmed']);
	const hasConfirmedPrimary = !!(userData && userData.email && parseInt(userData['email:confirmed'], 10) === 1);
	if (!hasConfirmedPrimary) {
		await UserEmail.setPrimary(uid, lowered, callerUid, false);
	}
};

// confirm uid's email via ACP
UserEmail.confirmByUid = async function (uid, callerUid = 0) {
	if (!(parseInt(uid, 10) > 0)) {
		throw new Error('[[error:invalid-uid]]');
	}
	callerUid = callerUid || uid;
	const currentEmail = await user.getUserField(uid, 'email');
	if (!currentEmail) {
		throw new Error('[[error:invalid-email]]');
	}
	const currentLower = normalize(currentEmail);

	// If another uid has the same email throw error
	const oldUid = await db.sortedSetScore('email:uid', currentLower);
	if (oldUid && oldUid !== parseInt(uid, 10)) {
		throw new Error('[[error:email-taken]]');
	}

	const mapped = await db.isSortedSetMember('email:uid', currentLower);
	if (!mapped) {
		await db.sortedSetAddBulk([
			['email:uid', uid, currentLower],
			['email:sorted', 0, `${currentLower}:${uid}`],
			[`user:${uid}:emails`, Date.now(), `${currentLower}:${Date.now()}:${callerUid}`],
		]);
	}

	await Promise.all([
		user.setUserField(uid, 'email:confirmed', 1),
		groups.join('verified-users', uid),
		groups.leave('unverified-users', uid),
		UserEmail.expireValidation(uid),
		user.reset.cleanByUid(uid),
	]);
	await plugins.hooks.fire('action:user.email.confirmed', { uid: uid, email: currentEmail });
};