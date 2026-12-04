'use strict';


const nconf = require('nconf');

const user = require('../user');
const meta = require('../meta');
const plugins = require('../plugins');
const privileges = require('../privileges');
const helpers = require('./helpers');
const utils = require('../utils');

const controllers = {
	admin: require('../controllers/admin'),
	helpers: require('../controllers/helpers'),
};

const middleware = module.exports;

// The admin mount is configurable (renamed via the `filter:router.add` hook).
// It defaults to `admin` and is updated by `setAdminMount` during route setup so
// that privilege resolution strips the correct prefix from the request path.
let adminMount = 'admin';
middleware.setAdminMount = function (mount) {
	if (typeof mount === 'string' && mount.trim()) {
		adminMount = mount.trim();
	}
};

middleware.isAdminPage = function (req, res, next) {
	res.locals.isAdminPage = true;
	next();
};

middleware.buildHeader = helpers.try(async (req, res, next) => {
	await doBuildHeader(req, res);
	next();
});

middleware.buildHeaderAsync = async (req, res) => {
	await doBuildHeader(req, res);
};

async function doBuildHeader(req, res) {
	res.locals.renderHeaderType = 'admin';
	if (req.method === 'GET') {
		await require('./index').applyCSRFasync(req, res);
	}
	await plugins.hooks.fire('filter:middleware.buildAdminHeader', { req: req, locals: res.locals });
	res.locals.config = await controllers.admin.loadConfig(req);
}

middleware.checkPrivileges = helpers.try(async (req, res, next) => {
	await checkAdminPrivileges(req, res, next, async () => {
		// Check for privilege based on page (if not in mapping, deny access)
		const mount = utils.escapeRegexChars(adminMount);
		const path = req.path.replace(new RegExp(`^(\\/api)?(\\/v3)?\\/${mount}\\/?`, 'g'), '');
		if (path) {
			const privilege = privileges.admin.resolve(path);
			return await privileges.admin.can(privilege, req.uid);
		}

		// If accessing /admin, check for any valid admin privs
		const privilegeSet = await privileges.admin.get(req.uid);
		return Object.values(privilegeSet).some(Boolean);
	});
});

middleware.checkSinglePrivilege = privilege => helpers.try(async (req, res, next) => {
	await checkAdminPrivileges(req, res, next, async () => privileges.admin.can(privilege, req.uid));
});

async function checkAdminPrivileges(req, res, next, isAllowed) {
	// Kick out guests, obviously
	if (req.uid <= 0) {
		return controllers.helpers.notAllowed(req, res);
	}

	if (!await isAllowed()) {
		return controllers.helpers.notAllowed(req, res);
	}

	const hasPassword = await user.hasPassword(req.uid);
	if (!hasPassword) {
		return next();
	}

	// Reject if they need to re-login (due to ACP timeout), otherwise extend logout timer
	const loginTime = req.session.meta ? req.session.meta.datetime : 0;
	const adminReloginDuration = meta.config.adminReloginDuration * 60000;
	const disabled = meta.config.adminReloginDuration === 0;
	if (disabled || (loginTime && parseInt(loginTime, 10) > Date.now() - adminReloginDuration)) {
		const timeLeft = parseInt(loginTime, 10) - (Date.now() - adminReloginDuration);
		if (req.session.meta && timeLeft < Math.min(60000, adminReloginDuration)) {
			req.session.meta.datetime += Math.min(60000, adminReloginDuration);
		}

		return next();
	}

	let returnTo = req.path;
	if (nconf.get('relative_path')) {
		returnTo = req.path.replace(new RegExp(`^${nconf.get('relative_path')}`), '');
	}
	returnTo = returnTo.replace(/^\/api/, '');

	req.session.returnTo = returnTo;
	req.session.forceLogin = 1;

	await plugins.hooks.fire('response:auth.relogin', { req, res });
	if (res.headersSent) {
		return;
	}

	if (res.locals.isAPI) {
		controllers.helpers.formatApiResponse(401, res);
	} else {
		res.redirect(`${nconf.get('relative_path')}/login?local=1`);
	}
}
