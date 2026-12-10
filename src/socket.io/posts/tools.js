'use strict';

const nconf = require('nconf');
const _ = require('lodash');

const db = require('../../database');
const posts = require('../../posts');
const topics = require('../../topics');
const flags = require('../../flags');
const groups = require('../../groups');
const privileges = require('../../privileges');
const plugins = require('../../plugins');
const social = require('../../social');
const user = require('../../user');
const utils = require('../../utils');
const sockets = require('../index');
const api = require('../../api');

module.exports = function (SocketPosts) {
	SocketPosts.loadPostTools = async function (socket, data) {
		if (!data || !data.pid) {
			throw new Error('[[error:invalid-data]]');
		}
		const postData = await posts.getPostFields(data.pid, ['pid', 'tid', 'deleted', 'bookmarks', 'uid', 'ip', 'flagId', 'url']);
		if (!await privileges.topics.canRead(postData.tid, socket.uid)) {
			throw new Error('[[error:no-post]]');
		}
		const cid = await topics.getTopicField(postData.tid, 'cid');
		const results = await utils.promiseParallel({
			isAdmin: user.isAdministrator(socket.uid),
			isGlobalMod: user.isGlobalModerator(socket.uid),
			isModerator: user.isModerator(socket.uid, cid),
			canEdit: privileges.posts.canEdit(data.pid, socket.uid),
			canDelete: privileges.posts.canDelete(data.pid, socket.uid),
			canPurge: privileges.posts.canPurge(data.pid, socket.uid),
			canFlag: privileges.posts.canFlag(data.pid, socket.uid),
			canViewHistory: privileges.posts.can('posts:history', data.pid, socket.uid),
			flagged: flags.exists('post', data.pid, socket.uid), // specifically, whether THIS calling user flagged
			bookmarked: posts.hasBookmarked(data.pid, socket.uid),
			postSharing: social.getActivePostSharing(),
			history: posts.diffs.exists(data.pid),
			canViewInfo: privileges.global.can('view:users:info', socket.uid),
		});
		results.posts = postData;
		postData.absolute_url = `${nconf.get('url')}/post/${encodeURIComponent(data.pid)}`;
		postData.bookmarked = results.bookmarked;
		postData.selfPost = socket.uid && socket.uid === postData.uid;
		postData.display_edit_tools = results.canEdit.flag;
		postData.display_delete_tools = results.canDelete.flag;
		postData.display_purge_tools = results.canPurge;
		postData.display_flag_tools = socket.uid && results.canFlag.flag;
		postData.display_moderator_tools = postData.display_edit_tools || postData.display_delete_tools;
		postData.display_move_tools = results.isAdmin || results.isModerator;
		postData.display_change_owner_tools = results.isAdmin || results.isModerator;
		postData.display_manage_editors_tools = results.isAdmin || results.isModerator || postData.selfPost;
		postData.display_ip_ban = (results.isAdmin || results.isGlobalMod) && !postData.selfPost;
		postData.display_history = results.history && results.canViewHistory;
		postData.display_original_url = !utils.isNumber(data.pid);
		postData.flags = {
			flagId: parseInt(postData.flagId, 10) || null,
			can: results.canFlag.flag,
			exists: !!postData.flagId,
			flagged: results.flagged,
			state: await db.getObjectField(`flag:${postData.flagId}`, 'state'),
		};

		if (!results.isAdmin && !results.canViewInfo) {
			postData.ip = undefined;
		}
		const { tools } = await plugins.hooks.fire('filter:post.tools', {
			pid: data.pid,
			post: postData,
			uid: socket.uid,
			tools: [],
		});
		postData.tools = tools;

		return results;
	};

	SocketPosts.changeOwner = async function (socket, data) {
		if (!data || !Array.isArray(data.pids) || !data.toUid) {
			throw new Error('[[error:invalid-data]]');
		}
		sockets.warnDeprecated(socket, 'PUT /api/v3/posts/owner');
		await api.posts.changeOwner(socket, { pids: data.pids, uid: data.toUid });
	};

	SocketPosts.getEditors = async function (socket, data) {
		if (!data || !data.pid) {
			throw new Error('[[error:invalid-data]]');
		}
		await checkEditorPrivilege(socket.uid, data.pid);
		const [editorUids, groupNames] = await Promise.all([
			db.getSetMembers(`pid:${data.pid}:editors`),
			db.getSetMembers(`pid:${data.pid}:editors:groups`),
		]);
		const users = await user.getUsersFields(editorUids, ['username', 'userslug', 'picture']);
		return { users: users, groups: groupNames.sort() };
	};

	SocketPosts.saveEditors = async function (socket, data) {
		if (!data || !data.pid || !Array.isArray(data.uids) || (data.groups !== undefined && !Array.isArray(data.groups))) {
			throw new Error('[[error:invalid-data]]');
		}
		await checkEditorPrivilege(socket.uid, data.pid);
		const groupNames = await filterEditorGroups(data.groups || []);
		const currentGroups = await db.getSetMembers(`pid:${data.pid}:editors:groups`);
		const addedGroups = groupNames.filter(name => !currentGroups.includes(name));
		const removedGroups = currentGroups.filter(name => !groupNames.includes(name));

		await Promise.all([
			db.delete(`pid:${data.pid}:editors`),
			db.delete(`pid:${data.pid}:editors:groups`),
			db.sortedSetRemove(removedGroups.map(name => `group:${name}:editor:pids`), data.pid),
		]);
		await Promise.all([
			db.setAdd(`pid:${data.pid}:editors`, data.uids),
			db.setAdd(`pid:${data.pid}:editors:groups`, groupNames),
			db.sortedSetAddBulk(addedGroups.map(name => [`group:${name}:editor:pids`, Date.now(), data.pid])),
		]);
	};

	async function filterEditorGroups(groupNames) {
		groupNames = _.uniq(groupNames.filter(
			name => name && typeof name === 'string' &&
				!groups.isPrivilegeGroup(name) &&
				!groups.ephemeralGroups.includes(name)
		));
		if (!groupNames.length) {
			return [];
		}
		const exists = await groups.exists(groupNames);
		return groupNames.filter((name, index) => exists[index]);
	}

	async function checkEditorPrivilege(uid, pid) {
		const cid = await posts.getCidByPid(pid);
		const [isAdminOrMod, owner] = await Promise.all([
			privileges.categories.isAdminOrMod(cid, uid),
			posts.getPostField(pid, 'uid'),
		]);
		const isSelfPost = String(uid) === String(owner);
		if (!isAdminOrMod && !isSelfPost) {
			throw new Error('[[error:no-privileges]]');
		}
	}
};
