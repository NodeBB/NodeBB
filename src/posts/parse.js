'use strict';

const nconf = require('nconf');
const winston = require('winston');
const sanitize = require('sanitize-html');
const _ = require('lodash');

const meta = require('../meta');
const plugins = require('../plugins');
const utils = require('../utils');
const postCache = require('./cache');
const devMode = process.env.NODE_ENV === 'development';

const COLOR_VALUE = /^(?:#[0-9a-fA-F]{3,8}|[a-zA-Z]+|(?:rgb|hsl)a?\([0-9a-z\s.,%/]+\))$/;
const LENGTH_VALUE = /^(?:normal|[0-9]*\.?[0-9]+(?:px|em|rem|%)?)$/i;
const WIDTH_VALUE = /^(?:none|[0-9]*\.?[0-9]+(?:px|em|rem|%|vw|vh)?)$/i;

let sanitizeConfig = {
	allowedTags: sanitize.defaults.allowedTags.concat([
		// Some safe-to-use tags to add
		'ins', 'del', 'img', 'button',
		'video', 'audio', 'source', 'iframe', 'embed',
	]),
	allowedAttributes: {
		...sanitize.defaults.allowedAttributes,
		a: ['href', 'name', 'hreflang', 'media', 'rel', 'target', 'type', 'component'],
		img: ['alt', 'height', 'ismap', 'src', 'usemap', 'width', 'srcset', 'component'],
		iframe: ['height', 'name', 'src', 'width', 'allow', 'frameborder'],
		video: ['autoplay', 'playsinline', 'controls', 'height', 'loop', 'muted', 'poster', 'preload', 'src', 'width'],
		audio: ['autoplay', 'controls', 'loop', 'muted', 'preload', 'src'],
		source: ['type', 'src', 'srcset', 'sizes', 'media', 'height', 'width'],
		embed: ['height', 'src', 'type', 'width'],
		span: ['component'],
	},
	nonBooleanAttributes: ['accesskey', 'class', 'contenteditable', 'dir',
		'draggable', 'dropzone', 'hidden', 'id', 'lang', 'spellcheck', 'style',
		'tabindex', 'title', 'translate', 'aria-*', 'data-*',
	],
	transformTags: {
		iframe: neutralizeLocalSrc,
		embed: neutralizeLocalSrc,
	},
	// minimal styling allowed, revert if problematic (Dec 2026)
	allowedStyles: {
		'*': {
			'--avatar-size': [LENGTH_VALUE],
			'background-color': [COLOR_VALUE],
			'border-color': [COLOR_VALUE],
			color: [COLOR_VALUE],
			'font-family': [/^[a-zA-Z0-9\s,'"_-]+$/],
			'font-size': [/^(?:[0-9]*\.?[0-9]+(?:px|em|rem|%|pt)|xx?-?small|smaller|larger|x{1,2}-large|medium)$/i],
			'font-style': [/^(?:normal|italic|oblique)$/i],
			'font-weight': [/^(?:[1-9]00|normal|bold|bolder|lighter)$/i],
			'letter-spacing': [LENGTH_VALUE],
			'line-height': [LENGTH_VALUE],
			'max-width': [WIDTH_VALUE],
			'min-width': [WIDTH_VALUE],
			'text-align': [/^(?:left|right|center|justify|start|end)$/i],
			'text-decoration': [/^(?:none|underline|overline|line-through)(?:\s+(?:underline|overline|line-through))*$/i],
			'white-space': [/^(?:normal|nowrap|pre|pre-wrap|pre-line)$/i],
		},
	},
};
const allowedTypes = new Set(['default', 'plaintext', 'activitypub.note', 'activitypub.article', 'markdown']);

function framesLocalOrigin(value) {
	if (!value) {
		return false;
	}
	try {
		const url = new URL(value, nconf.get('url'));
		const base = nconf.get('url_parsed');
		return !!base && url.protocol === base.protocol && url.host === base.host;
	} catch (e) {
		return false;
	}
}

function neutralizeLocalSrc(name, attribs) {
	if (attribs.src && framesLocalOrigin(attribs.src)) {
		delete attribs.src;
	}
	return { tagName: name, attribs };
}

module.exports = function (Posts) {
	function sanitizeForType(content, type) {
		return type === 'plaintext' ? Posts.sanitizePlaintext(content) : Posts.sanitize(content);
	}

	Posts.urlRegex = /href="([^"]+)"/g;
	Posts.imgRegex = /src="([^"]+)"/g;
	Posts.mdImageUrlRegex = /\[.+?\]\(([^\\)]+)\)/g;

	Posts.parsePost = async function (postData, type) {
		if (!postData) {
			return postData;
		}

		if (!type || !allowedTypes.has(type)) {
			type = 'default';
		}
		postData.content = String(postData.sourceContent || postData.content || '');
		const cache = postCache.getOrCreate();
		const cacheKey = `${String(postData.pid)}|${type}`;
		const cachedContent = cache.get(cacheKey);

		if (postData.pid && cachedContent !== undefined) {
			postData.content = cachedContent;
			return postData;
		}

		if (!type.startsWith('activitypub.')) {
			postData.content = postData.content.replace(meta.config.activitypubBreakString, '');
		}
		({ postData } = await plugins.hooks.fire('filter:parse.post', { postData, type }));
		if (!postData) {
			return postData;
		}

		// re-sanitize after the hook chain
		if (typeof postData.content === 'string') {
			postData.content = sanitizeForType(postData.content, type);
		}
		if (postData.pid) {
			cache.set(cacheKey, postData.content);
		}

		return postData;
	};

	Posts.clearCachedPost = function (pid) {
		const cache = require('./cache');
		cache.del(Array.from(allowedTypes).map(type => `${String(pid)}|${type}`));
	};

	Posts.parseSignature = async function (userData, uid) {
		userData.signature = sanitizeSignature(userData.signature || '');
		const result = await plugins.hooks.fire('filter:parse.signature', { userData: userData, uid: uid });
		return result;
	};

	Posts.relativeToAbsolute = function (content, regex) {
		// Turns relative links in content to absolute urls
		if (!content) {
			return content;
		}
		let parsed;
		let current = regex.exec(content);
		let absolute;
		while (current !== null) {
			if (current[1]) {
				try {
					parsed = new URL(current[1], nconf.get('url'));
					absolute = parsed.toString();
					if (absolute !== current[1]) {
						const offset = current[0].indexOf(current[1]);
						content = content.slice(0, current.index + offset) +
						absolute +
						content.slice(current.index + offset + current[1].length);
					}
				} catch (err) {
					if (devMode) {
						winston.verbose(err.messsage);
					}
				}
			}
			current = regex.exec(content);
		}

		return content;
	};

	Posts.sanitize = function (content) {
		return sanitize(content, {
			allowedTags: sanitizeConfig.allowedTags,
			allowedAttributes: sanitizeConfig.allowedAttributes,
			allowedClasses: sanitizeConfig.allowedClasses,
			transformTags: sanitizeConfig.transformTags,
			allowedStyles: sanitizeConfig.allowedStyles,
		});
	};

	Posts.sanitizePlaintext = content => sanitize(content, {
		allowedTags: [],
	});

	Posts.configureSanitize = async () => {
		// Each allowed tags should have some common global attributes...
		sanitizeConfig.allowedTags.forEach((tag) => {
			sanitizeConfig.allowedAttributes[tag] = _.union(
				sanitizeConfig.allowedAttributes[tag],
				sanitizeConfig.nonBooleanAttributes
			);
		});

		// Some plugins might need to adjust or whitelist their own tags...
		sanitizeConfig = await plugins.hooks.fire('filter:sanitize.config', sanitizeConfig);
	};

	Posts.registerHooks = () => {
		plugins.hooks.register('core', {
			hook: 'filter:parse.post',
			method: async (data) => {
				data.postData.content = Posts[data.type !== 'plaintext' ? 'sanitize' : 'sanitizePlaintext'](data.postData.content);
				return data;
			},
		});

		plugins.hooks.register('core', {
			hook: 'filter:parse.raw',
			method: async content => Posts.sanitize(content),
		});

		plugins.hooks.register('core', {
			hook: 'filter:parse.aboutme',
			method: async content => Posts.sanitize(content),
		});

		plugins.hooks.register('core', {
			hook: 'filter:parse.signature',
			method: async (data) => {
				data.userData.signature = Posts.sanitize(data.userData.signature);
				return data;
			},
		});
	};

	function sanitizeSignature(signature) {
		const tagsToStrip = [];

		if (meta.config['signatures:disableLinks']) {
			tagsToStrip.push('a');
		}

		if (meta.config['signatures:disableImages']) {
			tagsToStrip.push('img');
		}

		return utils.stripHTMLTags(signature, tagsToStrip);
	}
};
