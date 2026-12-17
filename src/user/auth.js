'use strict';

const _ = require('lodash');
const db = require('../database');
const meta = require('../meta');
const events = require('../events');
const batch = require('../batch');
const utils = require('../utils');

module.exports = function (User) {
	User.auth = {};

	User.auth.logIPAttempt = async function (ip) {
		const onHourMs = 60 * 60 * 1000;
		const ipLocked = await db.exists(`lockout:ip:${ip}`);
		if (ipLocked) {
			throw new Error('[[error:ip-locked]]');
		}
		const ipAttempts = await db.increment(`loginAttempts:ip:${ip}`);
		if (ipAttempts <= meta.config.ipLoginAttempts) {
			await db.pexpire(`loginAttempts:ip:${ip}`, onHourMs);
		} else {
			// Lock the IP
			await db.set(`lockout:ip:${ip}`, '');
			await db.pexpire(`lockout:ip:${ip}`, onHourMs);
			await db.delete(`loginAttempts:ip:${ip}`);
			await events.log({
				type: 'ip-locked',
				ip: ip,
			});
			throw new Error('[[error:ip-locked]]');
		}
	};

	User.auth.logAttempt = async function (uid, ip) {
		await User.auth.logIPAttempt(ip);

		// Use a fixed dummy key for non‑existent users to prevent username enumeration (CWE-203)
		const targetKey = parseInt(uid, 10) > 0 ? uid : 'dummy';

		const exists = await db.exists(`lockout:${targetKey}`);
		if (exists) {
			throw new Error('[[error:account-locked]]');
		}
		const attempts = await db.increment(`loginAttempts:${targetKey}`);
		if (attempts <= meta.config.loginAttempts) {
			return await db.pexpire(`loginAttempts:${targetKey}`, 1000 * 60 * 60);
		}
		// Lock out
		await db.set(`lockout:${targetKey}`, '');
		const duration = 1000 * 60 * meta.config.lockoutDuration;

		await db.delete(`loginAttempts:${targetKey}`);
		await db.pexpire(`lockout:${targetKey}`, duration);
		await events.log({
			type: 'account-locked',
			uid: targetKey === 'dummy' ? 0 : targetKey,
			ip: ip,
		});
		throw new Error('[[error:account-locked]]');
	};

	User.auth.getFeedToken = async function (uid) {
		if (!(parseInt(uid, 10) > 0)) {
			return;
		}
		const _token = await db.getObjectField(`user:${uid}`, 'rss_token');
		const token = _token || utils.generateUUID();
		if (!_token) {
			await User.setUserField(uid, 'rss_token', token);
		}
		return token;
	};

	User.auth.clearLoginAttempts = async function (uid) {
		await db.delete(`loginAttempts:${uid}`);
	};

	User.auth.resetLockout = async function (uid) {
		await db.deleteAll([
			`loginAttempts:${uid}`,
			`lockout:${uid}`,
		]);
	};

	User.auth.getSessions = async function (uid, curSessionId) {
		await cleanExpiredSessions(uid);
		const sids = await db.getSortedSetRevRange(`uid:${uid}:sessions`, 0, 19);
		let sessions = await Promise.all(sids.map(sid => db.sessionStoreGet(sid)));
		sessions = sessions.map((sessObj, idx) => {
			if (sessObj && sessObj.meta) {
				sessObj.meta.current = curSessionId === sids[idx];
				sessObj.meta.datetimeISO = new Date(sessObj.meta.datetime).toISOString();
			}
			return sessObj && sessObj.meta;
		}).filter(Boolean);
		return sessions;
	};

	async function cleanExpiredSessions(uid) {
		const sids = await db.getSortedSetRange(`uid:${uid}:sessions`, 0, -1);
		if (!sids.length) {
			return [];
		}

		const expiredSids = [];
		const activeSids = [];
		await Promise.all(sids.map(async (sid) => {
			const sessionObj = await db.sessionStoreGet(sid);
			const expired = !sessionObj || !sessionObj.hasOwnProperty('passport') ||
				!sessionObj.passport.hasOwnProperty('user') ||
				parseInt(sessionObj.passport.user, 10) !== parseInt(uid, 10);
			if (expired) {
				expiredSids.push(sid);
			} else {
				activeSids.push(sid);
			}
		}));

		await db.sortedSetRemove(`uid:${uid}:sessions`, expiredSids);
		return activeSids;
	}

	User.auth.addSession = async function (uid, sessionId) {
		if (!(parseInt(uid, 10) > 0)) {
			return;
		}

		const activeSids = await cleanExpiredSessions(uid);
		activeSids.push(sessionId);
		await db.sortedSetAdd(`uid:${uid}:sessions`, Date.now(), sessionId);
		await revokeSessionsAboveThreshold(activeSids, uid);
	};

	async function revokeSessionsAboveThreshold(activeSids, uid) {
		if (meta.config.maxUserSessions > 0 && activeSids.length > meta.config.maxUserSessions) {
			const sessionsToRevoke = activeSids.slice(0, activeSids.length - meta.config.maxUserSessions);
			await User.auth.revokeSession(sessionsToRevoke, uid);
		}
	}

	User.auth.revokeSession = async function (sessionIds, uid) {
		sessionIds = Array.isArray(sessionIds) ? sessionIds : [sessionIds];
		const destroySids = sids => Promise.all(sids.map(db.sessionStoreDestroy));

		await Promise.all([
			db.sortedSetRemove(`uid:${uid}:sessions`, sessionIds),
			destroySids(sessionIds),
		]);
		await require('../socket.io').disconnectSessions(uid, sessionIds);
	};

	User.auth.revokeAllSessions = async function (uids, except) {
		uids = Array.isArray(uids) ? uids : [uids];
		// Record the revocation time before snapshotting the session set. Logins that were
		// already in flight when this runs compare their start time against this stamp and
		// invalidate their session instead of surviving the revocation (see doLogin).
		const revokedAt = Date.now();
		await Promise.all(
			uids.filter(uid => parseInt(uid, 10) > 0).map(uid => db.set(`uid:${uid}:sessions:revokedAt`, revokedAt))
		);
		const sids = await db.getSortedSetsMembers(uids.map(uid => `uid:${uid}:sessions`));
		const promises = [];
		uids.forEach((uid, index) => {
			const ids = except ? sids[index].filter(id => id !== except) : sids[index];
			if (ids.length) {
				promises.push(User.auth.revokeSession(ids, uid));
			}
		});
		await Promise.all(promises);
	};

	User.auth.deleteAllSessions = async function () {
		await batch.processSortedSet('users:joindate', async (uids) => {
			const sessionKeys = uids.map(uid => `uid:${uid}:sessions`);
			const sids = _.flatten(await db.getSortedSetRange(sessionKeys, 0, -1));

			await Promise.all([
				db.deleteAll(sessionKeys),
				...sids.map(sid => db.sessionStoreDestroy(sid)),
			]);
		}, { batch: 1000 });
	};
};
