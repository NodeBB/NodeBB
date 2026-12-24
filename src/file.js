'use strict';

const fs = require('fs');
const nconf = require('nconf');
const path = require('path');
const winston = require('winston');
const { mkdirp } = require('mkdirp');
const mime = require('mime').default;
const graceful = require('graceful-fs');
const sanitizeHtml = require('sanitize-html');
const { DOMParser, XMLSerializer } = require('@xmldom/xmldom');

const slugify = require('./slugify');

graceful.gracefulify(fs);

const file = module.exports;

file.saveFileToLocal = async function (filename, folder, tempPath, { unique = false } = {}) {
	/*
	 * remarkable doesn't allow spaces in hyperlinks, once that's fixed, remove this.
	 */
	const slugified = filename.split('.').map(name => slugify(name)).join('.');
	filename = file.stripResized(slugified);
	let uploadPath = path.join(nconf.get('upload_path'), folder, filename);
	if (!file.isPathInside(nconf.get('upload_path'), uploadPath)) {
		throw new Error('[[error:invalid-path]]');
	}

	await mkdirp(path.dirname(uploadPath));
	const extension = path.extname(filename).toLowerCase();
	if (extension === '.svg') {
		await sanitizeSvg(tempPath);
	} else if (extension === '.xml') {
		await sanitizeXml(tempPath);
	}
	// avoid overwriting the original file when stripResized() changes the filename.
	const preventOverwrite = unique || filename !== slugified;
	if (preventOverwrite) {
		uploadPath = await copyFileWithUniqueName(tempPath, uploadPath);
		filename = path.basename(uploadPath);
	} else {
		await fs.promises.copyFile(tempPath, uploadPath);
	}

	winston.verbose(`Saved file ${filename} to : ${uploadPath}`);
	return {
		url: `/assets/uploads/${folder ? `${folder}/` : ''}${filename}`,
		path: uploadPath,
	};
};

async function copyFileWithUniqueName(sourcePath, destinationPath) {
	const ext = path.extname(destinationPath);
	const base = path.basename(destinationPath, ext);
	const dir = path.dirname(destinationPath);

	let counter = 0;

	/* eslint-disable no-await-in-loop */
	for (;;) {
		try {
			await fs.promises.copyFile(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
			return destinationPath;
		} catch (err) {
			// Windows reports EPERM instead of EEXIST for exclusive creates
			const collision = err.code === 'EEXIST' ||
				(err.code === 'EPERM' && await file.exists(destinationPath).catch(() => false));

			if (!collision || counter >= 100) {
				throw err;
			}

			counter += 1;
			destinationPath = path.join(dir, `${base}-${counter}${ext}`);
		}
	}
	/* eslint-enable no-await-in-loop */
}

file.isPathInside = function (base, targetPath) {
	const resolvedBase = path.resolve(base);
	const resolvedTarget = path.resolve(base, targetPath);
	return resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + path.sep);
};

// Normalizes a relative upload path to its canonical form (e.g.
// `//files/x`, `/files/./x`, `files\\x` all become `/files/x`).
// Non-string inputs are returned unchanged.
file.canonicalizePath = function (filePath) {
	if (typeof filePath !== 'string') {
		return filePath;
	}
	let normalized = path.posix.normalize(filePath.replace(/\\/g, '/'));
	// Collapse duplicate leading slashes (posix.normalize preserves a leading '//')
	normalized = '/' + normalized.replace(/^\/+/, '');
	return normalized;
};

file.base64ToLocal = async function (imageData, uploadPath) {
	const buffer = Buffer.from(imageData.slice(imageData.indexOf('base64') + 7), 'base64');
	uploadPath = path.join(nconf.get('upload_path'), uploadPath);

	await fs.promises.writeFile(uploadPath, buffer, {
		encoding: 'base64',
	});
	return uploadPath;
};

// https://stackoverflow.com/a/31205878/583363
file.appendToFileName = function (filename, string) {
	const dotIndex = filename.lastIndexOf('.');
	if (dotIndex === -1) {
		return filename + string;
	}
	return filename.substring(0, dotIndex) + string + filename.substring(dotIndex);
};

file.stripResized = function (filename) {
	const raw = String(filename || 'upload');
	const extension = path.extname(raw) || '';
	const basename = raw.slice(0, raw.length - extension.length);
	const stripped = basename.split('-resized').join('') || 'upload';
	return `${stripped}${extension}`;
};

file.allowedExtensions = function () {
	return parseExtensions(require('./meta').config.allowedFileExtensions);
};

file.blockedExtensions = function () {
	return parseExtensions(require('./meta').config.blockedFileExtensions);
};

function parseExtensions(input) {
	let extensions = (input || '').trim();
	if (!extensions) {
		return [];
	}
	extensions = extensions.split(',');
	extensions = extensions.filter(Boolean).map((extension) => {
		extension = extension.trim();
		if (!extension.startsWith('.')) {
			extension = `.${extension}`;
		}
		return extension.toLowerCase();
	});

	if (extensions.includes('.jpg') && !extensions.includes('.jpeg')) {
		extensions.push('.jpeg');
	}

	return extensions;
}

file.exists = async function (path) {
	try {
		await fs.promises.stat(path);
	} catch (err) {
		if (err.code === 'ENOENT') {
			return false;
		}
		throw err;
	}
	return true;
};

