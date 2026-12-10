'use strict';

const fs = require('fs').promises;
const path = require('path');
const nconf = require('nconf');
const winston = require('winston');

const emoji = require('../../activitypub/emoji');
const uploads = require('../../middleware/uploads');

const Controller = module.exports;

async function reDownloadEmoji(shortcode, hostname, metadata) {
	if (!metadata.remoteUrl) {
		return null;
	}
	winston.info(`[activitypub:emoji] Re-downloading emoji ${shortcode} from ${metadata.remoteUrl}`);
	await emoji.deleteEmoji(shortcode, hostname);
	const tag = { name: shortcode, icon: { url: metadata.remoteUrl, mediaType: metadata.mediaType } };
	return emoji.cacheEmoji(tag);
}

/**
 * Serve a cached ActivityPub custom emoji image.
 * Route: GET /emoji/ap/:shortcode/:hostname
 */
Controller.serve = async (req, res) => {
	const { shortcode, hostname } = req.params;

	try {
		let metadata = await emoji.getEmoji(shortcode, hostname);
		if (!metadata || !metadata.localPath) {
			return res.sendStatus(404);
		}

		// Path traversal check
		const uploadPath = nconf.get('upload_path');
		if (!path.resolve(metadata.localPath).startsWith(path.resolve(uploadPath))) {
			winston.warn(`[activitypub:emoji] Path traversal attempt blocked: ${metadata.localPath}`);
			return res.sendStatus(403);
		}

		// Check file exists; re-download from remote if stale
		let filePath = metadata.localPath;
		let fileMissing = false;
		try {
			await fs.access(filePath);
		} catch {
			fileMissing = true;
		}

		const mediaType = emoji.normalizeMediaType(metadata.mediaType);
		const mediaTypeValid = mediaType !== null &&
			mediaType.startsWith('image/') &&
			metadata.mediaType === mediaType;
		if (fileMissing || !mediaTypeValid) {
			if (!fileMissing) {
				winston.warn(`[activitypub:emoji] Invalid stored media type for ${shortcode} (${metadata.mediaType}), re-downloading`);
			}
			metadata = await reDownloadEmoji(shortcode, hostname, metadata);
			if (!metadata || !metadata.localPath) {
				return res.sendStatus(404);
			}
			// cacheEmoji returns a path relative to upload_path — resolve it
			filePath = path.join(nconf.get('upload_path'), metadata.localPath);
		}

		// cacheEmoji always stores a clean sniffed type
		res.setHeader('Content-Type', emoji.normalizeMediaType(metadata.mediaType) || 'image/png');
		res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
		res.setHeader('Expires', new Date(Date.now() + 31536000000).toUTCString());

		// SVG protections, etc.
		uploads.setSafeFileHeaders(res, path.basename(filePath));

		// Stream the file
		const { createReadStream } = require('fs');
		const stream = createReadStream(filePath);
		stream.pipe(res);

		stream.on('error', (err) => {
			winston.warn(`[activitypub:emoji] Error serving file: ${err.message}`);
			if (!res.headersSent) {
				res.sendStatus(500);
			}
		});
	} catch (err) {
		winston.warn(`[activitypub:emoji] Error in serve: ${err.message}`);
		if (!res.headersSent) {
			res.sendStatus(500);
		}
	}
};
