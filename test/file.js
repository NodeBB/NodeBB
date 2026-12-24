'use strict';

const db = require('./mocks/databasemock');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const nconf = require('nconf');

const utils = require('../src/utils');
const file = require('../src/file');

describe('file', () => {
	const filename = `${utils.generateUUID()}.png`;
	const folder = 'files';
	const uploadPath = path.join(nconf.get('upload_path'), folder, filename);
	const tempPath = path.join(__dirname, './files/test.png');

	afterEach((done) => {
		fs.unlink(uploadPath, () => {
			done();
		});
	});

	describe('copyFile', () => {
		it('should copy a file', (done) => {
			fs.copyFile(tempPath, uploadPath, (err) => {
				assert.ifError(err);

				assert(file.existsSync(uploadPath));

				const srcContent = fs.readFileSync(tempPath, 'utf8');
				const destContent = fs.readFileSync(uploadPath, 'utf8');

				assert.strictEqual(srcContent, destContent);
				done();
			});
		});

		it('should override an existing file', (done) => {
			fs.writeFileSync(uploadPath, 'hsdkjhgkjsfhkgj');

			fs.copyFile(tempPath, uploadPath, (err) => {
				assert.ifError(err);

				assert(file.existsSync(uploadPath));

				const srcContent = fs.readFileSync(tempPath, 'utf8');
				const destContent = fs.readFileSync(uploadPath, 'utf8');

				assert.strictEqual(srcContent, destContent);
				done();
			});
		});

		it('should error if source file does not exist', (done) => {
			fs.copyFile(`${tempPath}0000000000`, uploadPath, (err) => {
				assert(err);
				assert.strictEqual(err.code, 'ENOENT');

				done();
			});
		});

		it('should error if existing file is read only', (done) => {
			fs.writeFileSync(uploadPath, 'hsdkjhgkjsfhkgj');
			fs.chmodSync(uploadPath, '444');

			fs.copyFile(tempPath, uploadPath, (err) => {
				assert(err);
				assert(err.code === 'EPERM' || err.code === 'EACCES');

				done();
			});
		});
	});

	describe('saveFileToLocal', () => {
		it('should work', (done) => {
			file.saveFileToLocal(filename, folder, tempPath, (err) => {
				assert.ifError(err);

				assert(file.existsSync(uploadPath));

				const oldFile = fs.readFileSync(tempPath, 'utf8');
				const newFile = fs.readFileSync(uploadPath, 'utf8');
				assert.strictEqual(oldFile, newFile);

				done();
			});
		});

		it('should error if source does not exist', (done) => {
			file.saveFileToLocal(filename, folder, `${tempPath}000000000`, (err) => {
				assert(err);
				assert.strictEqual(err.code, 'ENOENT');

				done();
			});
		});

		it('should error if folder is relative', (done) => {
			file.saveFileToLocal(filename, '../../text', `${tempPath}000000000`, (err) => {
				assert(err);
				assert.strictEqual(err.message, '[[error:invalid-path]]');
				done();
			});
		});
	});

	describe('sanitizeXml', () => {
		async function sanitizeXmlContent(xml) {
			const tempPath = path.join(os.tmpdir(), `${utils.generateUUID()}.xml`);
			fs.writeFileSync(tempPath, xml);

			const result = await file.saveFileToLocal(`${utils.generateUUID()}.xml`, folder, tempPath, { unique: true });
			const clean = fs.readFileSync(result.path, 'utf8');

			await file.delete(tempPath);
			await file.delete(result.path);
			return clean;
		}

		it('should strip dangerous elements regardless of case', async () => {
			const clean = await sanitizeXmlContent(
				'<x xmlns:xlink="http://www.w3.org/1999/xlink">' +
				'<foreignObject width="100" height="100"><body><script>alert(1)</script></body></foreignObject>' +
				'<feImage xlink:HREF="https://example.com/a.png"/>' +
				'<SCRIPT>alert(2)</SCRIPT>' +
			'</x>'
			);

			assert(!clean.toLowerCase().includes('foreignobject'), 'foreignObject should be removed');
			assert(!clean.toLowerCase().includes('feimage'), 'feImage should be removed');
			assert(!clean.toLowerCase().includes('<script'), 'script should be removed');
			assert(!clean.includes('alert(1)'), 'foreignObject content should be removed');
			assert(!clean.includes('alert(2)'), 'script content should be removed');
		});

		it('should strip event handler attributes regardless of case', async () => {
			const clean = await sanitizeXmlContent(
				'<x>' +
				'<image onLoad="alert(1)" ONLOAD="alert(2)" onClick="alert(3)" onload="alert(4)"/>' +
			'</x>'
			);

			assert(!clean.includes('alert(1)'), 'onLoad should be removed');
			assert(!clean.includes('alert(2)'), 'ONLOAD should be removed');
			assert(!clean.includes('alert(3)'), 'onClick should be removed');
			assert(!clean.includes('alert(4)'), 'onload should be removed');
		});

		it('should strip scriptable URIs in href/src/data attributes regardless of case', async () => {
			const clean = await sanitizeXmlContent(
				'<x xmlns:xlink="http://www.w3.org/1999/xlink">' +
				'<image xlink:HREF="javascript:alert(1)"/>' +
				'<image xlink:href="JaVaScRiPt:alert(2)"/>' +
				'<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgzKTwvc2NyaXB0Pg==">x</a>' +
				'<a xlink:HREF="data:application/xhtml+xml;base64,PHNjcmlwdD5hbGVydCg1KTwvc2NyaXB0Pg==">x</a>' +
				'<image data="data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoNik+PC9zdmc+"/>' +
			'</x>'
			);

			assert(!clean.includes('javascript:'), 'javascript: URIs should be removed');
			assert(!clean.includes('alert(1)') && !clean.includes('alert(2)'), 'javascript: alert payloads should be removed');
			assert(!clean.includes('data:text/html'), 'data:text/html URIs should be removed');
			assert(!clean.includes('alert(3)'), 'data:text/html alert payload should be removed');
			assert(!clean.includes('data:application/xhtml+xml'), 'data:application/xhtml+xml URIs should be removed');
			assert(!clean.includes('data:image/svg+xml'), 'data:image/svg+xml URIs should be removed');
			assert(!clean.includes('alert(5)') && !clean.includes('alert(6)'), 'data URI alert payloads should be removed');
		});

		it('should keep safe elements and attributes', async () => {
			const clean = await sanitizeXmlContent(
				'<x xmlns:xlink="http://www.w3.org/1999/xlink">' +
				'<rect width="100" height="50" fill="#fff"/>' +
				'<image xlink:href="https://example.com/a.png"/>' +
				'<image data="data:image/png;base64,iVBORw0KGgo="/>' +
			'</x>'
			);

			assert(clean.includes('<rect'), 'safe element should survive');
			assert(clean.includes('width="100"'), 'safe attributes should survive');
			assert(clean.includes('https://example.com/a.png'), 'safe http href should survive');
			assert(clean.includes('data:image/png;base64,'), 'safe data:image/png URI should survive');
		});

		it('should reject files with a doctype or entity declaration', async () => {
			const tempPath = path.join(os.tmpdir(), `${utils.generateUUID()}.xml`);
			fs.writeFileSync(tempPath, '<!DOCTYPE x [<!ENTITY e "x">]><x/>');
			await assert.rejects(
				file.saveFileToLocal(`${utils.generateUUID()}.xml`, folder, tempPath, { unique: true }),
				{ message: 'DTD not allowed' }
			);
			await file.delete(tempPath);
		});
	});

	it('should walk directory', (done) => {
		file.walk(__dirname, (err, data) => {
			assert.ifError(err);
			assert(Array.isArray(data));
			done();
		});
	});

	it('should convert mime type to extension', (done) => {
		assert.equal(file.typeToExtension('image/png'), '.png');
		assert.equal(file.typeToExtension(''), '');
		done();
	});

	describe('file.canonicalizePath', () => {
		it('should normalize variant spellings to a single leading-slash form', () => {
			const cases = {
				'/files/test.png': '/files/test.png',
				'files/test.png': '/files/test.png',
				'//files/test.png': '/files/test.png',
				'/files/./test.png': '/files/test.png',
				'/files/../files/test.png': '/files/test.png',
				'files\\test.png': '/files/test.png',
				'/files/../system/favicon.ico': '/system/favicon.ico',
			};
			for (const [input, expected] of Object.entries(cases)) {
				assert.strictEqual(file.canonicalizePath(input), expected, input);
			}
		});

		it('should return non-string inputs unchanged', () => {
			assert.strictEqual(file.canonicalizePath(42), 42);
			assert.strictEqual(file.canonicalizePath(null), null);
			assert.strictEqual(file.canonicalizePath(undefined), undefined);
		});
	});

	describe('file.isPathInside', () => {
		const uploadPath = nconf.get('upload_path');

		it('should return true for valid paths inside the base directory', () => {
			const validPaths = [
				// Standard absolute paths
				path.join(uploadPath, 'test.png'),
				path.join(uploadPath, 'files/test.png'),

				// Standard relative paths
				'test.png',
				'files/test.png',

				// Current directory edge cases
				'',
				'.',

				// Paths with redundant dot-segments that still resolve inside
				'files/../test.png',
				path.join(uploadPath, 'files/../test.png'),
			];

			for (const p of validPaths) {
				assert.strictEqual(file.isPathInside(uploadPath, p), true, `Failed on valid path: ${p}`);
			}
		});

		it('should return false for traversal attempts and paths outside the base directory', () => {
			const invalidPaths = [
				// The Sibling Directory Bypass
				'../uploads-secret',
				'../uploads-secret/test.png',
				`${uploadPath}-secret`,

				// Standard Path Traversal
				'../',
				'..',
				'../../etc/passwd',

				// Sneaky Traversal (redundant slashes)
				'..//..//etc/passwd',
				'files/../../etc/passwd',

				// Absolute Path Injection (escaping the base entirely)
				'/etc/passwd',
				'/root/secret.txt',

				// Absolute path guaranteed to work on current OS (Windows/Linux)
				path.resolve('/etc/passwd'),
			];

			for (const p of invalidPaths) {
				assert.strictEqual(file.isPathInside(uploadPath, p), false, `Failed on invalid path: ${p}`);
			}
		});
	});
});
