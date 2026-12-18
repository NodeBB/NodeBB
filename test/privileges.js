'use strict';

'use strict';

const db = require('./mocks/databasemock');

const assert = require('assert');
const categories = require('../src/categories');
const user = require('../src/user');
const groups = require('../src/groups');
const privileges = require('../src/privileges');


describe('Privileges', () => {
	let categoryObj;
	let regularUid;
	let adminUid;

	before(async () => {
		regularUid = await user.create({ username: 'poster' });
		adminUid = await user.create({ username: 'admin' });
		await groups.join('administrators', adminUid);
		categoryObj = await categories.create({ name: 'asd' });
	});


	it('should return false if user is not a moderator', async () => {
		assert.strictEqual(
			await privileges.categories.isAdminOrMod(categoryObj.cid, regularUid),
			false
		);

		assert.strictEqual(
			await privileges.categories.isAdminOrMod([categoryObj.cid], regularUid),
			false
		);
	});

	describe('canExportData', () => {
		let delegatedUid;
		let otherUid;

		before(async () => {
			otherUid = await user.create({ username: 'export-target' });
			delegatedUid = await user.create({ username: 'delegated-manager' });
			await privileges.admin.give(['admin:users'], delegatedUid);
		});

		after(async () => {
			await privileges.admin.rescind(['admin:users'], delegatedUid);
		});

		it('should allow exporting one\'s own data', async () => {
			assert.strictEqual(await privileges.users.canExportData(otherUid, otherUid), true);
		});

		it('should allow administrators to export any user\'s data', async () => {
			assert.strictEqual(await privileges.users.canExportData(adminUid, otherUid), true);
			assert.strictEqual(await privileges.users.canExportData(adminUid, delegatedUid), true);
		});

		it('should allow admin:users holders to export regular users\' data', async () => {
			assert.strictEqual(await privileges.users.canExportData(delegatedUid, otherUid), true);
		});

		it('should deny regular users exporting other users\' data', async () => {
			assert.strictEqual(await privileges.users.canExportData(otherUid, regularUid), false);
		});

		it('should not let admin:users holders export administrators\' data', async () => {
			assert.strictEqual(await privileges.users.canExportData(delegatedUid, adminUid), false);
		});
	});
});

