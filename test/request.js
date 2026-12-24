'use strict';

const assert = require('assert');
const http = require('http');
const db = require('./mocks/databasemock');
const request = require('../src/request');

describe('request', function () {
	it('should properly load spam data from stopforumspam api', async () => {
		const { response, body } = await request.get('https://api.stopforumspam.org/api?json&email=testing@xrumer.com', {
			headers: {
				'User-Agent': 'NodeBB Test Suite',
			},
		});
		assert.strictEqual(response.statusCode, 200);
		assert.strictEqual(body.success, 1);
		assert(body.email.appears > 0);
	});

	it('should reject a response whose Content-Length exceeds sizeLimit', async () => {
		const server = http.createServer((req, res) => {
			res.writeHead(200, {
				'content-type': 'application/octet-stream',
				'content-length': 1024 * 1024,
			});
			res.end(Buffer.alloc(1024 * 1024, 'x'));
		});
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			await assert.rejects(
				request.get(`http://127.0.0.1:${server.address().port}/`, { sizeLimit: 1024 }),
				/exceeds limit \(1024 bytes\)/
			);
		} finally {
			server.close();
		}
	});

	it('should abort a chunked response once sizeLimit is exceeded, without buffering it all', async () => {
		let written = 0;
		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'content-type': 'application/octet-stream' });
			const timer = setInterval(() => {
				written += 1024 * 1024;
				res.write(Buffer.alloc(1024 * 1024, 'x'));
			}, 10);
			res.on('close', () => clearInterval(timer));
		});
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			await assert.rejects(
				request.getBuffer(`http://127.0.0.1:${server.address().port}/`, { sizeLimit: 1024 * 1024 }),
				/Response size exceeded limit \(1048576 bytes\)/
			);
			// The download must stop near the limit, not after the full body
			assert(written < 4 * 1024 * 1024, `server wrote ${written} bytes before abort`);
		} finally {
			server.close();
		}
	});

	it('should return responses within sizeLimit', async () => {
		const server = http.createServer((req, res) => {
			res.writeHead(200, { 'content-type': 'application/json' });
			res.end(JSON.stringify({ ok: true }));
		});
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		try {
			const { body } = await request.get(`http://127.0.0.1:${server.address().port}/`, { sizeLimit: 1024 });
			assert.strictEqual(body.ok, true);
		} finally {
			server.close();
		}
	});
});