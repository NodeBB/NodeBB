'use strict';

const path = require('path');
const nconf = require('nconf');
const crypto = require('crypto');

const db = require('../database');
const posts = require('../posts');
const file = require('../file');
const batch = require('../batch');

const md5 = filename => crypto.createHash('md5').update(filename).digest('hex');

const upload_path = nconf.get('upload_path');

const _getFullPath = relativePath => path.join(upload_path, relativePath);

// user uploads-specific canonicalization
const _canonicalizeFilesPath = function (filePath) {
	if (typeof filePath !== 'string' || filePath.includes('://')) {
		return null;
	}
	const canonical = file.canonicalizePath(filePath);
	return canonical.startsWith('/files/') ? canonical : null;
};

const _validatePath = async (relativePaths) => {
	if (typeof relativePaths === 'string') {
		relativePaths = [relativePaths];
	} else if (!Array.isArray(relativePaths)) {
		throw new Error(`[[error:wrong-parameter-type, relativePaths, ${typeof relativePaths}, array]]`);
	}

	const canonicalPaths = relativePaths.map(_canonicalizeFilesPath);
	if (canonicalPaths.some(p => !p)) {
		throw new Error('[[error:invalid-path]]');
	}
	const filesPath = path.join(upload_path, 'files');
	const fullPaths = canonicalPaths.map(_getFullPath);
	const exists = await Promise.all(fullPaths.map(file.exists));

	const insideFiles = fullPaths.every(fullPath =>
		fullPath !== filesPath && file.isPathInside(filesPath, fullPath));
	if (!insideFiles || !exists.every(Boolean)) {
		throw new Error('[[error:invalid-path]]');
	}
	return canonicalPaths;
};

module.exports = function (User) {
	User.associateUpload = async (uid, relativePath) => {
		const [canonicalPath] = await _validatePath(relativePath);
		await Promise.all([
			db.sortedSetAdd(`uid:${uid}:uploads`, Date.now(), canonicalPath),
			db.setObjectField(`upload:${md5(canonicalPath)}`, 'uid', uid),
		]);
	};

	User.deleteUpload = async function (callerUid, uid, uploadNames) {
		if (typeof uploadNames === 'string') {
			uploadNames = [uploadNames];
		} else if (!Array.isArray(uploadNames)) {
			throw new Error(`[[error:wrong-parameter-type, uploadNames, ${typeof uploadNames}, array]]`);
		}

		uploadNames = await _validatePath(uploadNames);

		const [isUsersUpload, isAdminOrGlobalMod] = await Promise.all([
			db.isSortedSetMembers(`uid:${callerUid}:uploads`, uploadNames),
			User.isAdminOrGlobalMod(callerUid),
		]);
		if (!isAdminOrGlobalMod && !isUsersUpload.every(Boolean)) {
			throw new Error('[[error:no-privileges]]');
		}

		await batch.processArray(uploadNames, async (uploadNames) => {
			const fullPaths = uploadNames.map(path => _getFullPath(path));

			await Promise.all(fullPaths.map(async (fullPath, idx) => {
				await Promise.all([
					file.delete(fullPath),
					file.delete(file.appendToFileName(fullPath, '-resized')),
					db.sortedSetRemove(`uid:${uid}:uploads`, uploadNames[idx]),
					db.delete(`upload:${md5(uploadNames[idx])}`),
				]);
			}));

			// Dissociate the upload from pids, if any
			const pids = await db.getSortedSetsMembers(uploadNames.map(relativePath => `upload:${md5(relativePath)}:pids`));
			await Promise.all(pids.map(async (pids, idx) => Promise.all(
				pids.map(async pid => posts.uploads.dissociate(pid, uploadNames[idx]))
			)));
		}, { batch: 50 });
	};

	User.deleteAllUploads = async function (uid) {
		const uploadNames = await db.getSortedSetRange(`uid:${uid}:uploads`, 0, -1);
		if (!uploadNames.length) {
			return;
		}
		await batch.processArray(uploadNames, async (batchUploads) => {
			const filesPath = path.join(upload_path, 'files');
			const validUploads = batchUploads.map(_canonicalizeFilesPath).filter(uploadName =>
				uploadName && file.isPathInside(filesPath, _getFullPath(uploadName)));
			await Promise.all(validUploads.map(async (uploadName) => {
				const fullPath = _getFullPath(uploadName);
				await Promise.all([
					file.delete(fullPath),
					file.delete(file.appendToFileName(fullPath, '-resized')),
					db.delete(`upload:${md5(uploadName)}`),
					db.delete(`upload:${md5(uploadName)}:pids`),
				]);
			}));
			await db.sortedSetRemove(`uid:${uid}:uploads`, batchUploads);
		}, { batch: 50 });
	};

	User.collateUploads = async function (uid, archive) {
		await batch.processSortedSet(`uid:${uid}:uploads`, (files, next) => {
			files.forEach((file) => {
				archive.file(_getFullPath(file), {
					name: path.basename(file),
				});
			});

			setImmediate(next);
		}, { batch: 100 });
	};
};
