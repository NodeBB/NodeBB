'use strict';

const meta = require('../../meta');
const sockets = require('../index');
const api = require('../../api');

const Config = module.exports;

Config.set = async function (socket, data) {
	sockets.warnDeprecated(socket, 'PUT /api/v3/admin/settings/:setting');
	if (!data) {
		throw new Error('[[error:invalid-data]]');
	}
	const _data = {};
	_data[data.key] = data.value;
	await api.admin.setMultiple(socket, _data);
};

Config.setMultiple = async function (socket, data) {
	sockets.warnDeprecated(socket, 'PUT /api/v3/admin/settings');
	if (!data) {
		throw new Error('[[error:invalid-data]]');
	}

	await api.admin.setMultiple(socket, data);
};

Config.remove = async function (socket, key) {
	sockets.warnDeprecated(socket, 'DELETE /api/v3/admin/settings/:setting');
	await api.admin.removeSetting(socket, {
		setting: key,
	});
};
