'use strict';

import { get } from 'api';

// ajaxify.data's errors get stale when filtered
let errors = [];

export function init() {
	errors = ajaxify.data.errors || [];

	const errorsEl = document.getElementById('errors');
	if (errorsEl) {
		errorsEl.addEventListener('toggle', handleToggle, true);
	}

	const hostnameFilterEl = document.getElementById('hostnameFilter');
	const typeFilterEl = document.getElementById('typeFilter');

	if (hostnameFilterEl) {
		hostnameFilterEl.addEventListener('input', utils.debounce(handleFilterChange, 300));
	}
	if (typeFilterEl) {
		typeFilterEl.addEventListener('change', handleFilterChange);
	}
}

function handleFilterChange() {
	const hostnameFilterEl = document.getElementById('hostnameFilter');
	const typeFilterEl = document.getElementById('typeFilter');

	const params = {};
	if (hostnameFilterEl.value.trim()) {
		params.hostname = hostnameFilterEl.value.trim();
	}
	if (typeFilterEl.value) {
		params.type = typeFilterEl.value;
	}

	get(`/api${ajaxify.data.url}`, params).then(async (data) => {
		errors = data.errors;
		const html = await app.parseAndTranslate('admin/federation/errors', 'errors', { errors: data.errors });
		const errorsEl = document.getElementById('errors');
		if (errorsEl) {
			$(errorsEl).html(html);
			$(errorsEl).find('.timeago').timeago();
		}
		$('#payload').text('');
	});
}

function handleToggle(e) {
	const payloadEl = document.getElementById('payload');

	if (e.target.open) {
		const index = parseInt(e.target.getAttribute('data-index'), 10);
		const error = errors[index];
		payloadEl.innerText = error ? error.body : '';
	} else {
		payloadEl.innerText = '';
	}
}


