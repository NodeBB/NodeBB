'use strict';

const assert = require('assert');

// Unit test with a fake pool: does not need a running database.
describe('postgres processSortedSet pooled client', () => {
	function load(client) {
		const mod = { pool: { connect: async () => client } };
		require('../../src/database/postgres/sorted')(mod);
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
