'use strict';

const fs = require('fs');
const nconf = require('nconf');
const winston = require('winston');
const _ = require('lodash');

const connection = module.exports;

connection.getConnectionOptions = function (postgres) {
	postgres = postgres || nconf.get('postgres');
	// Sensible defaults for PostgreSQL, if not set
	if (!postgres.host) {
		postgres.host = '127.0.0.1';
	}
	if (!postgres.port) {
		postgres.port = 5432;
	}
	const dbName = postgres.database;
	if (dbName === undefined || dbName === '') {
		winston.warn('You have no database name, using "nodebb"');
		postgres.database = 'nodebb';
	}

	const connOptions = {
		host: postgres.host,
		port: postgres.port,
		user: postgres.username,
		password: postgres.password,
		database: postgres.database,
		ssl: String(postgres.ssl) === 'true',
		max: 20,
		connectionTimeoutMillis: 90000,
	};

	if (typeof postgres.ssl === 'object' && !Array.isArray(postgres.ssl) && postgres.ssl !== null) {
		const { ssl } = postgres;
		connOptions.ssl = {
			rejectUnauthorized: ssl.rejectUnauthorized,
		};
		['ca', 'key', 'cert'].forEach((prop) => {
			if (ssl.hasOwnProperty(prop)) {
				connOptions.ssl[prop] = fs.readFileSync(ssl[prop]).toString();
			}
		});
	}

	return _.merge(connOptions, postgres.options || {});
};

connection.createPool = function (options) {
	const { Pool } = require('pg');
	const pool = new Pool(connection.getConnectionOptions(options));
	// Without a listener, losing an idle connection would crash the process.
	pool.on('error', (err) => {
		winston.error(`[database/postgres] Idle client error: ${err.message}`);
	});
	return pool;
};

connection.connect = async function (options) {
	const db = connection.createPool(options);
	const client = await db.connect();
	client.release();
	return db;
};

require('../../promisify')(connection);
