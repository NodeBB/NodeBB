'use strict';

const _ = require('lodash');

const db = require('../database');
const websockets = require('./index');
const user = require('../user');
const posts = require('../posts');
const topics = require('../topics');
const categories = require('../categories');
const privileges = require('../privileges');
const notifications = require('../notifications');
const plugins = require('../plugins');
const utils = require('../utils');
const batch = require('../batch');
const translator = require('../translator');

const SocketHelpers = module.exports;

SocketHelpers.notifyNew = async function (uid, type, result) {
	const post = result.posts[0];
	if (post && post.topic && parseInt(post.topic.cid, 10) === -1) {
		return;
	}
	const [activeUids, onlineUids] = await Promise.all([
		user.getUidsFromSet('users:online', 0, -1),
		websockets.getUidsInRoom('online_users'),
	]);
	const onlineUidsSet = new Set(onlineUids);
	uid = String(uid);
	const uids = activeUids.filter(toUid => toUid !== uid && onlineUidsSet.has(toUid));
	await batch.processArray(uids, async (uids) => {
		await notifyUids(uid, uids, type, result);
	}, {
		interval: 1000,
	});
};

async function notifyUids(uid, uids, type, result) {
	const post = result.posts[0];
	const { tid, cid } = post.topic;
	uids = await privileges.topics.filterUids('topics:read', tid, uids);
	const watchStateUids = uids;

	const watchStates = await getWatchStates(watchStateUids, tid, cid);

	const categoryWatchStates = _.zipObject(watchStateUids, watchStates.categoryWatchStates);
	const topicFollowState = _.zipObject(watchStateUids, watchStates.topicFollowed);
	uids = filterTidCidIgnorers(watchStateUids, watchStates);
	uids = await user.blocks.filterUids(uid, uids);
	uids = await user.blocks.filterUids(post.topic.uid, uids);
	const data = await plugins.hooks.fire('filter:sockets.sendNewPostToUids', {
		uidsTo: uids,
		uidFrom: uid,
		type: type,
		post: post,
	});

	post.ip = undefined;

	await Promise.all(data.uidsTo.map(async (toUid) => {
		const postData = await topics.getNewPostDataForUser(post.pid, toUid);
		// keep properties that were set by src/topics/create.js, overwrite rest by per user data
		const postToUid = { ...post, ...postData };
		postToUid.categoryWatchState = categoryWatchStates[toUid];
		postToUid.topic.isFollowing = topicFollowState[toUid];

		await plugins.hooks.fire('filter:sockets.sendNewPostToUid', {
			uid: toUid,
			uidFrom: uid,
			post: postToUid,
		});

		websockets.in(`uid_${toUid}`).emit('event:new_post', { ...result, posts: [postToUid] });
		if (result.topic && type === 'newTopic') {
			const [topicData] = await topics.getTopicsByTids([result.topic.tid], toUid);
			// keep properties that were set by src/topics/create.js, overwrite rest by per user data
			const sendTopic = { ...result.topic, ...topicData };
			await plugins.hooks.fire('filter:sockets.sendNewTopicToUid', {
				uid: toUid,
				uidFrom: uid,
				topic: sendTopic,
			});
			websockets.in(`uid_${toUid}`).emit('event:new_topic', sendTopic);
		}
	}));
}

async function getWatchStates(uids, tid, cid) {
	return await utils.promiseParallel({
		topicFollowed: db.isSetMembers(`tid:${tid}:followers`, uids),
		topicIgnored: db.isSetMembers(`tid:${tid}:ignorers`, uids),
		categoryWatchStates: categories.getUidsWatchStates(cid, uids),
	});
}

function filterTidCidIgnorers(uids, watchStates) {
	return uids.filter((uid, index) => watchStates.topicFollowed[index] ||
			(!watchStates.topicIgnored[index] && watchStates.categoryWatchStates[index] !== categories.watchStates.ignoring));
}

