'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const nconf = require('nconf');
const db = require('../mocks/databasemock');

const user = require('../../src/user');
const topics = require('../../src/topics');
const categories = require('../../src/categories');
const file = require('../../src/file');
const utils = require('../../src/utils');

const md5 = filename => crypto.createHash('md5').update(filename).digest('hex');

describe('uploads.js', () => {
	describe('.associateUpload()', () => {
		let uid;
		let relativePath;

		beforeEach(async () => {
			uid = await user.create({
				username: utils.generateUUID(),
				password: utils.generateUUID(),
				gdpr_consent: 1,
			});
			relativePath = `/files/${utils.generateUUID()}`;

			fs.closeSync(fs.openSync(path.join(nconf.get('upload_path'), relativePath), 'w'));
		});

		it('should associate an uploaded file to a user', async () => {
			await user.associateUpload(uid, relativePath);
			const uploads = await db.getSortedSetMembers(`uid:${uid}:uploads`);
			const uploadObj = await db.getObject(`upload:${md5(relativePath)}`);

			assert.strictEqual(uploads.length, 1);
			assert.deepStrictEqual(uploads, [relativePath]);
			assert.strictEqual(parseInt(uploadObj.uid, 10), uid);
		});

		it('should throw an error if the path is invalid', async () => {
			try {
				await user.associateUpload(uid, `${relativePath}suffix`);
			} catch (e) {
				assert(e);
				assert.strictEqual(e.message, '[[error:invalid-path]]');
			}

			const uploads = await db.getSortedSetMembers(`uid:${uid}:uploads`);

			assert.strictEqual(uploads.length, 0);
			assert.deepStrictEqual(uploads, []);
		});

		it('should guard against path traversal', async () => {
			try {
				await user.associateUpload(uid, `../../config.json`);
			} catch (e) {
				assert(e);
				assert.strictEqual(e.message, '[[error:invalid-path]]');
			}

			const uploads = await db.getSortedSetMembers(`uid:${uid}:uploads`);

			assert.strictEqual(uploads.length, 0);
			assert.deepStrictEqual(uploads, []);
		});

		it('should reject paths outside /files (profile, system, traversal variants)', async () => {
			const systemPath = `/system/${utils.generateUUID()}.txt`;
			fs.mkdirSync(path.join(nconf.get('upload_path'), 'system'), { recursive: true });
			fs.closeSync(fs.openSync(path.join(nconf.get('upload_path'), systemPath), 'w'));
			try {
				for (const candidate of [systemPath, `/files/../${systemPath.slice(1)}`, `//files/../${systemPath.slice(1)}`]) {
					// eslint-disable-next-line no-await-in-loop
					await assert.rejects(() => user.associateUpload(uid, candidate), /invalid-path/);
				}
			} finally {
				await file.delete(path.join(nconf.get('upload_path'), systemPath));
			}
			assert.strictEqual((await db.getSortedSetMembers(`uid:${uid}:uploads`)).length, 0);
		});

		it('should canonicalize variant spellings of /files paths', async () => {
			await user.associateUpload(uid, `//files/./${path.basename(relativePath)}`);
			assert.deepStrictEqual(await db.getSortedSetMembers(`uid:${uid}:uploads`), [relativePath]);
			assert.strictEqual(parseInt((await db.getObject(`upload:${md5(relativePath)}`)).uid, 10), uid);
		});
	});

	describe('.deleteAllUploads()', () => {
		let uid;
		let relativePath;

		beforeEach(async () => {
			uid = await user.create({
				username: utils.generateUUID(),
				password: utils.generateUUID(),
				gdpr_consent: 1,
			});
			relativePath = `/files/${utils.generateUUID()}`;

			fs.closeSync(fs.openSync(path.join(nconf.get('upload_path'), relativePath), 'w'));
			await user.associateUpload(uid, relativePath);
		});

		it('should delete the file and its index entries', async () => {
			await user.deleteAllUploads(uid);

			assert.strictEqual(await file.exists(path.join(nconf.get('upload_path'), relativePath)), false);
			assert.deepStrictEqual(await db.getSortedSetMembers(`uid:${uid}:uploads`), []);
			assert.strictEqual(await db.exists(`upload:${md5(relativePath)}`), false);
		});

		it('should not throw when the file is already gone', async () => {
			await file.delete(path.join(nconf.get('upload_path'), relativePath));

			await user.deleteAllUploads(uid);

			assert.deepStrictEqual(await db.getSortedSetMembers(`uid:${uid}:uploads`), []);
		});

		it('should not follow paths outside the upload root', async () => {
			await db.sortedSetAdd(`uid:${uid}:uploads`, Date.now(), '../../config.json');

			await user.deleteAllUploads(uid);

			assert.strictEqual(await file.exists(path.resolve(nconf.get('upload_path'), '../../config.json')), true);
			assert.deepStrictEqual(await db.getSortedSetMembers(`uid:${uid}:uploads`), []);
		});

		it('should not delete non-/files files polluting the uploads zset', async () => {
			const profilePath = `/profile/uid-${uid}/${utils.generateUUID()}.png`;
			fs.mkdirSync(path.join(nconf.get('upload_path'), `profile/uid-${uid}`), { recursive: true });
			fs.closeSync(fs.openSync(path.join(nconf.get('upload_path'), profilePath), 'w'));
			await db.sortedSetAdd(`uid:${uid}:uploads`, Date.now(), profilePath);
			try {
				await user.deleteAllUploads(uid);
				assert.strictEqual(await file.exists(path.join(nconf.get('upload_path'), profilePath)), true);
			} finally {
				await file.delete(path.join(nconf.get('upload_path'), profilePath));
			}
			assert.deepStrictEqual(await db.getSortedSetMembers(`uid:${uid}:uploads`), []);
		});

		it('should be a no-op for a user with no uploads', async () => {
			const otherUid = await user.create({
				username: utils.generateUUID(),
				password: utils.generateUUID(),
				gdpr_consent: 1,
			});

			await user.deleteAllUploads(otherUid);
		});
	});

	describe('.deleteUpload', () => {
		let uid;
		let relativePath;

		beforeEach(async () => {
			uid = await user.create({
				username: utils.generateUUID(),
				password: utils.generateUUID(),
				gdpr_consent: 1,
			});
			relativePath = `/files/${utils.generateUUID()}`;

			fs.closeSync(fs.openSync(path.join(nconf.get('upload_path'), relativePath), 'w'));
			await user.associateUpload(uid, relativePath);
		});

		it('should remove the upload from the user\'s uploads zset', async () => {
			await user.deleteUpload(uid, uid, relativePath);

			const uploads = await db.getSortedSetMembers(`uid:${uid}:uploads`);
			assert.deepStrictEqual(uploads, []);
		});

		it('should delete the file from disk', async () => {
			let exists = await file.exists(`${nconf.get('upload_path')}/${relativePath}`);
			assert.strictEqual(exists, true);

			await user.deleteUpload(uid, uid, relativePath);

			exists = await file.exists(`${nconf.get('upload_path')}/${relativePath}`);
			assert.strictEqual(exists, false);
		});

		it('should clean up references to it from the database', async () => {
			const hash = md5(relativePath);
			let exists = await db.exists(`upload:${hash}`);
			assert.strictEqual(exists, true);

			await user.deleteUpload(uid, uid, relativePath);
			exists = await db.exists(`upload:${hash}`);
			assert.strictEqual(exists, false);
		});

		it('should accept multiple paths', async () => {
			const secondPath = `/files/${utils.generateUUID()}`;
			fs.closeSync(fs.openSync(path.join(nconf.get('upload_path'), secondPath), 'w'));
			await user.associateUpload(uid, secondPath);

			assert.strictEqual(await db.sortedSetCard(`uid:${uid}:uploads`), 2);

			await user.deleteUpload(uid, uid, [relativePath, secondPath]);

			assert.strictEqual(await db.sortedSetCard(`uid:${uid}:uploads`), 0);
			assert.deepStrictEqual(await db.getSortedSetMembers(`uid:${uid}:uploads`), []);
		});

		it('should throw an error on a non-existant file', async () => {
			try {
				await user.deleteUpload(uid, uid, `${relativePath}asdbkas`);
			} catch (e) {
				assert(e);
				assert.strictEqual(e.message, '[[error:invalid-path]]');
			}
		});

		it('should guard against path traversal', async () => {
			assert.strictEqual(await file.exists(path.resolve(nconf.get('upload_path'), '../../config.json')), true);

			try {
				await user.deleteUpload(uid, uid, `../../config.json`);
			} catch (e) {
				assert(e);
				assert.strictEqual(e.message, '[[error:invalid-path]]');
			}
		});

		it('should not delete a non-/files file via a traversal variant present in the uploads zset', async () => {
			const systemPath = `/system/${utils.generateUUID()}.txt`;
			fs.mkdirSync(path.join(nconf.get('upload_path'), 'system'), { recursive: true });
			fs.closeSync(fs.openSync(path.join(nconf.get('upload_path'), systemPath), 'w'));
			// Even if a polluted zset entry spells the target as a
			// /files traversal, deletion must be canonicalized and
			// rejected rather than resolving outside /files.
			await db.sortedSetAdd(`uid:${uid}:uploads`, Date.now(), `/files/../${systemPath.slice(1)}`);
			try {
				await assert.rejects(() => user.deleteUpload(uid, uid, `/files/../${systemPath.slice(1)}`), /invalid-path/);
				assert.strictEqual(await file.exists(path.join(nconf.get('upload_path'), systemPath)), true);
			} finally {
				await file.delete(path.join(nconf.get('upload_path'), systemPath));
			}
		});

		it('should accept canonical variant spellings of an owned /files upload', async () => {
			await user.deleteUpload(uid, uid, `/files/./${path.basename(relativePath)}`);
			assert.strictEqual(await file.exists(path.join(nconf.get('upload_path'), relativePath)), false);
			assert.deepStrictEqual(await db.getSortedSetMembers(`uid:${uid}:uploads`), []);
		});

		it('should remove the post association as well, if present', async () => {
			const { cid } = await categories.create({ name: utils.generateUUID() });
			const { postData } = await topics.post({
				uid,
				cid,
				title: utils.generateUUID(),
				content: `[an upload](/assets/uploads${relativePath})`,
			});

			assert.deepStrictEqual(await db.getSortedSetMembers(`upload:${md5(relativePath)}:pids`), [postData.pid.toString()]);

			await user.deleteUpload(uid, uid, relativePath);

			assert.strictEqual(await db.exists(`upload:${md5(relativePath)}:pids`), false);
		});
	});
});
