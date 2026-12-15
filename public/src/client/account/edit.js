'use strict';

define('forum/account/edit', [
	'forum/account/header',
	'accounts/picture',
	'translator',
	'api',
	'hooks',
	'modals',
	'alerts',
], function (header, picture, translator, api, hooks, modals, alerts) {
	const AccountEdit = {};

	AccountEdit.init = function () {
		header.init();

		$('#submitBtn').on('click', updateProfile);

		if (ajaxify.data.groupTitleArray.length === 1 && ajaxify.data.groupTitleArray[0] === '') {
			$('#groupTitle option[value=""]').attr('selected', true);
		}

		handleAccountDelete();
		handleEmailConfirm();
		initEmails();
		updateSignature();
		updateAboutMe();
		handleGroupControls();
	};

	function updateProfile() {
		function getGroupSelection() {
			const els = $('[component="group/badge/list"] [component="group/badge/item"][data-selected="true"]');
			return els.map((i, el) => $(el).attr('data-value')).get();
		}
		const editForm = $('form[component="profile/edit/form"]');
		const userData = editForm.serializeObject();

		// stringify multi selects
		editForm.find('select[multiple]').each((i, el) => {
			const name = $(el).attr('name');
			if (userData[name] && !Array.isArray(userData[name])) {
				userData[name] = [userData[name]];
			}
			userData[name] = JSON.stringify(userData[name] || []);
		});

		userData.uid = ajaxify.data.uid;
		userData.groupTitle = userData.groupTitle || '';
		userData.groupTitle = JSON.stringify(getGroupSelection());

		hooks.fire('action:profile.update', userData);

		api.put('/users/' + userData.uid, userData).then((res) => {
			alerts.success('[[user:profile-update-success]]');

			if (res.picture) {
				$('#user-current-picture').attr('src', res.picture);
			}

			picture.updateHeader(res.picture);
		}).catch(alerts.error);

		return false;
	}



	function handleAccountDelete() {
		$('#deleteAccountBtn').on('click', async function () {
			// reauth for SSO only.
			if (!ajaxify.data.hasPassword) {
				try {
					await api.post('/users/reauth/verify');
				} catch (err) {
					return false;
				}
			}

			const modal = await modals.confirm('<p>[[user:delete-account-confirm]]</p><p><input type="password" class="form-control" id="confirm-password" /></p>', function (confirm) {
				if (!confirm) {
					return;
				}

				const confirmBtn = modal.find('.btn-primary');
				confirmBtn.html('<i class="fa fa-spinner fa-spin"></i>');
				confirmBtn.prop('disabled', true);
				api.del(`/users/${ajaxify.data.uid}/account`, {
					password: $('#confirm-password').val(),
				}, function (err) {
					function restoreButton() {
						translator.translate('[[modules:bootbox.confirm]]', function (confirmText) {
							confirmBtn.text(confirmText);
							confirmBtn.prop('disabled', false);
						});
					}

					if (err) {
						restoreButton();
						return alerts.error(err);
					}

					confirmBtn.html('<i class="fa fa-check"></i>');
					window.location.href = `${config.relative_path}/`;
				});

				return false;
			});

			modal.on('shown.bs.modal', function () {
				modal.find('input').focus();
			});
			return false;
		});
	}

	function handleEmailConfirm() {
		$('#confirm-email').on('click', function () {
			const btn = $(this).attr('disabled', true);
			socket.emit('user.emailConfirm', {}, function (err) {
				btn.removeAttr('disabled');
				if (err) {
					return alerts.error(err);
				}
				alerts.success('[[notifications:email-confirm-sent]]');
			});
		});
	}

	function initEmails() {
		const $container = $('[component="account/emails"]');
		if (!$container.length) {
			return;
		}

		let emails = [];
		let primaryEmail = ajaxify.data.email || '';

		translator.translateKeys([
			'[[user:email-primary]]',
			'[[user:make-primary]]',
			'[[user:remove-email]]',
		]).then(([primaryLabel, makePrimaryLabel, removeLabel]) => {
			function renderList() {
				const rest = emails.filter((email) => email !== primaryEmail);
				const primaries = emails.filter((email) => email === primaryEmail);
				const rows = [...primaries, ...rest].map((email) => {
					const isPrimary = email === primaryEmail;
					const escapedEmail = utils.escapeHTML(email);
					const indicator = isPrimary ? ` <i class="fa-solid fa-star text-warning" title="${utils.escapeHTML(primaryLabel)}" aria-label="${utils.escapeHTML(primaryLabel)}"></i>` : '';
					const actions = isPrimary ? '' : `<div class="btn-group" role="group"><button type="button" data-action="make-primary" data-email="${escapedEmail}" class="btn btn-sm btn-outline-secondary" title="${utils.escapeHTML(makePrimaryLabel)}" aria-label="${utils.escapeHTML(makePrimaryLabel)}"><i class="fa-regular fa-star"></i></button><button type="button" data-action="remove-email" data-email="${escapedEmail}" class="btn btn-sm btn-outline-danger" title="${utils.escapeHTML(removeLabel)}" aria-label="${utils.escapeHTML(removeLabel)}"><i class="fa-solid fa-trash"></i></button></div>`;
					return `<li class="list-group-item email-row d-flex justify-content-between align-items-center"><span>${escapedEmail}${indicator}</span><span>${actions}</span></li>`;
				}).join('');
				const $list = $container.find('[component="account/emails/list"]');
				$list.children('.email-row').remove();
				if (rows) {
					$list.children('[component="account/emails/add-item"]').before(rows);
				}
			}

			function load() {
				api.get(`/users/${ajaxify.data.uid}/emails`).then((data) => {
					emails = data.emails || [];
					renderList();
				}).catch(alerts.error);
			}

			async function runAction(fn, successMessage) {
				try {
					await api.post('/users/reauth/verify');
					await fn();
					alerts.success(successMessage);
					load();
				} catch (err) {
					alerts.error(err);
				}
			}

			$container.on('click', '[data-action="make-primary"]', function () {
				const email = $(this).attr('data-email');
				runAction(async () => {
					await api.put(`/users/${ajaxify.data.uid}/emails/${encodeURIComponent(email)}/primary`);
					primaryEmail = email;
				}, '[[user:email-updated]]');
			});

			$container.on('click', '[data-action="remove-email"]', function () {
				const email = $(this).attr('data-email');
				modals.confirm('[[user:remove-email-confirm]]', async (confirmed) => {
					if (confirmed) {
						await runAction(() => api.del(`/users/${ajaxify.data.uid}/emails/${encodeURIComponent(email)}`), '[[user:email-removed]]');
					}
				});
			});

			$container.on('submit', 'form[component="account/emails/add"]', function (event) {
				event.preventDefault();
				const $form = $(this);
				const email = $form.find('input').val().trim();
				if (!email) {
					return alerts.error('[[error:invalid-email]]');
				}
				runAction(async () => {
					await api.post(`/users/${ajaxify.data.uid}/emails`, { email });
					$form.find('input').val('');
				}, '[[notifications:email-confirm-sent]]');
			});

			load();
		});
	}

	function getCharsLeft(el, max) {
		return el.length ? '(' + el.val().length + '/' + max + ')' : '';
	}

	function updateSignature() {
		const el = $('#signature');
		$('#signatureCharCountLeft').text(getCharsLeft(el, ajaxify.data.maximumSignatureLength));

		el.on('keyup change', function () {
			$('#signatureCharCountLeft').text(getCharsLeft(el, ajaxify.data.maximumSignatureLength));
		});
	}

	function updateAboutMe() {
		const el = $('#aboutme');
		$('#aboutMeCharCountLeft').text(getCharsLeft(el, ajaxify.data.maximumAboutMeLength));

		el.on('keyup change', function () {
			$('#aboutMeCharCountLeft').text(getCharsLeft(el, ajaxify.data.maximumAboutMeLength));
		});
	}

	function handleGroupControls() {
		const { allowMultipleBadges } = ajaxify.data;
		$('[component="group/toggle/hide"]').on('click', function () {
			const groupEl = $(this).parents('[component="group/badge/item"]');
			groupEl.attr('data-selected', 'false');
			$(this).addClass('hidden');
			groupEl.find('[component="group/toggle/show"]').removeClass('hidden');
		});

		$('[component="group/toggle/show"]').on('click', function () {
			if (!allowMultipleBadges) {
				$('[component="group/badge/list"] [component="group/toggle/show"]').removeClass('hidden');
				$('[component="group/badge/list"] [component="group/toggle/hide"]').addClass('hidden');
				$('[component="group/badge/list"] [component="group/badge/item"]').attr('data-selected', 'false');
			}
			const groupEl = $(this).parents('[component="group/badge/item"]');
			groupEl.attr('data-selected', 'true');
			$(this).addClass('hidden');
			groupEl.find('[component="group/toggle/hide"]').removeClass('hidden');
		});

		$('[component="group/order/up"]').on('click', function () {
			const el = $(this).parents('[component="group/badge/item"]');
			el.insertBefore(el.prev());
		});
		$('[component="group/order/down"]').on('click', function () {
			const el = $(this).parents('[component="group/badge/item"]');
			el.insertAfter(el.next());
		});
	}

	return AccountEdit;
});