SocketHelpers.sendNotificationToPostOwner = async function (pid, fromuid, command, notification) {
	if (!pid || !fromuid || !notification) {
		return;
	}
	const postData = await posts.getPostFields(pid, ['tid', 'uid', 'content', 'sourceContent']);
	const [canRead, isIgnoring] = await Promise.all([
		privileges.posts.can('topics:read', pid, postData.uid),
		topics.isIgnoring([postData.tid], postData.uid),
	]);
	if (!canRead || isIgnoring[0] || !postData.uid || String(fromuid) === String(postData.uid)) {
		return;
	}
	const [displayName, topicTitle, postObj] = await Promise.all([
		user.getNotificationDisplayname(fromuid),
		topics.getNotificationTitle(postData.tid),
		posts.parsePost(postData),
	]);

	const notifObj = await notifications.create({
		type: command,
		bodyShort: translator.compile(notification, displayName, topicTitle),
		bodyLong: postObj.content,
		pid: pid,
		tid: postData.tid,
		path: `/post/${pid}`,
		nid: `${command}:post:${pid}:uid:${fromuid}`,
		from: fromuid,
		mergeId: `${notification}|${pid}`,
		topicTitle: topicTitle,
	});

	notifications.push(notifObj, [postData.uid]);
};


SocketHelpers.sendNotificationToTopicOwner = async function (tid, fromuid, command, notification) {
	if (!tid || !fromuid || !notification) {
		return;
	}

	const [displayname, title, topicData] = await Promise.all([
		user.getNotificationDisplayname(fromuid),
		topics.getNotificationTitle(tid),
		topics.getTopicFields(tid, ['uid', 'slug']),
	]);

	if (String(fromuid) === String(topicData.uid) || !topicData.uid) {
		return;
	}

	const notifObj = await notifications.create({
		bodyShort: translator.compile(notification, displayname, title),
		path: `/topic/${topicData.slug}`,
		nid: `${command}:tid:${tid}:uid:${fromuid}`,
		from: fromuid,
	});

	notifications.push(notifObj, [topicData.uid]);
};

SocketHelpers.upvote = async function (data, notification) {
	if (!data || !data.post || !data.post.uid || !data.post.votes || !data.post.pid || !data.fromuid) {
		return;
	}

	const { votes } = data.post;
	const touid = data.post.uid;
	const { fromuid } = data;
	const { pid } = data.post;

	const shouldNotify = {
		all: function () {
			return votes > 0;
		},
		first: function () {
			return votes === 1;
		},
		everyTen: function () {
			return votes > 0 && votes % 10 === 0;
		},
		threshold: function () {
			return [1, 5, 10, 25].includes(votes) || (votes >= 50 && votes % 50 === 0);
		},
		logarithmic: function () {
			return votes > 1 && Math.log10(votes) % 1 === 0;
		},
		disabled: function () {
			return false;
		},
	};
	const settings = await user.getSettings(touid);
	const should = shouldNotify[settings.upvoteNotifFreq] || shouldNotify.all;

	if (should()) {
		SocketHelpers.sendNotificationToPostOwner(pid, fromuid, 'upvote', notification);
	}
};

SocketHelpers.rescindUpvoteNotification = async function (pid, fromuid) {
	await notifications.rescind(`upvote:post:${pid}:uid:${fromuid}`);
	const uid = await posts.getPostField(pid, 'uid');
	const count = await user.notifications.getUnreadCount(uid);
	websockets.in(`uid_${uid}`).emit('event:notifications.updateCount', count);
};

SocketHelpers.emitToUids = async function (event, data, uids) {
	uids.forEach(toUid => websockets.in(`uid_${toUid}`).emit(event, data));
};

SocketHelpers.emitToTopic = async function (event, data, tid) {
	const uids = await websockets.getUidsInRoom(`topic_${tid}`);
	const allowedUids = await privileges.topics.filterUids('topics:read', tid, uids);
	allowedUids.forEach(toUid => websockets.in(`uid_${toUid}`).emit(event, data));
};

SocketHelpers.removeSocketsFromRoomByUids = async function (uids, roomId) {
	const sockets = _.flatten(
		await Promise.all(uids.map(uid => websockets.in(`uid_${uid}`).fetchSockets()))
	);

	for (const s of sockets) {
		if (s.rooms.has(`chat_room_${roomId}`)) {
			websockets.in(s.id).socketsLeave(`chat_room_${roomId}`);
		}
		if (s.rooms.has(`chat_room_public_${roomId}`)) {
			websockets.in(s.id).socketsLeave(`chat_room_public_${roomId}`);
		}
	}
};

require('../promisify')(SocketHelpers);
