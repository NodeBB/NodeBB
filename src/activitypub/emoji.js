'use strict';

const path = require('path');
const fs = require('fs').promises;
const nconf = require('nconf');
const mime = require('mime').default;
const winston = require('winston');

const db = require('../database');
const validator = require('validator');
const request = require('../request');
const utils = require('../utils');

const emojiLookupKey = 'emoji:ap:lookup';

// The only extensions we are willing to persist for a cached emoji image.
const ALLOWED_EMOJI_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg']);

function getEmojiDir() {
	const uploadPath = nconf.get('upload_path') || nconf.get('base_dir') || '.';
	return path.join(uploadPath, 'emoji', 'ap');
}

function normalizeMediaType(mediaType) {
	if (typeof mediaType !== 'string') {
		return null;
	}
	const first = mediaType.split(',')[0].trim().toLowerCase();
	if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(first)) {
		return null;
	}
	return first;
}

function sniffMediaType(buffer) {
	if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
		return null;
	}
	if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
		return 'image/png';
	}
	if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
		return 'image/jpeg';
	}
	const head6 = buffer.toString('ascii', 0, 6);
	if (head6 === 'GIF87a' || head6 === 'GIF89a') {
		return 'image/gif';
	}
	if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
		return 'image/webp';
	}
	if (buffer.toString('ascii', 4, 8) === 'ftyp') {
		const brand = buffer.toString('ascii', 8, 12);
		if (brand === 'avif' || brand === 'avis') {
			return 'image/avif';
		}
	}
	// SVG is text-based: the document must start with an XML prolog, an SVG
	// doctype, or the <svg> root element itself.
	const head = buffer.toString('utf8', 0, Math.min(buffer.length, 2048)).replace(/^\uFEFF/, '');
	const trimmed = head.trimStart().toLowerCase();
	if (trimmed.startsWith('<svg') ||
		(trimmed.startsWith('<?xml') && head.toLowerCase().includes('<svg')) ||
		(trimmed.startsWith('<!doctype svg') && head.toLowerCase().includes('<svg')))
	{
		return 'image/svg+xml';
	}
	return null;
}

/**
 * Extract hostname from an emoji's icon URL or id.
 */
function extractHostname(icon) {
	if (!icon || !icon.url) {
		return null;
	}
	try {
		return new URL(icon.url).hostname;
	} catch {
		return null;
	}
}

/**
 * Build the Redis field key for a shortcode+hostname pair.
 */
function buildFieldKey(shortcode, hostname) {
	// Strip leading/trailing colons from shortcode for the key
	const clean = shortcode.replace(/^:+|:+$/g, '');
	return `${clean}:${hostname}`;
}

/**
 * Normalize a shortcode to :name: format.
 */
function normalizeShortcode(name) {
	let short = name;
	if (!short.startsWith(':')) {
		short = `:${short}`;
	}
	if (!short.endsWith(':')) {
		short = `${short}:`;
	}
	return short;
}

/**
 * Lookup a cached emoji by shortcode and hostname.
 * Returns { name, remoteUrl, localPath, mediaType } or null.
 */
async function getEmoji(shortcode, hostname) {
	const fieldKey = buildFieldKey(shortcode, hostname);
	const raw = await db.getObjectField(emojiLookupKey, fieldKey);
	if (!raw) {
		return null;
	}
	try {
		const metadata = JSON.parse(raw);
		// Resolve relative path to absolute
		if (metadata.localPath) {
			metadata.localPath = path.join(nconf.get('upload_path'), metadata.localPath);
		}
		return metadata;
	} catch {
		return null;
	}
}