file.existsSync = function (path) {
	try {
		fs.statSync(path);
	} catch (err) {
		if (err.code === 'ENOENT') {
			return false;
		}
		throw err;
	}

	return true;
};

file.delete = async function (path) {
	if (!path) {
		return;
	}
	try {
		await fs.promises.unlink(path);
	} catch (err) {
		if (err.code === 'ENOENT') {
			winston.verbose(`[file] Attempted to delete non-existent file: ${path}`);
			return;
		}

		winston.warn(err);
	}
};

file.link = async function link(filePath, destPath, relative) {
	if (relative && process.platform !== 'win32') {
		filePath = path.relative(path.dirname(destPath), filePath);
	}

	if (process.platform === 'win32') {
		await fs.promises.link(filePath, destPath);
	} else {
		await fs.promises.symlink(filePath, destPath, 'file');
	}
};

file.linkDirs = async function linkDirs(sourceDir, destDir, relative) {
	if (relative && process.platform !== 'win32') {
		sourceDir = path.relative(path.dirname(destDir), sourceDir);
	}

	const type = (process.platform === 'win32') ? 'junction' : 'dir';
	await fs.promises.symlink(sourceDir, destDir, type);
};

file.typeToExtension = function (type) {
	let extension = '';
	if (type) {
		extension = `.${mime.getExtension(type)}`;
	}
	return extension;
};

// Adapted from http://stackoverflow.com/questions/5827612/node-js-fs-readdir-recursive-directory-search
file.walk = async function (dir) {
	const subdirs = await fs.promises.readdir(dir);
	const files = await Promise.all(subdirs.map(async (subdir) => {
		const res = path.resolve(dir, subdir);
		return (await fs.promises.stat(res)).isDirectory() ? file.walk(res) : res;
	}));
	return files.reduce((a, f) => a.concat(f), []);
};

async function sanitizeSvg(filePath) {
	const dirty = await fs.promises.readFile(filePath, 'utf8');
	const clean = sanitizeHtml(dirty, {
		allowedTags: [
			'svg', 'g', 'defs', 'linearGradient', 'radialGradient', 'stop',
			'circle', 'ellipse', 'polygon', 'polyline', 'path', 'rect',
			'line', 'text', 'tspan', 'use', 'symbol', 'clipPath', 'mask', 'pattern',
			'filter', 'feGaussianBlur', 'feOffset', 'feBlend', 'feColorMatrix', 'feMerge', 'feMergeNode',
		],
		allowedAttributes: {
			'*': [
				// Geometry
				'x', 'y', 'x1', 'x2', 'y1', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
				'width', 'height', 'd', 'points', 'viewBox', 'transform',

				// Presentation
				'fill', 'stroke', 'stroke-width', 'opacity',
				'stop-color', 'stop-opacity', 'offset', 'style', 'class',

				// Text
				'text-anchor', 'font-size', 'font-family',

				// Misc
				'id', 'clip-path', 'mask', 'filter', 'gradientUnits', 'gradientTransform',
				'xmlns', 'preserveAspectRatio',
			],
		},
		parser: {
			lowerCaseTags: false,
			lowerCaseAttributeNames: false,
		},
	});
	await fs.promises.writeFile(filePath, clean);
}

const FORBIDDEN = new Set([
	'script', 'iframe', 'object', 'embed',
	'svg', 'animate', 'foreignobject',
	'set', 'use', 'feimage',
]);

const SAFE_DATA_URI_MIME = /^image\/(png|jpeg|jpg|gif|webp|bmp)$/;

async function sanitizeXml(filePath) {
	const dirty = await fs.promises.readFile(filePath, 'utf8');
	const lower = dirty.toLowerCase();
	if (lower.includes('<!doctype') || lower.includes('<!entity')) {
		throw new Error('DTD not allowed');
	}
	const doc = new DOMParser().parseFromString(dirty, 'text/xml');

	function walk(node) {
		if (node.nodeType === 1) {
			const tag = (node.localName || node.tagName).toLowerCase();

			if (FORBIDDEN.has(tag)) {
				node.parentNode.removeChild(node);
				return;
			}

			for (const attr of [...node.attributes]) {
				const name = (attr.localName || attr.name).toLowerCase();
				const value = attr.value
					.trim()
					// eslint-disable-next-line no-control-regex
					.replace(/[\u0000-\u001F\u007F\s]+/g, '')
					.toLowerCase();

				if (name.startsWith('on')) {
					node.removeAttribute(attr.name);
					continue;
				}

				if (name === 'href' || name === 'src' || name === 'data' || name.endsWith(':href')) {
					const dataMime = value.startsWith('data:') ? value.slice(5).split(',')[0].split(';')[0] : '';
					if (
						value.startsWith('javascript:') ||
						(value.startsWith('data:') && !SAFE_DATA_URI_MIME.test(dataMime))
					) {
						node.removeAttribute(attr.name);
					}
				}
			}
		}

		for (const child of [...node.childNodes]) {
			walk(child);
		}
	}

	walk(doc.documentElement);

	const clean = new XMLSerializer().serializeToString(doc);
	await fs.promises.writeFile(filePath, clean);
}

require('./promisify')(file);
