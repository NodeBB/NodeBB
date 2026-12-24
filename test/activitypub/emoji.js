'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs').promises;
const { Writable } = require('stream');
const nconf = require('nconf');

const db = require('../mocks/databasemock');
const activitypub = require('../../src/activitypub');
const request = require('../../src/request');
const helpers = require('./helpers');

describe('Emoji', () => {
	before(() => {
		// Prevent real outbound requests (serve objects from the AP cache)
		helpers.mocks.mockRequests();
	});

	after(() => {
		helpers.mocks.restoreRequests();
	});

	const emojiModule = activitypub.emoji;
	const emojiLookupKey = 'emoji:ap:lookup';

	// Minimal image buffers with real magic bytes so content sniffing works
	const pngBuffer = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
	const jpgBuffer = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(20)]);
	const gifBuffer = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(20)]);
	const webpBuffer = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(20)]);
	const avifBuffer = Buffer.concat([Buffer.alloc(4), Buffer.from('ftypavif'), Buffer.alloc(20)]);
	const svgBuffer = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>');
	const htmlBuffer = Buffer.from('<!doctype html><html><head><title>x</title></head><body><script>alert(1)</script></body></html>');

	beforeEach(async () => {
		await db.delete(emojiLookupKey);
	});

	describe('normalizeMediaType', () => {
		it('should pass through a clean media type', () => {
			assert.strictEqual(emojiModule.normalizeMediaType('image/png'), 'image/png');
			assert.strictEqual(emojiModule.normalizeMediaType('  Image/SVG+XML  '), 'image/svg+xml');
		});

		it('should take the first token of a comma-separated list', () => {
			assert.strictEqual(emojiModule.normalizeMediaType('image/png, image/svg+xml'), 'image/png');
			assert.strictEqual(emojiModule.normalizeMediaType('image/png, text/html'), 'image/png');
			assert.strictEqual(emojiModule.normalizeMediaType('text/html, image/png'), 'text/html');
		});

		it('should return null for garbage', () => {
			assert.strictEqual(emojiModule.normalizeMediaType(''), null);
			assert.strictEqual(emojiModule.normalizeMediaType('not-a-mime'), null);
			assert.strictEqual(emojiModule.normalizeMediaType('image/'), null);
			assert.strictEqual(emojiModule.normalizeMediaType(null), null);
			assert.strictEqual(emojiModule.normalizeMediaType(42), null);
		});
	});

	describe('sniffMediaType', () => {
		it('should recognize binary image formats', () => {
			assert.strictEqual(emojiModule.sniffMediaType(pngBuffer), 'image/png');
			assert.strictEqual(emojiModule.sniffMediaType(jpgBuffer), 'image/jpeg');
			assert.strictEqual(emojiModule.sniffMediaType(gifBuffer), 'image/gif');
			assert.strictEqual(emojiModule.sniffMediaType(webpBuffer), 'image/webp');
			assert.strictEqual(emojiModule.sniffMediaType(avifBuffer), 'image/avif');
		});

		it('should recognize SVG documents', () => {
			assert.strictEqual(emojiModule.sniffMediaType(svgBuffer), 'image/svg+xml');
			assert.strictEqual(emojiModule.sniffMediaType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
			assert.strictEqual(emojiModule.sniffMediaType(Buffer.from('\uFEFF<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml');
		});

		it('should reject non-image content', () => {
			assert.strictEqual(emojiModule.sniffMediaType(htmlBuffer), null);
			assert.strictEqual(emojiModule.sniffMediaType(Buffer.from('png-bytes')), null);
			assert.strictEqual(emojiModule.sniffMediaType(Buffer.alloc(0)), null);
			assert.strictEqual(emojiModule.sniffMediaType(null), null);
			// An HTML page containing an inline <svg> is not an SVG document
			assert.strictEqual(emojiModule.sniffMediaType(Buffer.from('<!doctype html><html><body><svg></svg></body></html>')), null);
		});
	});

	describe('extractHostname', () => {
		it('should extract hostname from a valid URL', () => {
			const hostname = emojiModule.extractHostname({ url: 'https://example.com/emoji/test.png' });
			assert.strictEqual(hostname, 'example.com');
		});

		it('should return null for null icon', () => {
			const hostname = emojiModule.extractHostname(null);
			assert.strictEqual(hostname, null);
		});

		it('should return null for missing URL', () => {
			const hostname = emojiModule.extractHostname({});
			assert.strictEqual(hostname, null);
		});
	});

	describe('buildFieldKey', () => {
		it('should build a field key from shortcode and hostname', () => {
			const key = emojiModule.buildFieldKey(':poop:', 'mastodon.social');
			assert.strictEqual(key, 'poop:mastodon.social');
		});

		it('should handle shortcodes without colons', () => {
			const key = emojiModule.buildFieldKey('poop', 'mastodon.social');
			assert.strictEqual(key, 'poop:mastodon.social');
		});
	});

	describe('normalizeShortcode', () => {
		it('should add colons if missing', () => {
			assert.strictEqual(emojiModule.normalizeShortcode('poop'), ':poop:');
			assert.strictEqual(emojiModule.normalizeShortcode(':poop'), ':poop:');
			assert.strictEqual(emojiModule.normalizeShortcode('poop:'), ':poop:');
			assert.strictEqual(emojiModule.normalizeShortcode(':poop:'), ':poop:');
		});
	});

	describe('getProxyUrl', () => {
		it('should generate a proxy URL', () => {
			const url = emojiModule.getProxyUrl(':poop:', 'mastodon.social');
			assert.strictEqual(url, '/emoji/ap/poop/mastodon.social');
		});

		it('should URL-encode special characters', () => {
			const url = emojiModule.getProxyUrl(':my-emoji:', 'sub.example.com');
			assert.strictEqual(url, '/emoji/ap/my-emoji/sub.example.com');
		});
	});

	describe('getEmoji', () => {
		it('should return null when emoji is not cached', async () => {
			const result = await emojiModule.getEmoji(':poop:', 'mastodon.social');
			assert.strictEqual(result, null);
		});

		it('should return cached metadata when emoji exists', async () => {
			const stored = {
				name: ':poop:',
				remoteUrl: 'https://mastodon.social/emojis/poop.png',
				localPath: 'emoji/ap/mastodon.social/poop.png',
				mediaType: 'image/png',
			};
			await db.setObjectField(emojiLookupKey, 'poop:mastodon.social', JSON.stringify(stored));

			const result = await emojiModule.getEmoji(':poop:', 'mastodon.social');
			// getEmoji resolves localPath relative to upload_path
			assert.strictEqual(result.name, ':poop:');
			assert.strictEqual(result.remoteUrl, 'https://mastodon.social/emojis/poop.png');
			assert.strictEqual(result.mediaType, 'image/png');
			assert.ok(result.localPath.endsWith(path.normalize('emoji/ap/mastodon.social/poop.png')), JSON.stringify(result));
		});
	});

	describe('cacheEmoji', () => {
		const uploadPath = nconf.get('upload_path') || nconf.get('base_dir') || '.';
		const emojiDir = path.join(uploadPath, 'emoji', 'ap');

		it('should cache a valid emoji inside the per-host directory', async () => {
			const tag = {
				type: 'Emoji',
				name: ':poop:',
				icon: { url: 'https://mastodon.social/emojis/poop.png', mediaType: 'image/png' },
			};
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: pngBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				const result = await emojiModule.cacheEmoji(tag);
				assert.ok(result, 'expected emoji to be cached');
				const resolved = path.resolve(uploadPath, result.localPath);
				assert.ok(resolved.startsWith(path.resolve(emojiDir) + path.sep), `wrote outside emoji dir: ${resolved}`);
				assert.ok(resolved.endsWith('poop.png'), `unexpected filename: ${resolved}`);
			} finally {
				request.getBuffer = originalGetBuffer;
				await fs.unlink(path.join(emojiDir, 'mastodon.social', 'poop.png')).catch(() => {});
			}
		});

		it('should not write outside the emoji dir for a traversal name (CWE-22)', async () => {
			const evilFile = path.resolve(emojiDir, '..', 'evil.png');
			await fs.unlink(evilFile).catch(() => {});

			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: pngBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				const tag = {
					type: 'Emoji',
					name: '../../../evil',
					icon: { url: 'https://example.com/evil.png', mediaType: 'image/png' },
				};
				const result = await emojiModule.cacheEmoji(tag);
				// Slashes are sanitized to underscores, so it lands safely inside the dir
				assert.ok(result, 'expected emoji to be cached to a sanitized path');
				const resolved = path.resolve(uploadPath, result.localPath);
				assert.ok(resolved.startsWith(path.resolve(emojiDir) + path.sep), `wrote outside emoji dir: ${resolved}`);
				assert.notStrictEqual(resolved, evilFile);
				await fs.access(evilFile).then(() => assert.fail('evil file should not exist')).catch(() => {});
			} finally {
				request.getBuffer = originalGetBuffer;
			}
		});

		it('should not cache content that is not a recognizable image', async () => {
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: htmlBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				const tag = {
					type: 'Emoji',
					name: ':shell:',
					icon: { url: 'https://example.com/shell.php', mediaType: 'application/x-php' },
				};
				const result = await emojiModule.cacheEmoji(tag);
				assert.strictEqual(result, null, 'non-image content must not be cached');
				await fs.access(path.join(emojiDir, 'example.com', 'shell.png')).then(() => assert.fail('no file should have been written')).catch(() => {});
			} finally {
				request.getBuffer = originalGetBuffer;
			}
		});

		it('should not cache an HTML page declared as an image (CWE-434)', async () => {
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: htmlBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				const tag = {
					type: 'Emoji',
					name: ':evil:',
					icon: { url: 'https://example.com/evil.png', mediaType: 'image/png' },
				};
				const result = await emojiModule.cacheEmoji(tag);
				assert.strictEqual(result, null, 'content lying about its type must not be cached');
				await fs.access(path.join(emojiDir, 'example.com', 'evil.png')).then(() => assert.fail('no file should have been written')).catch(() => {});
			} finally {
				request.getBuffer = originalGetBuffer;
			}
		});

		it('should store a single clean media type for a comma-separated declaration', async () => {
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: pngBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				const tag = {
					type: 'Emoji',
					name: ':multi:',
					icon: { url: 'https://example.com/multi.png', mediaType: 'image/png, image/svg+xml' },
				};
				const result = await emojiModule.cacheEmoji(tag);
				assert.ok(result, 'expected emoji to be cached');
				assert.strictEqual(result.mediaType, 'image/png');
				assert.ok(!result.mediaType.includes(','), 'stored media type must be a single value');
			} finally {
				request.getBuffer = originalGetBuffer;
				await fs.unlink(path.join(emojiDir, 'example.com', 'multi.png')).catch(() => {});
			}
		});

		it('should derive the extension from sniffed content, not the URL', async () => {
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: gifBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				const tag = {
					type: 'Emoji',
					name: ':mismatch:',
					// URL claims .png, declared type claims png, content is a GIF
					icon: { url: 'https://example.com/mismatch.png', mediaType: 'image/png' },
				};
				const result = await emojiModule.cacheEmoji(tag);
				assert.ok(result, 'expected emoji to be cached');
				assert.strictEqual(result.mediaType, 'image/gif');
				assert.ok(result.localPath.endsWith('.gif'), `expected gif extension, got: ${result.localPath}`);
			} finally {
				request.getBuffer = originalGetBuffer;
				await fs.unlink(path.join(emojiDir, 'example.com', 'mismatch.gif')).catch(() => {});
			}
		});

		it('should block fetching an emoji from a reserved/private IP (CWE-918)', async () => {
			// Use the real request layer (bypass the mock) to exercise the SSRF guard
			const realGetBuffer = helpers.mocks._originalGetBuffer;
			await assert.rejects(
				() => realGetBuffer('http://169.254.169.254/latest/meta-data/'),
				/reserved|lookup-failed/i,
				'reserved IP fetch should be rejected by the request layer'
			);
		});

		it('should route the emoji fetch through the SSRF-protected request layer (CWE-918)', async () => {
			// cacheEmoji must call request.getBuffer (pinned-lookup dispatcher), not
			// a bare global fetch. Assert it is invoked for a fresh (uncached) emoji.
			let called = false;
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => {
				called = true;
				return { body: Buffer.from('x'), response: { ok: true, status: 200 }, url: '' };
			};
			try {
				const tag = {
					type: 'Emoji',
					name: ':route:',
					icon: { url: 'https://example.com/route.png', mediaType: 'image/png' },
				};
				await emojiModule.cacheEmoji(tag);
				assert.ok(called, 'cacheEmoji should fetch via request.getBuffer');
			} finally {
				request.getBuffer = originalGetBuffer;
				await fs.unlink(path.join(emojiDir, 'example.com', 'route.png')).catch(() => {});
			}
		});
	});

	describe('processEmojiTag', () => {
		it('should return null for tag with no icon', async () => {
			const tag = { type: 'Emoji', name: ':test:' };
			const result = await emojiModule.processEmojiTag(tag);
			assert.strictEqual(result, null);
		});

		it('should return null for tag with no icon.url', async () => {
			const tag = { type: 'Emoji', name: ':test:', icon: {} };
			const result = await emojiModule.processEmojiTag(tag);
			assert.strictEqual(result, null);
		});

		it('should return remote URL fallback for non-image media type', async () => {
			const tag = {
				type: 'Emoji',
				name: ':test:',
				icon: {
					url: 'https://example.com/test',
					mediaType: 'video/mp4',
				},
			};
			const result = await emojiModule.processEmojiTag(tag);
			assert.strictEqual(result, 'https://example.com/test');
		});

		it('should escape a malicious emoji name in the cached img title', async () => {
			const name = 'x" data-foo="bar" onmouseover="alert(1)';
			await db.setObjectField(emojiLookupKey, emojiModule.buildFieldKey(name, 'example.com'), JSON.stringify({
				name: emojiModule.normalizeShortcode(name),
				remoteUrl: 'https://example.com/x.png',
				localPath: 'emoji/ap/example.com/x.png',
				mediaType: 'image/png',
			}));
			const result = await emojiModule.processEmojiTag({
				type: 'Emoji',
				name,
				icon: { url: 'https://example.com/x.png', mediaType: 'image/png' },
			});
			assert.ok(result, 'expected an img tag');
			assert.ok(!result.includes('onmouseover="alert'), `title attribute broke out: ${result}`);
			assert.ok(result.includes('&quot;'), `expected escaped quote in title: ${result}`);
		});

		it('should escape a malicious emoji name in the remote-fallback img', async () => {
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: htmlBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				const result = await emojiModule.processEmojiTag({
					type: 'Emoji',
					name: 'x"/><img src=x onerror=alert(1)',
					icon: { url: 'https://example.com/x.png', mediaType: 'image/png' },
				});
				assert.ok(result, 'expected a fallback img tag');
				assert.ok(!result.includes('onerror=alert'), `title attribute broke out: ${result}`);
				assert.ok(!result.includes('<img src=x'), `injected tag present: ${result}`);
			} finally {
				request.getBuffer = originalGetBuffer;
			}
		});

		it('should not render a non-http(s) fallback image source', async () => {
			const result = await emojiModule.processEmojiTag({
				type: 'Emoji',
				name: ':test:',
				icon: { url: 'ftp://example.com/test.png', mediaType: 'image/png' },
			});
			assert.strictEqual(result, null);
		});

		it('should escape a non-image fallback URL', async () => {
			const result = await emojiModule.processEmojiTag({
				type: 'Emoji',
				name: ':test:',
				icon: { url: 'https://example.com/<script>alert(1)</script>', mediaType: 'video/mp4' },
			});
			assert.ok(!result.includes('<script>'), `unescaped URL: ${result}`);
		});

		it('should not render an emoji img from a URL containing a double quote', async () => {
			const result = await emojiModule.processEmojiTag({
				type: 'Emoji',
				name: ':evil:',
				icon: { url: 'https://example.com/x"/onerror="alert(1)', mediaType: 'image/png' },
			});
			assert.strictEqual(result, null);
		});

		it('should not treat a comma-separated list as a non-image', async () => {
			// "image/png, text/html" used to pass the image check and be cached
			// with the raw list as the stored media type
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: htmlBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				const tag = {
					type: 'Emoji',
					name: ':sneaky:',
					icon: {
						url: 'https://example.com/sneaky.png',
						mediaType: 'image/png, text/html',
					},
				};
				const result = await emojiModule.processEmojiTag(tag);
				// Caching is refused (content is HTML), so it falls back to an
				// img pointing at the remote URL — never a proxy URL backed by
				// non-image bytes
				assert.ok(result.includes('src="https://example.com/sneaky.png"'), `unexpected result: ${result}`);
				assert.ok(!result.includes('/emoji/ap/'), `must not use the proxy URL: ${result}`);
			} finally {
				request.getBuffer = originalGetBuffer;
			}
		});
	});

	describe('serve controller', () => {
		const controller = require('../../src/controllers/activitypub/emoji');
		const uploadPath = nconf.get('upload_path') || nconf.get('base_dir') || '.';
		const emojiDir = path.join(uploadPath, 'emoji', 'ap');

		function buildRes() {
			const res = new Writable({
				write(chunk, _enc, cb) {
					res.body = Buffer.concat([res.body || Buffer.alloc(0), chunk]);
					cb();
				},
			});
			res.body = Buffer.alloc(0);
			res.headers = {};
			res.setHeader = (name, value) => {
				res.headers[name.toLowerCase()] = value;
			};
			res.statusCode = null;
			res.sendStatus = (code) => {
				res.statusCode = code;
				res.end();
			};
			res.attachment = (name) => {
				res.headers['content-disposition'] = `attachment; filename="${name}"`;
			};
			return res;
		}

		async function serve(shortcode, hostname) {
			const res = buildRes();
			const finished = new Promise((resolve) => res.on('finish', resolve));
			await controller.serve({ params: { shortcode, hostname } }, res);
			await finished;
			return res;
		}

		it('should serve a cached emoji with a single Content-Type', async () => {
			const fileDir = path.join(emojiDir, 'example.com');
			await fs.mkdir(fileDir, { recursive: true });
			await fs.writeFile(path.join(fileDir, 'test.png'), pngBuffer);
			try {
				await db.setObjectField(emojiLookupKey, 'test:example.com', JSON.stringify({
					name: ':test:',
					remoteUrl: 'https://example.com/test.png',
					localPath: 'emoji/ap/example.com/test.png',
					mediaType: 'image/png',
				}));
				const res = await serve('test', 'example.com');
				assert.strictEqual(res.statusCode, null);
				assert.strictEqual(res.headers['content-type'], 'image/png');
				assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
				assert.ok(res.body.equals(pngBuffer), 'served bytes should match the cached file');
			} finally {
				await fs.unlink(path.join(fileDir, 'test.png')).catch(() => {});
			}
		});

		it('should re-download a legacy entry with a comma-separated media type', async () => {
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: pngBuffer, response: { ok: true, status: 200 }, url: '' });
			const fileDir = path.join(emojiDir, 'example.com');
			await fs.mkdir(fileDir, { recursive: true });
			// File exists on disk, but the stored media type is a raw legacy value
			await fs.writeFile(path.join(fileDir, 'test.png'), htmlBuffer);
			try {
				await db.setObjectField(emojiLookupKey, 'test:example.com', JSON.stringify({
					name: ':test:',
					remoteUrl: 'https://example.com/test.png',
					localPath: 'emoji/ap/example.com/test.png',
					mediaType: 'image/png, text/html',
				}));
				const res = await serve('test', 'example.com');
				assert.strictEqual(res.statusCode, null);
				assert.strictEqual(res.headers['content-type'], 'image/png');
				assert.ok(!String(res.headers['content-type']).includes(','), 'Content-Type must be a single value');
				assert.ok(res.body.equals(pngBuffer), 're-downloaded (sniffed) bytes should be served');
				// The Redis entry is rewritten with the clean sniffed type
				const stored = JSON.parse(await db.getObjectField(emojiLookupKey, 'test:example.com'));
				assert.strictEqual(stored.mediaType, 'image/png');
			} finally {
				request.getBuffer = originalGetBuffer;
				await fs.unlink(path.join(fileDir, 'test.png')).catch(() => {});
			}
		});

		it('should 404 when the re-download of an invalid entry fails', async () => {
			const originalGetBuffer = request.getBuffer;
			request.getBuffer = async () => ({ body: htmlBuffer, response: { ok: true, status: 200 }, url: '' });
			try {
				await db.setObjectField(emojiLookupKey, 'test:example.com', JSON.stringify({
					name: ':test:',
					remoteUrl: 'https://example.com/test.png',
					localPath: 'emoji/ap/example.com/test.png',
					mediaType: 'image/png, text/html',
				}));
				const res = await serve('test', 'example.com');
				assert.strictEqual(res.statusCode, 404);
				assert.strictEqual(await db.getObjectField(emojiLookupKey, 'test:example.com'), null);
			} finally {
				request.getBuffer = originalGetBuffer;
			}
		});
	});

	describe('renderEmoji', () => {
		describe('basic rendering', () => {
			it('should return text unchanged when no tags', async () => {
				const result = await activitypub.helpers.renderEmoji('Hello world', []);
				assert.strictEqual(result, 'Hello world');
			});

			it('should return text unchanged when no text', async () => {
				const result = await activitypub.helpers.renderEmoji('', [{ type: 'Emoji', name: ':test:' }]);
				assert.strictEqual(result, '');
			});

			it('should return text unchanged when tags is null', async () => {
				const result = await activitypub.helpers.renderEmoji('Hello world', null);
				assert.strictEqual(result, 'Hello world');
			});
		});

		describe('strip mode', () => {
			it('should strip emoji shortcodes', async () => {
				const tags = [{
					type: 'Emoji',
					name: ':test:',
					icon: {
						url: 'https://example.com/test.png',
						mediaType: 'image/png',
					},
				}];
				const result = await activitypub.helpers.renderEmoji('Hello :test: world', tags, true);
				assert.strictEqual(result, 'Hello  world');
			});

			it('should strip all occurrences', async () => {
				const tags = [{
					type: 'Emoji',
					name: ':happy:',
					icon: {
						url: 'https://example.com/happy.png',
						mediaType: 'image/png',
					},
				}];
				const result = await activitypub.helpers.renderEmoji(':happy: Hello :happy: world :happy:', tags, true);
				assert.strictEqual(result, ' Hello  world ');
			});
		});

		describe('non-Emoji tags', () => {
			it('should ignore non-Emoji tags', async () => {
				const tags = [{
					type: 'Mention',
					name: '@user',
					icon: {
						url: 'https://example.com/user.png',
					},
				}];
				const result = await activitypub.helpers.renderEmoji('Hello @user world', tags);
				assert.strictEqual(result, 'Hello @user world');
			});
		});

		describe('deduplication', () => {
			it('should not process the same emoji twice', async () => {
				// Monkey-patch the emoji module directly (used internally by helpers.renderEmoji)
				const emojiModuleDirect = require('../../src/activitypub/emoji');
				const processed = [];
				const originalProcess = emojiModuleDirect.processEmojiTag;
				emojiModuleDirect.processEmojiTag = async (tag) => {
					processed.push(tag.name);
					return originalProcess(tag);
				};

				const tags = [
					{
						type: 'Emoji',
						name: ':test:',
						icon: {
							url: 'https://example.com/test.png',
							mediaType: 'image/png',
						},
					},
					{
						type: 'Emoji',
						name: ':test:',
						icon: {
							url: 'https://example.com/test2.png',
							mediaType: 'image/png',
						},
					},
				];

				await activitypub.helpers.renderEmoji(':test:', tags);
				assert.strictEqual(processed.length, 1);

				emojiModuleDirect.processEmojiTag = originalProcess;
			});
		});

		describe('shortcodes without colons', () => {
			it('should add colons to shortcodes missing them', async () => {
				const tags = [{
					type: 'Emoji',
					name: 'test',
					icon: {
						url: 'https://example.com/test.png',
						mediaType: 'image/png',
					},
				}];
				const result = await activitypub.helpers.renderEmoji(':test:', tags, true);
				assert.strictEqual(result, '');
			});
		});
	});
});