const UNSAFE_URL_CHARS = /[\s"'<>`\\]/;
function isSafeEmojiUrl(url) {
	return typeof url === 'string' && !UNSAFE_URL_CHARS.test(url);
}

/**
 * Download a remote emoji image and persist metadata in Redis.
 * Returns { name, remoteUrl, localPath, mediaType } on success, or null on failure.
 */
async function cacheEmoji(emojiTag) {
	const { name, icon } = emojiTag;
	if (!icon || !icon.url || !isSafeEmojiUrl(icon.url)) {
		return null;
	}

	const hostname = extractHostname(icon);
	if (!hostname) {
		return null;
	}

	const shortcode = normalizeShortcode(name);
	const fieldKey = buildFieldKey(name, hostname);

	// Check if already cached
	const existing = await getEmoji(name, hostname);
	if (existing) {
		return existing;
	}

	const cleanName = shortcode.replace(/^:+|:+$/g, '').replace(/[/\\]+/g, '_').replace(/\0/g, '');
	if (!cleanName) {
		return null;
	}
	const baseDir = getEmojiDir();
	const dirPath = path.join(baseDir, hostname);

	try {
		let buffer;
		let response;
		try {
			({ body: buffer, response } = await request.getBuffer(icon.url, { timeout: 5000 }));
			if (!response.ok) {
				winston.warn(`[activitypub:emoji] Failed to fetch emoji ${shortcode} from ${hostname}: HTTP ${response.status}`);
				return null;
			}
		} catch (err) {
			winston.warn(`[activitypub:emoji] Failed to fetch emoji ${shortcode} from ${hostname}: ${err.message}`);
			return null;
		}

		// Verify the downloaded content by sniffing its magic bytes. The
		// declared media type is untrusted: it may be a malformed
		// comma-separated list (e.g. "image/png, text/html") or simply lie
		// about the content. Only cache what we can verify is an image.
		const mediaType = sniffMediaType(buffer);
		if (!mediaType) {
			winston.warn(`[activitypub:emoji] Refusing to cache ${shortcode} from ${hostname}: content is not a recognized image (declared: ${normalizeMediaType(icon.mediaType) || 'none'})`);
			return null;
		}

		let ext = (mime.getExtension(mediaType) || 'png').toLowerCase();
		if (!ALLOWED_EMOJI_EXTS.has(ext)) {
			ext = 'png';
		}
		const filename = `${cleanName}.${ext}`;
		const localPath = path.join(dirPath, filename);

		const resolvedBase = path.resolve(baseDir);
		const resolved = path.resolve(localPath);
		if (resolved !== resolvedBase && !resolved.startsWith(resolvedBase + path.sep)) {
			return null;
		}

		// Ensure directory exists
		await fs.mkdir(dirPath, { recursive: true });
		await fs.writeFile(localPath, buffer);

		// Store path relative to upload_path so it survives installation moves
		const relPath = path.relative(nconf.get('upload_path'), localPath);
		const metadata = {
			name: shortcode,
			remoteUrl: icon.url,
			localPath: relPath,
			mediaType,
		};

		await db.setObjectField(emojiLookupKey, fieldKey, JSON.stringify(metadata));

		return metadata;
	} catch (err) {
		winston.warn(`[activitypub:emoji] Error caching emoji ${shortcode} from ${hostname}:`, err.message);
		return null;
	}
}

/**
 * Get the proxy URL for a cached emoji.
 * Returns a URL path that routes through the emoji proxy controller.
 */
function getProxyUrl(shortcode, hostname) {
	const clean = shortcode.replace(/^:+|:+$/g, '');
	return `/emoji/ap/${encodeURIComponent(clean)}/${encodeURIComponent(hostname)}`;
}

/**
 * Process a single emoji tag: cache if needed, return img tag HTML.
 */
async function processEmojiTag(emojiTag) {
	const { name, icon } = emojiTag;
	if (!icon || !icon.url) {
		return null;
	}

	const hostname = extractHostname(icon);
	if (!hostname) {
		return utils.escapeHTML(icon.url); // fallback to remote
	}

	const declaredType = normalizeMediaType(icon.mediaType);
	const isImage = !declaredType || declaredType.startsWith('image/');
	if (!isImage) {
		return utils.escapeHTML(icon.url); // not an image emoji
	}

	if (!validator.isURL(icon.url, { require_protocol: true, require_host: true }) || !isSafeEmojiUrl(icon.url)) {
		return null;
	}

	// Try to get cached or download
	const cached = await getEmoji(name, hostname);
	let metadata = cached;

	if (!cached) {
		metadata = await cacheEmoji(emojiTag);
	}

	if (metadata) {
		const shortcode = normalizeShortcode(name);
		const proxyUrl = getProxyUrl(shortcode, hostname);
		return `<img class="not-responsive emoji" src="${utils.escapeHTML(proxyUrl)}" title="${utils.escapeHTML(shortcode)}" />`;
	}

	// Fallback: use remote URL directly if caching failed
	try {
		const { protocol } = new URL(icon.url);
		if (protocol !== 'http:' && protocol !== 'https:') {
			return null;
		}
	} catch {
		return null;
	}
	return `<img class="not-responsive emoji" src="${utils.escapeHTML(icon.url)}" title="${utils.escapeHTML(normalizeShortcode(name))}" />`;
}

/**
 * Delete a cached emoji entry from Redis.
 * Does not delete the on-disk file (stale files are pruned by re-download).
 */
async function deleteEmoji(shortcode, hostname) {
	const fieldKey = buildFieldKey(shortcode, hostname);
	await db.deleteObjectField(emojiLookupKey, fieldKey);
}

module.exports = {
	extractHostname,
	buildFieldKey,
	normalizeShortcode,
	normalizeMediaType,
	sniffMediaType,
	getEmoji,
	cacheEmoji,
	deleteEmoji,
	getProxyUrl,
	processEmojiTag,
};
