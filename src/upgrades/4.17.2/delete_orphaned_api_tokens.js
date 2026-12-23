'use strict';

const db = require('../../database');
const batch = require('../../batch');
const user = require('../../user');

module.exports = {
	name: 'Delete API tokens that belong to deleted users',
	timestamp: Date.UTC(2026, 11, 21),
	method: async function () {
		const { progress } = this;
		progress.total = await db.sortedSetCard('tokens:uid');

		const orphaned = [];
		await batch.processSortedSet('tokens:uid', async (tokens) => {
			const uids = await db.sortedSetScores('tokens:uid', tokens);
			const exists = await user.exists(uids);
			tokens.forEach((token, idx) => {
				if (uids[idx] > 0 && !exists[idx]) {
					orphaned.push(token);
				}
			});
			progress.incr(tokens.length);
		}, {
			progress: progress,
			batch: 500,
		});

		await batch.processArray(orphaned, async (tokens) => {
			await Promise.all([
				db.deleteAll(tokens.map(token => `token:${token}`)),
				db.sortedSetRemove('tokens:createtime', tokens),
				db.sortedSetRemove('tokens:uid', tokens),
				db.sortedSetRemove('tokens:lastSeen', tokens),
			]);
		}, { batch: 500 });
	},
};
