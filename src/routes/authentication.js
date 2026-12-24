'use strict';

const async = require('async');
const passport = require('passport');
const passportLocal = require('passport-local').Strategy;
const BearerStrategy = require('passport-http-bearer').Strategy;
const winston = require('winston');

const controllers = require('../controllers');
const helpers = require('../controllers/helpers');
const plugins = require('../plugins');
const user = require('../user');
const api = require('../api');
const { generateToken } = require('../middleware/csrf');

let loginStrategies = [];

const Auth = module.exports;

Auth.initialize = function (app, middleware) {
	app.use(passport.initialize());
	app.use(passport.session());
	app.use((req, res, next) => {
		Auth.setAuthVars(req, res);
		next();
	});

	Auth.app = app;
	Auth.middleware = middleware;
};

Auth.setAuthVars = function setAuthVars(req) {
	const isSpider = req.isSpider();
	req.loggedIn = !isSpider && !!req.user;
	if (req.user) {
		req.uid = parseInt(req.user.uid, 10);
	} else if (isSpider) {
		req.uid = -1;
	} else {
		req.uid = 0;
	}
};

Auth.getLoginStrategies = function () {
	return loginStrategies;
};

Auth.verifyToken = async function (token, done) {
	let tokenUser = false;
	try {
		// the token can also come from the request body, so it isn't always a string
		const tokenObj = typeof token === 'string' ? await api.utils.tokens.get(token) : null;
		const uid = tokenObj ? tokenObj.uid : undefined;

		if (uid !== undefined) {
			if (parseInt(uid, 10) > 0) {
				tokenUser = await user.exists(uid) ? { uid: uid } : false;
			} else {
				tokenUser = { master: true };
			}
		}
	} catch (err) {
		return done(err);
	}
	done(null, tokenUser);
};

Auth.reloadRoutes = async function (params) {
	loginStrategies.length = 0;
	const { router } = params;

	// Local Logins
	if (plugins.hooks.hasListeners('action:auth.overrideLogin')) {
		winston.warn('[authentication] Login override detected, skipping local login strategy.');
		plugins.hooks.fire('action:auth.overrideLogin');
	} else {
		passport.use(new passportLocal({ passReqToCallback: true }, controllers.authentication.localLogin));
	}

	// HTTP bearer authentication
	passport.use('core.api', new BearerStrategy({}, Auth.verifyToken));

	// Additional logins via SSO plugins
	try {
		loginStrategies = await plugins.hooks.fire('filter:auth.init', loginStrategies);
	} catch (err) {
		winston.error(`[authentication] ${err.stack}`);
	}
	loginStrategies = loginStrategies || [];
	loginStrategies.forEach((strategy) => {
		if (strategy.url) {
			router[strategy.urlMethod || 'get'](strategy.url, Auth.middleware.applyCSRF, async (req, res, next) => {
				let opts = {
					scope: strategy.scope,
					prompt: strategy.prompt || undefined,
				};

				if (strategy.checkState !== false) {
					req.session.ssoState = generateToken(req, true);
					opts.state = req.session.ssoState;
				}
				if (req.query.next) {
					const next = helpers.normalizeReturnToPath(req.query.next);
					if (next) {
						req.session.next = next;
					}
				}

				// Allow SSO plugins to override/append options (for use in passport prototype authorizationParams)
				({ opts } = await plugins.hooks.fire('filter:auth.options', { req, res, opts }));
				passport.authenticate(strategy.name, opts)(req, res, next);
			});
		}

		router[strategy.callbackMethod || 'get'](strategy.callbackURL, (req, res, next) => {
			// Ensure the passed-back state value is identical to the saved ssoState (unless explicitly skipped)
			if (strategy.checkState === false) {
				return next();
			}

			next((!req.session.ssoState || req.query.state !== req.session.ssoState) ? new Error('[[error:csrf-invalid]]') : null);
		}, (req, res, next) => {
			// Trigger registration interstitial checks
			req.session.registration = req.session.registration || {};
			// save returnTo for later usage in /register/complete
			// passport seems to remove `req.session.returnTo` after it redirects
			req.session.registration.returnTo = req.session.next || req.session.returnTo;

			passport.authenticate(strategy.name, (err, user, info) => {
				if (err) {
					if (req.session && req.session.registration) {
						delete req.session.registration;
					}
					return next(err);
				}

				if (!user) {
					if (req.session && req.session.registration) {
						delete req.session.registration;
					}
					if (info && info.message) {
						return helpers.redirect(res, `/?register=${encodeURIComponent(info.message)}`);
					}
					return helpers.redirect(res, strategy.failureUrl || '/login');
				}

				res.locals.user = user;
				res.locals.strategy = strategy;
				next();
			})(req, res, next);
		}, Auth.middleware.validateAuth, (req, res, next) => {
			const wasForceLogin = !!req.session.forceLogin;
			delete req.session.forceLogin;
			async.waterfall([
				async.apply(req.login.bind(req), res.locals.user, { keepSessionInfo: true }),
				async.apply(controllers.authentication.onSuccessfulLogin, req, res.locals.user.uid, true, wasForceLogin),
			], (err) => {
				if (err) {
					return next(err);
				}

				helpers.redirect(res, strategy.successUrl || '/');
			});
		});
	});

	const upload = require('../middleware/multer');
	const { tryRoute } = require('./helpers');
	const middlewares = [
		upload.any(),
		Auth.middleware.applyCSRF,
		Auth.middleware.applyBlacklist,
		Auth.middleware.pluginHooks,
	];

	router.post('/register', middlewares, tryRoute(controllers.authentication.register));
	router.post('/register/complete', middlewares, tryRoute(controllers.authentication.registerComplete));
	router.post('/register/abort', middlewares, tryRoute(controllers.authentication.registerAbort));
	router.post('/login', Auth.middleware.applyCSRF, Auth.middleware.applyBlacklist, tryRoute(controllers.authentication.login));
	router.post('/logout', Auth.middleware.applyCSRF, tryRoute(controllers.authentication.logout));
};

passport.serializeUser((user, done) => {
	done(null, user.uid);
});

passport.deserializeUser((uid, done) => {
	done(null, {
		uid: uid,
	});
});
