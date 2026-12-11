'use strict';

const async = require('async');
const assert = require('assert');

const db = require('./mocks/databasemock');

const batch = require('../src/batch');

describe('batch', () => {
	const scores = [];
	const values = [];
	before((done) => {
		for (let i = 0; i < 100; i++) {
			scores.push(i);
			values.push(`val${i}`);
		}
		db.sortedSetAdd('processMe', scores, values, done);
	});

	it('should process sorted set with callbacks', (done) => {
		let total = 0;
		batch.processSortedSet('processMe', (items, next) => {
			items.forEach((item) => {
				total += item.score;
			});

			setImmediate(next);
		}, {
			withScores: true,
			interval: 50,
			batch: 10,
		}, (err) => {
			assert.ifError(err);
			assert.strictEqual(total, 4950);
			done();
		});
	});

	it('should process sorted set with callbacks', (done) => {
		let total = 0;
		batch.processSortedSet('processMe', (values, next) => {
			values.forEach((val) => {
				total += val.length;
			});

			setImmediate(next);
		}, (err) => {
			assert.ifError(err);
			assert.strictEqual(total, 490);
			done();
		});
	});

	it('should process sorted set with async/await', async () => {
		let total = 0;
		await batch.processSortedSet('processMe', (values, next) => {
			values.forEach((val) => {
				total += val.length;
			});

			setImmediate(next);
		}, {});

		assert.strictEqual(total, 490);
	});

	it('should process sorted set with async/await', async () => {
		let total = 0;
		await batch.processSortedSet('processMe', async (values) => {
			values.forEach((val) => {
				total += val.length;
			});
			await db.getObject('doesnotexist');
		}, {});

		assert.strictEqual(total, 490);
	});

	it('should process sorted set with min/max scores', async () => {
		await db.sortedSetAddBulk([
			['processByScore', 1, 'item1'],
			['processByScore', 2, 'item2'],
			['processByScore', 3, 'item3'],
			['processByScore', 3, 'item4'],
			['processByScore', 4, 'item5'],
			['processByScore', 5, 'item6'],
		]);
		const result = [];
		await batch.processSortedSet('processByScore', async (items) => {
			result.push(...items);
		}, {
			min: 3,
			max: 4,
		});
		assert(result.includes('item3'));
		assert(result.includes('item4'));
		assert(result.includes('item5'));
	});

	it('should process array with callbacks', (done) => {
		let total = 0;
		batch.processArray(scores, (nums, next) => {
			nums.forEach((n) => {
				total += n;
			});

			setImmediate(next);
		}, {
			withScores: true,
			interval: 50,
			batch: 10,
		}, (err) => {
			assert.ifError(err);
			assert.strictEqual(total, 4950);
			done();
		});
	});

	it('should process array with async/await', async () => {
		let total = 0;
		await batch.processArray(scores, (nums, next) => {
			nums.forEach((n) => {
				total += n;
			});

			setImmediate(next);
		}, {
			withScores: true,
			interval: 50,
			batch: 10,
		});

		assert.strictEqual(total, 4950);
	});

	// Unit test with a fake pool: does not need a running database.
	describe('postgres processSortedSet pooled client', () => {
		function load(client) {
			const mod = { pool: { connect: async () => client } };
			require('../src/database/postgres/sorted')(mod);
			return mod;
		}

		function makeClient(readAsync) {
			const client = {
				released: 0,
				query: () => ({ readAsync }),
				release() { this.released += 1; },
			};
			return client;
		}

		it('should release the client when reading the cursor fails', async () => {
			const client = makeClient(async () => {
				throw new Error('connection terminated');
			});
			const mod = load(client);
			await assert.rejects(
				mod.processSortedSet('key', async () => {}, {}),
				/connection terminated/
			);
			assert.strictEqual(client.released, 1);
		});

		it('should release the client once when the processor throws', async () => {
			const client = makeClient(async () => [{ value: 'a', score: '1' }]);
			const mod = load(client);
			await assert.rejects(
				mod.processSortedSet('key', async () => {
					throw new Error('processor failed');
				}, {}),
				/processor failed/
			);
			assert.strictEqual(client.released, 1);
		});

		it('should release the client once when the set is exhausted', async () => {
			let calls = 0;
			const client = makeClient(async () => (calls++ ? [] : [{ value: 'a', score: '1' }]));
			const mod = load(client);
			const seen = [];
			await mod.processSortedSet('key', async (rows) => { seen.push(...rows); }, {});
			assert.deepStrictEqual(seen, ['a']);
			assert.strictEqual(client.released, 1);
		});
	});
});
