'use strict';

define('admin/modules/change-email', [
	'api', 'modals', 'alerts', 'translator',
], function (api, modals, alerts, translator) {
	const ChangeEmail = {};

	async function reauth() {
		return api.post('/users/reauth/verify');
	}

	ChangeEmail.init = async function (params) {
		const [primaryLabel, makePrimaryLabel, removeLabel, emptyLabel] = await translator.translateKeys([
			'[[admin/manage/users:email-primary]]',
			'[[admin/manage/users:make-primary]]',
			'[[admin/manage/users:remove-email]]',
			'[[admin/manage/users:emails-empty]]',
		]);

		let emails = [];
		let primaryEmail = '';

		const modal = await modals.dialog({
			message: `
				<div class="mb-3" component="email-manager/list"></div>
				<label class="form-label" for="newEmail">[[admin/manage/users:add-email]]</label>
				<input id="newEmail" class="form-control mb-2" type="text" placeholder="name@example.com">
				<div class="form-check form-switch mb-3">
					<input class="form-check-input" type="checkbox" role="switch" id="skipConfirmation">
					<label class="form-check-label" for="skipConfirmation">[[admin/manage/users:skip-confirmation]]</label>
				</div>
				<button type="button" component="email-manager/add" class="btn btn-primary">[[admin/manage/users:add-email-button]]</button>
			`,
			title: '[[admin/manage/users:manage-emails]]',
			onEscape: true,
			buttons: {
				cancel: {
					label: '[[admin/manage/users:alerts.button-cancel]]',
					className: 'btn-link',
				},
			},
		});

		function renderList() {
			const rest = emails.filter((email) => email !== primaryEmail);
			const primaries = emails.filter((email) => email === primaryEmail);
			const rows = [...primaries, ...rest].map((email) => {
				const isPrimary = email === primaryEmail;
				const badge = isPrimary ? ` <span class="badge text-bg-primary">${primaryLabel}</span>` : '';
				const actions = isPrimary ? '' : `<button data-action="primary" data-email="${utils.escapeHTML(email)}" class="btn btn-sm btn-outline-primary ms-2">${makePrimaryLabel}</button><button data-action="remove" data-email="${utils.escapeHTML(email)}" class="btn btn-sm btn-outline-danger ms-2">${removeLabel}</button>`;
				return `<div class="d-flex align-items-center justify-content-between border-bottom py-2"><span>${utils.escapeHTML(email)}${badge}</span><span>${actions}</span></div>`;
			}).join('');
			modal.find('[component="email-manager/list"]').html(rows || `<div class="text-muted">${emptyLabel}</div>`);
		}

		function load() {
			return api.get(`/users/${params.uid}/emails`).then((data) => {
				emails = data.emails || [];
				renderList();
			}).catch(alerts.error);
		}

		async function runAction(fn) {
			try {
				await reauth();
				await fn();
				params.onSuccess(primaryEmail || null);
				await load();
			} catch (err) {
				alerts.error(err);
			}
		}

		modal.on('click', '[data-action="primary"]', function () {
			const email = $(this).attr('data-email');
			runAction(async () => {
				await api.put(`/users/${params.uid}/emails/${encodeURIComponent(email)}/primary`);
				primaryEmail = email;
			});
		});

		modal.on('click', '[data-action="remove"]', function () {
			const email = $(this).attr('data-email');
			modals.confirm('[[admin/manage/users:remove-email-confirm]]', async (confirmed) => {
				if (confirmed) {
					await runAction(() => api.del(`/users/${params.uid}/emails/${encodeURIComponent(email)}`));
				}
			});
		});

		modal.on('click', '[component="email-manager/add"]', () => {
			const email = modal.find('#newEmail').val().trim();
			if (!email) {
				return alerts.error('[[error:invalid-email]]');
			}

			const skipConfirmation = modal.find('#skipConfirmation').is(':checked');
			runAction(async () => {
				await api.post(`/users/${params.uid}/emails`, { email, skipConfirmation });
				if (!skipConfirmation) {
					alerts.success('[[notifications:email-confirm-sent]]');
				}
				modal.find('#newEmail').val('');
			});
		});

		try {
			const userData = await api.get(`/users/${params.uid}`);
			primaryEmail = userData.email || '';
		} catch (err) {
			alerts.error(err);
		}

		await load();
		return modal;
	};

	return ChangeEmail;
});