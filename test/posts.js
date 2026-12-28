'use strict';


const assert = require('assert');

const nconf = require('nconf');
const path = require('path');
const util = require('util');

const sleep = util.promisify(setTimeout);

const db = require('./mocks/databasemock');
const topics = require('../src/topics');
const posts = require('../src/posts');
const categories = require('../src/categories');
const privileges = require('../src/privileges');
const user = require('../src/user');
const groups = require('../src/groups');
const plugins = require('../src/plugins');
const socketPosts = require('../src/socket.io/posts');
const apiPosts = require('../src/api/posts');
const apiTopics = require('../src/api/topics');
const websockets = require('../src/socket.io');
const meta = require('../src/meta');
const file = require('../src/file');
const helpers = require('./helpers');
const utils = require('../src/utils');
const request = require('../src/request');

describe('Post\'s', () => {
	let voterUid;
	let voteeUid;
	let globalModUid;
	let postData;
	let topicData;
	let cid;

	before(async () => {
		voterUid = await user.create({ username: 'upvoter' });
		voteeUid = await user.create({ username: 'upvotee' });
		globalModUid = await user.create({ username: 'globalmod', password: 'globalmodpwd' });
		({ cid } = await categories.create({
			name: 'Test Category',
			description: 'Test category created by testing script',
		}));

		({ topicData, postData } = await topics.post({
			uid: voteeUid,
			cid: cid,
			title: 'Test Topic Title',
			content: 'The content of test topic',
		}));
		await groups.join(groups.GLOBAL_MODERATORS, globalModUid);
	});

	it('should update category teaser properly', async () => {
		const getCategoriesAsync = async () => (await request.get(`${nconf.get('url')}/api/categories`, { })).body;
		const postResult = await topics.post({ uid: globalModUid, cid: cid, title: 'topic title', content: '123456789' });

		let data = await getCategoriesAsync();
		assert.equal(data.categories[0].teaser.pid, postResult.postData.pid);
		assert.equal(data.categories[0].posts[0].content, '123456789');
		assert.equal(data.categories[0].posts[0].pid, postResult.postData.pid);

		const newUid = await user.create({ username: 'teaserdelete' });
		const newPostResult = await topics.post({ uid: newUid, cid: cid, title: 'topic title', content: 'xxxxxxxx' });

		data = await getCategoriesAsync();
		assert.equal(data.categories[0].teaser.pid, newPostResult.postData.pid);
		assert.equal(data.categories[0].posts[0].content, 'xxxxxxxx');
		assert.equal(data.categories[0].posts[0].pid, newPostResult.postData.pid);

		await user.delete(1, newUid);

		data = await getCategoriesAsync();
		assert.equal(data.categories[0].teaser.pid, postResult.postData.pid);
		assert.equal(data.categories[0].posts[0].content, '123456789');
		assert.equal(data.categories[0].posts[0].pid, postResult.postData.pid);
	});

	it('should change owner of post and topic properly', async () => {
		const oldUid = await user.create({ username: 'olduser' });
		const newUid = await user.create({ username: 'newuser' });
		const postResult = await topics.post({ uid: oldUid, cid: cid, title: 'change owner', content: 'original post' });
		const postData = await topics.reply({ uid: oldUid, tid: postResult.topicData.tid, content: 'firstReply' });
		const pid1 = postResult.postData.pid;
		const pid2 = postData.pid;

		assert.deepStrictEqual(await db.sortedSetScores(`tid:${postResult.topicData.tid}:posters`, [oldUid, newUid]), [2, null]);

		await socketPosts.changeOwner({ uid: globalModUid }, { pids: [pid1, pid2], toUid: newUid });

		assert.deepStrictEqual(await db.sortedSetScores(`tid:${postResult.topicData.tid}:posters`, [oldUid, newUid]), [null, 2]);

		assert.deepStrictEqual(await posts.isOwner([pid1, pid2], oldUid), [false, false]);
		assert.deepStrictEqual(await posts.isOwner([pid1, pid2], newUid), [true, true]);

		assert.strictEqual(await user.getUserField(oldUid, 'postcount'), 0);
		assert.strictEqual(await user.getUserField(newUid, 'postcount'), 2);

		assert.strictEqual(await user.getUserField(oldUid, 'topiccount'), 0);
		assert.strictEqual(await user.getUserField(newUid, 'topiccount'), 1);

		assert.strictEqual(await db.sortedSetScore('users:postcount', oldUid), 0);
		assert.strictEqual(await db.sortedSetScore('users:postcount', newUid), 2);

		assert.strictEqual(await topics.isOwner(postResult.topicData.tid, oldUid), false);
		assert.strictEqual(await topics.isOwner(postResult.topicData.tid, newUid), true);

		assert.strictEqual(await topics.getTopicField(postResult.topicData.tid, 'postercount'), 1);
	});

	it('should fail to change owner if new owner does not exist', async () => {
		try {
			await posts.changeOwner([1], '9999999');
		} catch (err) {
			assert.strictEqual(err.message, '[[error:no-user]]');
		}
	});

	it('should fail to change owner if user is not authorized', async () => {
		try {
			await apiPosts.changeOwner({ uid: voterUid }, { pids: [1, 2], uid: voterUid });
		} catch (err) {
			assert.strictEqual(err.message, '[[error:no-privileges]]');
		}
	});

	it('should return falsy if post does not exist', (done) => {
		posts.getPostData(9999, (err, postData) => {
			assert.ifError(err);
			assert.equal(postData, null);
			done();
		});
	});

	describe('voting', () => {
		it('should fail to upvote post if group does not have upvote permission', async () => {
			await privileges.categories.rescind(['groups:posts:upvote', 'groups:posts:downvote'], cid, 'registered-users');
			let err;
			try {
				await apiPosts.upvote({ uid: voterUid }, { pid: postData.pid });
			} catch (_err) {
				err = _err;
			}
			assert.equal(err.message, '[[error:no-privileges]]');
			try {
				await apiPosts.downvote({ uid: voterUid }, { pid: postData.pid });
			} catch (_err) {
				err = _err;
			}
			assert.equal(err.message, '[[error:no-privileges]]');
			await privileges.categories.give(['groups:posts:upvote', 'groups:posts:downvote'], cid, 'registered-users');
		});

		it('should upvote a post', async () => {
			const result = await apiPosts.upvote({ uid: voterUid }, { pid: postData.pid });
			assert.equal(result.post.upvotes, 1);
			assert.equal(result.post.downvotes, 0);
			assert.equal(result.post.votes, 1);
			assert.equal(result.user.reputation, 1);
			const data = await posts.hasVoted(postData.pid, voterUid);
			assert.equal(data.upvoted, true);
			assert.equal(data.downvoted, false);
		});

		it('should add the pid to the :votes sorted set for that user', async () => {
			const cid = await posts.getCidByPid(postData.pid);
			const { uid, pid } = postData;

			const score = await db.sortedSetScore(`cid:${cid}:uid:${uid}:pids:votes`, pid);
			assert.strictEqual(score, 1);
		});

		it('should not add the pid to the :votesRatio sorted set without downvotes', async () => {
			const cid = await posts.getCidByPid(postData.pid);
			const { uid, pid } = postData;

			const score = await db.sortedSetScore(`cid:${cid}:uid:${uid}:pids:votesRatio`, pid);
			assert.strictEqual(score, null);
		});

		it('should get voters', (done) => {
			socketPosts.getVoters({ uid: globalModUid }, { pid: postData.pid, cid: cid }, (err, data) => {
				assert.ifError(err);
				assert.equal(data.upvoteCount, 1);
				assert.equal(data.downvoteCount, 0);
				assert(Array.isArray(data.upvoters));
				assert.equal(data.upvoters[0].username, 'upvoter');
				done();
			});
		});

		it('should get upvoters', (done) => {
			socketPosts.getUpvoters({ uid: globalModUid }, [postData.pid], (err, data) => {
				assert.ifError(err);
				assert.equal(data.otherCount, 0);
				assert.equal(data.usernames, 'upvoter');
				done();
			});
		});

		it('should fail to get upvoters if user does not have read privilege', async () => {
			await privileges.categories.rescind(['groups:topics:read'], cid, 'guests');
			await assert.rejects(socketPosts.getUpvoters({ uid: 0 }, [postData.pid]), {
				message: '[[error:no-privileges]]',
			});
			await privileges.categories.give(['groups:topics:read'], cid, 'guests');
		});

		it('should unvote a post', async () => {
			const result = await apiPosts.unvote({ uid: voterUid }, { pid: postData.pid });
			assert.equal(result.post.upvotes, 0);
			assert.equal(result.post.downvotes, 0);
			assert.equal(result.post.votes, 0);
			assert.equal(result.user.reputation, 0);
			const data = await posts.hasVoted(postData.pid, voterUid);
			assert.equal(data.upvoted, false);
			assert.equal(data.downvoted, false);
		});

		it('should downvote a post', async () => {
			const result = await apiPosts.downvote({ uid: voterUid }, { pid: postData.pid });
			assert.equal(result.post.upvotes, 0);
			assert.equal(result.post.downvotes, 1);
			assert.equal(result.post.votes, -1);
			assert.equal(result.user.reputation, -1);
			const data = await posts.hasVoted(postData.pid, voterUid);
			assert.equal(data.upvoted, false);
			assert.equal(data.downvoted, true);
		});

		it('should add the pid to the :votes sorted set for that user', async () => {
			const cid = await posts.getCidByPid(postData.pid);
			const { uid, pid } = postData;

			const score = await db.sortedSetScore(`cid:${cid}:uid:${uid}:pids:votes`, pid);
			assert.strictEqual(score, -1);
		});

		it('should add the pid to the :votesRatio sorted set with the upvote/downvote ratio', async () => {
			const cid = await posts.getCidByPid(postData.pid);
			const { uid, pid } = postData;

			const score = await db.sortedSetScore(`cid:${cid}:uid:${uid}:pids:votesRatio`, pid);
			assert.strictEqual(score, 0);
		});

		it('should prevent downvoting more than total daily limit', async () => {
			const oldValue = meta.config.downvotesPerDay;
			meta.config.downvotesPerDay = 1;
			let err;
			const p1 = await topics.reply({
				uid: voteeUid,
				tid: topicData.tid,
				content: 'raw content',
			});
			try {
				await apiPosts.downvote({ uid: voterUid }, { pid: p1.pid });
			} catch (_err) {
				err = _err;
			}
			assert.equal(err.message, '[[error:too-many-downvotes-today, 1]]');
			meta.config.downvotesPerDay = oldValue;
		});

		it('should prevent downvoting target user more than total daily limit', async () => {
			const oldValue = meta.config.downvotesPerUserPerDay;
			meta.config.downvotesPerUserPerDay = 1;
			let err;
			const p1 = await topics.reply({
				uid: voteeUid,
				tid: topicData.tid,
				content: 'raw content',
			});
			try {
				await apiPosts.downvote({ uid: voterUid }, { pid: p1.pid });
			} catch (_err) {
				err = _err;
			}
			assert.equal(err.message, '[[error:too-many-downvotes-today-user, 1]]');
			meta.config.downvotesPerUserPerDay = oldValue;
		});
	});

	describe('bookmarking', () => {
		it('should bookmark a post', async () => {
			const data = await apiPosts.bookmark({ uid: voterUid }, { pid: postData.pid });
			assert.equal(data.isBookmarked, true);
			const hasBookmarked = await posts.hasBookmarked(postData.pid, voterUid);
			assert.equal(hasBookmarked, true);
		});

		it('should unbookmark a post', async () => {
			const data = await apiPosts.unbookmark({ uid: voterUid }, { pid: postData.pid });
			assert.equal(data.isBookmarked, false);
			const hasBookmarked = await posts.hasBookmarked([postData.pid], voterUid);
			assert.equal(hasBookmarked[0], false);
		});

		it('should fail to bookmark/unbookmark a post the user can not read', async () => {
			const { cid } = await categories.create({ name: 'Test Category'});
			const { postData } = await topics.post({
				uid: voteeUid,
				cid: cid,
				title: 'topic to bookmark',
				content: 'A post to bookmark',
			});
			await privileges.categories.rescind(['groups:topics:read'], cid, 'registered-users');
			await assert.rejects(
				apiPosts.bookmark({ uid: voterUid }, { pid: postData.pid }),
				{ message: '[[error:no-privileges]]' }
			);

			await assert.rejects(
				apiPosts.unbookmark({ uid: voterUid }, { pid: postData.pid }),
				{ message: '[[error:no-privileges]]' }
			);

			// should work after giving topics:read
			await privileges.categories.give(['groups:topics:read'], cid, 'registered-users');
			await apiPosts.bookmark({ uid: voterUid }, { pid: postData.pid });
			await apiPosts.unbookmark({ uid: voterUid }, { pid: postData.pid });
		});
	});

	describe('post tools', () => {
		it('should error if data is invalid', (done) => {
			socketPosts.loadPostTools({ uid: globalModUid }, null, (err) => {
				assert.equal(err.message, '[[error:invalid-data]]');
				done();
			});
		});

		it('should load post tools', (done) => {
			socketPosts.loadPostTools({ uid: globalModUid }, { pid: postData.pid, cid: cid }, (err, data) => {
				assert.ifError(err);
				assert(data.posts.display_edit_tools);
				assert(data.posts.display_delete_tools);
				assert(data.posts.display_moderator_tools);
				assert(data.posts.display_move_tools);
				done();
			});
		});

		it('should not allow guests to load post tools if they cant read topic', async () => {
			await privileges.categories.rescind(['groups:topics:read'], cid, 'guests');
			await assert.rejects(socketPosts.loadPostTools({ uid: 0 }, { pid: postData.pid }), {
				message: '[[error:no-post]]',
			});
			await privileges.categories.give(['groups:topics:read'], cid, 'guests');
		});
	});

	describe('delete/restore/purge', () => {
		async function createTopicWithReply() {
			const topicPostData = await topics.post({
				uid: voterUid,
				cid: cid,
				title: 'topic to delete/restore/purge',
				content: 'A post to delete/restore/purge',
			});

			const replyData = await topics.reply({
				uid: voterUid,
				tid: topicPostData.topicData.tid,
				timestamp: Date.now(),
				content: 'A post to delete/restore and purge',
			});
			return [topicPostData, replyData];
		}

		let tid;
		let mainPid;
		let replyPid;

		before(async () => {
			const [topicPostData, replyData] = await createTopicWithReply();
			tid = topicPostData.topicData.tid;
			mainPid = topicPostData.postData.pid;
			replyPid = replyData.pid;
			await privileges.categories.give(['groups:purge'], cid, 'registered-users');
		});

		it('should error with invalid data', async () => {
			try {
				await apiPosts.delete({ uid: voterUid }, null);
			} catch (err) {
				return assert.equal(err.message, '[[error:invalid-data]]');
			}
			assert(false);
		});

		it('should error with no-post for posts in topics the user cannot read', async () => {
			const category = await categories.create({ name: 'hidden post category' });
			await privileges.categories.rescind(['groups:topics:read'], category.cid, 'registered-users');
			const { postData } = await topics.post({ uid: globalModUid, cid: category.cid, title: 'hidden topic', content: 'hidden content' });
			const otherUid = await user.create({ username: 'hidden post reader' });
			await assert.rejects(
				apiPosts.restore({ uid: otherUid }, { pid: postData.pid }),
				{ message: '[[error:no-post]]' }
			);
			await assert.rejects(
				apiPosts.delete({ uid: otherUid }, { pid: postData.pid }),
				{ message: '[[error:no-post]]' }
			);
		});

		it('should delete a post', async () => {
			await apiPosts.delete({ uid: voterUid }, { pid: replyPid, tid: tid });
			const isDeleted = await posts.getPostField(replyPid, 'deleted');
			assert.strictEqual(isDeleted, 1);
		});

		it('should not see post content if global mod does not have posts:view_deleted privilege', async () => {
			const uid = await user.create({ username: 'global mod', password: '123456' });
			await groups.join(groups.GLOBAL_MODERATORS, uid);
			await privileges.categories.rescind(['groups:posts:view_deleted'], cid, groups.GLOBAL_MODERATORS);
			const { jar } = await helpers.loginUser('global mod', '123456');
			const { body } = await request.get(`${nconf.get('url')}/api/topic/${tid}`, { jar });
			assert.equal(body.posts[1].content, '[[topic:post-is-deleted]]');
			await privileges.categories.give(['groups:posts:view_deleted'], cid, groups.GLOBAL_MODERATORS);
		});

		it('should restore a post', async () => {
			await apiPosts.restore({ uid: voterUid }, { pid: replyPid, tid: tid });
			const isDeleted = await posts.getPostField(replyPid, 'deleted');
			assert.strictEqual(isDeleted, 0);
		});

		it('should delete topic if last main post is deleted', async () => {
			const data = await topics.post({ uid: voterUid, cid: cid, title: 'test topic', content: 'test topic' });
			await apiPosts.delete({ uid: globalModUid }, { pid: data.postData.pid });
			const deleted = await topics.getTopicField(data.topicData.tid, 'deleted');
			assert.strictEqual(deleted, 1);
		});

		it('should purge posts and purge topic', async () => {
			const [topicPostData, replyData] = await createTopicWithReply();
			await apiPosts.purge({ uid: voterUid }, { pid: replyData.pid });
			await apiPosts.purge({ uid: voterUid }, { pid: topicPostData.postData.pid });
			const pidExists = await posts.exists(replyData.pid);
			assert.strictEqual(pidExists, false);
			const tidExists = await topics.exists(topicPostData.topicData.tid);
			assert.strictEqual(tidExists, false);
		});

		it('should not resurrect a purged topic hash when purging its orphaned posts', async () => {
			const victimUid = await user.create({ username: 'zombie-victim', password: '123456' });
			const replierUid = await user.create({ username: 'zombie-replier', password: '123456' });

			const { topicData } = await topics.post({
				uid: victimUid,
				cid: cid,
				title: 'zombie topic',
				content: 'zombie main post',
			});
			const zombieTid = topicData.tid;
			await topics.reply({
				uid: replierUid,
				tid: zombieTid,
				content: 'zombie reply',
			});

			// Admin purges the topic: the topic hash is deleted but the posts are
			// orphaned in posts:pid (Topics.purge does not purge posts).
			await topics.purge(zombieTid, globalModUid);
			assert.strictEqual(await topics.exists(zombieTid), false);

			// Delete the victim user: this purges the orphaned main post via
			// posts.purge, which must not resurrect the topic hash.
			await user.deleteContent(globalModUid, victimUid);

			// The topic hash must not have been resurrected as a zombie.
			const zombie = await db.getObject(`topic:${zombieTid}`);
			assert.strictEqual(zombie, null, `topic hash was resurrected: ${JSON.stringify(zombie)}`);

			// The global topicCount must reflect the purge and must not drift.
			const globalData = await db.getObject('global');
			const topicCount = parseInt(globalData.topicCount, 10);
			const [actualTopics] = await db.sortedSetsCard(['topics:tid']);
			assert.strictEqual(topicCount, actualTopics,
				`topicCount ${topicCount} != actual topics ${actualTopics}`);
			assert(topicCount >= 0, `topicCount went negative: ${topicCount}`);
		});
	});

	describe('edit', () => {
		let pid;
		let replyPid;
		let tid;
		before(function (done) {
			this.minimumTitleLength = meta.config.minimumTitleLength;
			meta.config.minimumTitleLength = 3;

			topics.post({
				uid: voterUid,
				cid: cid,
				title: 'topic to edit',
				content: 'A post to edit',
				tags: ['nodebb'],
			}, (err, data) => {
				assert.ifError(err);
				pid = data.postData.pid;
				tid = data.topicData.tid;
				topics.reply({
					uid: voterUid,
					tid: tid,
					timestamp: Date.now(),
					content: 'A reply to edit',
				}, (err, data) => {
					assert.ifError(err);
					replyPid = data.pid;
					privileges.categories.give(['groups:posts:edit'], cid, 'registered-users', done);
				});
			});
		});

		after(function () {
			meta.config.minimumTitleLength = this.minimumTitleLength;
		});

		it('should error if user is not logged in', async () => {
			try {
				await apiPosts.edit({ uid: 0 }, { pid: pid, content: 'gg' });
			} catch (err) {
				return assert.equal(err.message, '[[error:not-logged-in]]');
			}
			assert(false);
		});

		it('should error if data is invalid or missing', async () => {
			try {
				await apiPosts.edit({ uid: voterUid }, {});
			} catch (err) {
				return assert.equal(err.message, '[[error:invalid-data]]');
			}
			assert(false);
		});

		it('should error if title is too short', async () => {
			try {
				await apiPosts.edit({ uid: voterUid }, { pid: pid, content: 'edited post content', title: 'a' });
			} catch (err) {
				return assert.equal(err.message, `[[error:title-too-short, ${meta.config.minimumTitleLength}]]`);
			}
			assert(false);
		});

		it('should error if title is too long', async () => {
			const longTitle = new Array(meta.config.maximumTitleLength + 2).join('a');
			try {
				await apiPosts.edit({ uid: voterUid }, { pid: pid, content: 'edited post content', title: longTitle });
			} catch (err) {
				return assert.equal(err.message, `[[error:title-too-long, ${meta.config.maximumTitleLength}]]`);
			}
			assert(false);
		});

		it('should error with too few tags', async () => {
			const oldValue = meta.config.minimumTagsPerTopic;
			meta.config.minimumTagsPerTopic = 1;
			try {
				await apiPosts.edit({ uid: voterUid }, { pid: pid, content: 'edited post content', tags: [] });
			} catch (err) {
				assert.equal(err.message, `[[error:not-enough-tags, ${meta.config.minimumTagsPerTopic}]]`);
				meta.config.minimumTagsPerTopic = oldValue;
				return;
			}
			assert(false);
		});

		it('should error with too many tags', async () => {
			const tags = [];
			for (let i = 0; i < meta.config.maximumTagsPerTopic + 1; i += 1) {
				tags.push(`tag${i}`);
			}
			try {
				await apiPosts.edit({ uid: voterUid }, { pid: pid, content: 'edited post content', tags: tags });
			} catch (err) {
				return assert.equal(err.message, `[[error:too-many-tags, ${meta.config.maximumTagsPerTopic}]]`);
			}
			assert(false);
		});

		it('should error if content is too short', async () => {
			try {
				await apiPosts.edit({ uid: voterUid }, { pid: pid, content: 'e' });
			} catch (err) {
				return assert.equal(err.message, `[[error:content-too-short, ${meta.config.minimumPostLength}]]`);
			}
			assert(false);
		});

		it('should error if content is too long', async () => {
			const longContent = new Array(meta.config.maximumPostLength + 2).join('a');
			try {
				await apiPosts.edit({ uid: voterUid }, { pid: pid, content: longContent });
			} catch (err) {
				return assert.equal(err.message, `[[error:content-too-long, ${meta.config.maximumPostLength}]]`);
			}
			assert(false);
		});

		it('should edit post', async () => {
			const data = await apiPosts.edit({ uid: voterUid }, {
				pid: pid,
				content: 'edited post content',
				title: 'edited title',
				tags: ['edited'],
			});

			assert.strictEqual(data.content, 'edited post content');
			assert.strictEqual(data.editor, voterUid);
			assert.strictEqual(data.topic.title, 'edited title');
			assert.strictEqual(data.topic.tags[0].value, 'edited');
			const res = await db.getObject(`post:${pid}`);
			assert(!res.hasOwnProperty('bookmarks'));
		});

		it('should disallow post editing for new users if post was made past the threshold for editing', async () => {
			meta.config.newbiePostEditDuration = 1;
			await sleep(1000);
			try {
				await apiPosts.edit({ uid: voterUid }, { pid: pid, content: 'edited post content again', title: 'edited title again', tags: ['edited-twice'] });
			} catch (err) {
				assert.equal(err.message, '[[error:post-edit-duration-expired, 1]]');
				meta.config.newbiePostEditDuration = 3600;
				return;
			}
			assert(false);
		});

		it('should edit a deleted post', async () => {
			await apiPosts.delete({ uid: voterUid }, { pid: pid, tid: tid });
			const data = await apiPosts.edit({ uid: voterUid }, { pid: pid, content: 'edited deleted content', title: 'edited deleted title', tags: ['deleted'] });
			assert.equal(data.content, 'edited deleted content');
			assert.equal(data.editor, voterUid);
			assert.equal(data.topic.title, 'edited deleted title');
			assert.equal(data.topic.tags[0].value, 'deleted');
		});

		it('should edit a reply post', async () => {
			const data = await apiPosts.edit({ uid: voterUid }, { pid: replyPid, content: 'edited reply' });
			assert.equal(data.content, 'edited reply');
			assert.equal(data.editor, voterUid);
			assert.equal(data.topic.isMainPost, false);
			assert.equal(data.topic.renamed, false);
		});

		it('should return diffs', (done) => {
			posts.diffs.get(replyPid, 0, (err, data) => {
				assert.ifError(err);
				assert(Array.isArray(data));
				assert(data[0].pid, replyPid);
				assert(data[0].patch);
				done();
			});
		});

		it('should load diffs and reconstruct post', (done) => {
			posts.diffs.load(replyPid, 0, voterUid, (err, data) => {
				assert.ifError(err);
				assert.equal(data.content, 'A reply to edit');
				done();
			});
		});

		it('should not allow guests to view diffs', async () => {
			let err = {};
			try {
				await apiPosts.getDiffs({ uid: 0 }, { pid: 1 });
			} catch (_err) {
				err = _err;
			}
			assert.strictEqual(err.message, '[[error:no-privileges]]');
		});

		it('should not allow registered-users group to view diffs if they do not have the topics:read privilege', async () => {
			await privileges.categories.rescind(['groups:topics:read'], cid, 'registered-users');
			await assert.rejects(
				apiPosts.getDiffs({ uid: voterUid }, { pid: 1 }),
				{ message: '[[error:no-privileges]]' }
			);

			await privileges.categories.give(['groups:topics:read'], cid, 'registered-users');
		});

		it('should allow registered-users group to view diffs', async () => {
			const data = await apiPosts.getDiffs({ uid: 1 }, { pid: 1 });

			assert.strictEqual('boolean', typeof data.editable);
			assert.strictEqual(false, data.editable);

			assert.equal(true, Array.isArray(data.timestamps));
			assert.strictEqual(1, data.timestamps.length);

			assert.equal(true, Array.isArray(data.revisions));
			assert.strictEqual(data.timestamps.length, data.revisions.length);
			['timestamp', 'username'].every(prop => Object.keys(data.revisions[0]).includes(prop));
		});

		it('should not delete first diff of a post', async () => {
			const timestamps = await posts.diffs.list(replyPid);
			await assert.rejects(
				posts.diffs.delete(replyPid, timestamps[0], voterUid),
				{ message: '[[error:invalid-data]]' }
			);
		});

		it('should delete a post diff', async () => {
			await apiPosts.edit({ uid: voterUid }, { pid: replyPid, content: 'another edit has been made' });
			await apiPosts.edit({ uid: voterUid }, { pid: replyPid, content: 'most recent edit' });
			const timestamp = (await posts.diffs.list(replyPid)).pop();
			await posts.diffs.delete(replyPid, timestamp, voterUid);
			const differentTimestamp = (await posts.diffs.list(replyPid)).pop();
			assert.notStrictEqual(timestamp, differentTimestamp);
		});

		it('should load (oldest) diff and reconstruct post correctly after a diff deletion', async () => {
			const data = await posts.diffs.load(replyPid, 0, voterUid);
			assert.strictEqual(data.content, 'A reply to edit');
		});
	});

	describe('move', () => {
		let replyPid;
		let tid;
		let moveTid;

		before(async () => {
			const topic1 = await topics.post({
				uid: voterUid,
				cid: cid,
				title: 'topic 1',
				content: 'some content',
			});
			tid = topic1.topicData.tid;
			const topic2 = await topics.post({
				uid: voterUid,
				cid: cid,
				title: 'topic 2',
				content: 'some content',
			});
			moveTid = topic2.topicData.tid;

			const reply = await topics.reply({
				uid: voterUid,
				tid: tid,
				timestamp: Date.now(),
				content: 'A reply to move',
			});
			replyPid = reply.pid;
		});

		it('should error if uid is not logged in', async () => {
			try {
				await apiPosts.move({ uid: 0 }, {});
			} catch (err) {
				return assert.equal(err.message, '[[error:not-logged-in]]');
			}
			assert(false);
		});

		it('should error if data is invalid', async () => {
			try {
				await apiPosts.move({ uid: globalModUid }, {});
			} catch (err) {
				return assert.equal(err.message, '[[error:invalid-data]]');
			}
			assert(false);
		});

		it('should error if user does not have move privilege', async () => {
			try {
				await apiPosts.move({ uid: voterUid }, { pid: replyPid, tid: moveTid });
			} catch (err) {
				return assert.equal(err.message, '[[error:no-privileges]]');
			}
			assert(false);
		});

		it('should move a post', async () => {
			await apiPosts.move({ uid: globalModUid }, { pid: replyPid, tid: moveTid });
			const tid = await posts.getPostField(replyPid, 'tid');
			assert(tid, moveTid);
		});

		it('should fail to move post if not moderator of target category', async () => {
			const cat1 = await categories.create({ name: 'Test Category', description: 'Test category created by testing script' });
			const cat2 = await categories.create({ name: 'Test Category', description: 'Test category created by testing script' });
			const result = await apiTopics.create({ uid: globalModUid }, { title: 'target topic', content: 'queued topic', cid: cat2.cid });
			const modUid = await user.create({ username: 'modofcat1' });
			const userPrivilegeList = await privileges.categories.getUserPrivilegeList();
			await privileges.categories.give(userPrivilegeList, cat1.cid, modUid);
			let err;
			try {
				await apiPosts.move({ uid: modUid }, { pid: replyPid, tid: result.tid });
			} catch (_err) {
				err = _err;
			}
			assert.strictEqual(err.message, '[[error:no-privileges]]');
		});
	});

	describe('getPostSummaryByPids', () => {
		it('should return empty array for empty pids', (done) => {
			posts.getPostSummaryByPids([], 0, {}, (err, data) => {
				assert.ifError(err);
				assert.equal(data.length, 0);
				done();
			});
		});

		it('should get post summaries', (done) => {
			posts.getPostSummaryByPids([postData.pid], 0, {}, (err, data) => {
				assert.ifError(err);
				assert(data[0].user);
				assert(data[0].topic);
				assert(data[0].category);
				done();
			});
		});
	});

	it('should get recent poster uids', (done) => {
		topics.reply({
			uid: voterUid,
			tid: topicData.tid,
			timestamp: Date.now(),
			content: 'some content',
		}, (err) => {
			assert.ifError(err);
			posts.getRecentPosterUids(0, 1, (err, uids) => {
				assert.ifError(err);
				assert(Array.isArray(uids));
				assert.equal(uids.length, 2);
				assert.equal(uids[0], voterUid);
				done();
			});
		});
	});

	describe('parse', () => {
		it('should not crash and return falsy if post data is falsy', (done) => {
			posts.parsePost(null, (err, postData) => {
				assert.ifError(err);
				assert.strictEqual(postData, null);
				done();
			});
		});

		it('should store post content in cache', (done) => {
			const oldValue = process.env.NODE_ENV;
			process.env.NODE_ENV = 'production';
			const postData = {
				pid: 9999,
				content: 'some post content',
			};
			posts.parsePost(postData, (err) => {
				assert.ifError(err);
				posts.parsePost(postData, (err) => {
					assert.ifError(err);
					process.env.NODE_ENV = oldValue;
					done();
				});
			});
		});

		it('should sanitize content injected by a parse.post hook running after core', async () => {
			const method = async (data) => {
				data.postData.content += ' <img src="https://example.com/x" onerror="alert(1)"><script>alert(2)</script>';
				return data;
			};
			plugins.hooks.register('test-late-sanitize', {
				hook: 'filter:parse.post',
				priority: 99,
				method,
			});
			try {
				const parsed = await posts.parsePost({ pid: 987654, content: 'hello' });
				assert.ok(!parsed.content.includes('onerror'), `unsanitized handler survived: ${parsed.content}`);
				assert.ok(!parsed.content.includes('<script>'), `script survived: ${parsed.content}`);
			} finally {
				plugins.hooks.unregister('test-late-sanitize', 'filter:parse.post', method);
				posts.clearCachedPost(987654);
			}
		});

		it('should parse signature and remove links and images', (done) => {
			meta.config['signatures:disableLinks'] = 1;
			meta.config['signatures:disableImages'] = 1;
			const userData = {
				signature: '<img src="boop"/><a href="link">test</a> derp',
			};

			posts.parseSignature(userData, 1, (err, data) => {
				assert.ifError(err);
				assert.equal(data.userData.signature, 'test derp');
				meta.config['signatures:disableLinks'] = 0;
				meta.config['signatures:disableImages'] = 0;
				done();
			});
		});

		it('should turn relative links in post body to absolute urls', (done) => {
			const nconf = require('nconf');
			const content = '<a href="/users">test</a> <a href="//youtube.com">youtube</a>';
			const parsedContent = posts.relativeToAbsolute(content, posts.urlRegex);
			assert.equal(parsedContent, `<a href="${nconf.get('base_url')}/users">test</a> <a href="${nconf.get('url_parsed').protocol}//youtube.com/">youtube</a>`);
			done();
		});

		it('should turn relative links in post body to absolute urls', (done) => {
			const nconf = require('nconf');
			const content = '<a href="/users">test</a> <a href="//youtube.com">youtube</a> some test <img src="/path/to/img"/>';
			let parsedContent = posts.relativeToAbsolute(content, posts.urlRegex);
			parsedContent = posts.relativeToAbsolute(parsedContent, posts.imgRegex);
			assert.equal(parsedContent, `<a href="${nconf.get('base_url')}/users">test</a> <a href="${nconf.get('url_parsed').protocol}//youtube.com/">youtube</a> some test <img src="${nconf.get('base_url')}/path/to/img"/>`);
			done();
		});
	});

	describe('socket/api methods', () => {
		let pid;
		before((done) => {
			topics.reply({
				uid: voterUid,
				tid: topicData.tid,
				timestamp: Date.now(),
				content: 'raw content',
			}, (err, postData) => {
				assert.ifError(err);
				pid = postData.pid;
				privileges.categories.rescind(['groups:topics:read'], cid, 'guests', done);
			});
		});

		it('should error with invalid data', async () => {
			try {
				await apiTopics.reply({ uid: 0 }, null);
				assert(false);
			} catch (err) {
				assert.equal(err.message, '[[error:invalid-data]]');
			}
		});

		it('should error with invalid tid', async () => {
			try {
				await apiTopics.reply({ uid: 0 }, { tid: 0, content: 'derp' });
				assert(false);
			} catch (err) {
				assert.equal(err.message, '[[error:invalid-data]]');
			}
		});

		it('should fail to get raw post because of privilege', async () => {
			const content = await apiPosts.getRaw({ uid: 0 }, { pid });
			assert.strictEqual(content, null);
		});

		it('should fail to get raw post because post is deleted', async () => {
			await posts.setPostField(pid, 'deleted', 1);
			const content = await apiPosts.getRaw({ uid: voteeUid }, { pid });
			assert.strictEqual(content, null);
		});

		it('should allow privileged users to view the deleted post\'s raw content', async () => {
			await posts.setPostField(pid, 'deleted', 1);
			const content = await apiPosts.getRaw({ uid: globalModUid }, { pid });
			assert.strictEqual(content, 'raw content');
		});

		it('should get raw post content', async () => {
			await posts.setPostField(pid, 'deleted', 0);
			const postContent = await apiPosts.getRaw({ uid: voterUid }, { pid });
			assert.equal(postContent, 'raw content');
		});

		it('should get post', async () => {
			const postData = await apiPosts.get({ uid: voterUid }, { pid });
			assert(postData);
		});

		it('should get post summary', async () => {
			const summary = await apiPosts.getSummary({ uid: voterUid }, { pid });
			assert(summary);
		});

		it('should get raw post content', async () => {
			const postContent = await socketPosts.getRawPost({ uid: voterUid }, pid);
			assert.equal(postContent, 'raw content');
		});

		it('should get post summary by index', async () => {
			const summary = await socketPosts.getPostSummaryByIndex({ uid: voterUid }, {
				index: 1,
				tid: topicData.tid,
			});
			assert(summary);
		});

		it('should get post timestamp by index', async () => {
			const timestamp = await socketPosts.getPostTimestampByIndex({ uid: voterUid }, {
				index: 1,
				tid: topicData.tid,
			});
			assert(utils.isNumber(timestamp));
		});

		it('should get post summary and timestamp by index with sort', async () => {
			const result = await topics.post({
				uid: voterUid,
				cid: cid,
				title: 'topic for sorted navigation',
				content: 'main post',
			});
			await apiTopics.reply({ uid: voterUid }, { tid: result.topicData.tid, content: 'first reply' });
			await sleep(5);
			const lastReply = await apiTopics.reply({ uid: voterUid }, { tid: result.topicData.tid, content: 'second reply' });

			const timestamp = await socketPosts.getPostTimestampByIndex({ uid: voterUid }, {
				index: 1,
				tid: result.topicData.tid,
				sort: 'newest_to_oldest',
			});
			assert.strictEqual(timestamp, lastReply.timestamp);

			const summary = await socketPosts.getPostSummaryByIndex({ uid: voterUid }, {
				index: 1,
				tid: result.topicData.tid,
				sort: 'newest_to_oldest',
			});
			assert.strictEqual(summary.pid, lastReply.pid);
		});

		it('should get post timestamp by index', async () => {
			const summary = await socketPosts.getPostSummaryByPid({ uid: voterUid }, {
				pid: pid,
			});
			assert(summary);
		});

		it('should get pid index', async () => {
			const index = await socketPosts.getPidIndex({ uid: voterUid }, { pid: pid, topicPostSort: 'oldest_to_newest' });
			assert.equal(index, 4);
		});

		it('should get pid index', async () => {
			const index = await apiPosts.getIndex({ uid: voterUid }, { pid: pid, sort: 'oldest_to_newest' });
			assert.strictEqual(index, 4);
		});

		it('should ignore a sort that is not a string', async () => {
			const index = await apiPosts.getIndex({ uid: voterUid }, { pid: pid, sort: [].sort });
			assert.strictEqual(index, 4);
		});

		it('should get pid index in reverse', async () => {
			const postData = await topics.reply({
				uid: voterUid,
				tid: topicData.tid,
				content: 'raw content',
			});

			const index = await apiPosts.getIndex({ uid: voterUid }, { pid: postData.pid, sort: 'newest_to_oldest' });
			assert.equal(index, 1);
		});

		describe('deleted topic posts', () => {
			let tid;
			let pidInDeletedTopic;
			before(async () => {
				const { topicData } = await topics.post({
					uid: globalModUid,
					cid,
					title: 'just a topic for deleted tests',
					content: `post content in deleted topic`,
					deleted: 1,
				});
				tid = topicData.tid;
				pidInDeletedTopic = topicData.mainPid;
			});

			it('should not get post if the topic is deleted', async () => {
				const results = await Promise.all([
					apiPosts.get({ uid: voterUid }, { pid: pidInDeletedTopic }),
					apiPosts.getIndex({ uid: voterUid }, { pid: pidInDeletedTopic, sort: 'oldest_to_newest' }),
					apiPosts.getRaw({ uid: voterUid }, { pid: pidInDeletedTopic }),
					apiPosts.getSummary({ uid: voterUid }, { pid: pidInDeletedTopic }),
				]);
				assert.deepStrictEqual(results, [null, null, null, null]);
			});

			it('should get post if called by globalMod', async () => {
				const results = await Promise.all([
					apiPosts.get({ uid: globalModUid }, { pid: pidInDeletedTopic }),
					apiPosts.getIndex({ uid: globalModUid }, { pid: pidInDeletedTopic, sort: 'oldest_to_newest' }),
					apiPosts.getRaw({ uid: globalModUid }, { pid: pidInDeletedTopic }),
					apiPosts.getSummary({ uid: globalModUid }, { pid: pidInDeletedTopic }),
				]);
				assert(results.every(result => result !== null));
			});
		});

	});

	describe('filterPidsByCid', () => {
		it('should return pids as is if cid is falsy', (done) => {
			posts.filterPidsByCid([1, 2, 3], null, (err, pids) => {
				assert.ifError(err);
				assert.deepEqual([1, 2, 3], pids);
				done();
			});
		});

		it('should filter pids by single cid', (done) => {
			posts.filterPidsByCid([postData.pid, 100, 101], cid, (err, pids) => {
				assert.ifError(err);
				assert.deepEqual([postData.pid], pids);
				done();
			});
		});

		it('should filter pids by multiple cids', (done) => {
			posts.filterPidsByCid([postData.pid, 100, 101], [cid, 2, 3], (err, pids) => {
				assert.ifError(err);
				assert.deepEqual([postData.pid], pids);
				done();
			});
		});

		it('should filter pids by multiple cids', (done) => {
			posts.filterPidsByCid([postData.pid, 100, 101], [cid], (err, pids) => {
				assert.ifError(err);
				assert.deepEqual([postData.pid], pids);
				done();
			});
		});
	});

	it('should error if user does not exist', (done) => {
		user.isReadyToPost(21123123, 1, (err) => {
			assert.equal(err.message, '[[error:no-user]]');
			done();
		});
	});

	describe('post queue', () => {
		let uid;
		let queueId;
		let topicQueueId;
		let jar;
		before((done) => {
			meta.config.postQueue = 1;
			user.create({ username: 'newuser' }, (err, _uid) => {
				assert.ifError(err);
				uid = _uid;
				done();
			});
		});

		after((done) => {
			meta.config.postQueue = 0;
			meta.config.groupsExemptFromPostQueue = [];
			done();
		});

		it('should add topic to post queue', async () => {
			const result = await apiTopics.create({ uid: uid }, { title: 'should be queued', content: 'queued topic content', cid: cid });
			assert.strictEqual(result.queued, true);
			assert.equal(result.message, '[[success:post-queued]]');
			topicQueueId = result.id;
		});

		it('should add reply to post queue', async () => {
			const result = await apiTopics.reply({ uid: uid }, { content: 'this is a queued reply', tid: topicData.tid });
			assert.strictEqual(result.queued, true);
			assert.equal(result.message, '[[success:post-queued]]');
			queueId = result.id;
		});

		it('should load queued posts', async () => {
			({ jar } = await helpers.loginUser('globalmod', 'globalmodpwd'));
			const { body } = await request.get(`${nconf.get('url')}/api/post-queue`, { jar });
			const { posts } = body;
			assert.equal(posts[0].type, 'topic');
			assert.equal(posts[0].data.content, 'queued topic content');
			assert.equal(posts[1].type, 'reply');
			assert.equal(posts[1].data.content, 'this is a queued reply');
			assert(!Object.hasOwn(posts[0].data, 'req'));
		});

		it('should load queued posts for a category moderator', async () => {
			const modUid = await user.create({ username: 'queuecatmod', password: 'queuecatmodpwd' });
			await privileges.categories.give(['moderate'], cid, modUid);
			const { jar: modJar } = await helpers.loginUser('queuecatmod', 'queuecatmodpwd');
			const { body } = await request.get(`${nconf.get('url')}/api/post-queue`, { jar: modJar });
			const ids = body.posts.map(p => p.id);
			assert(ids.includes(topicQueueId));
			assert(ids.includes(queueId));
			await privileges.categories.rescind(['moderate'], cid, modUid);
		});

		it('should error if data is invalid', async () => {
			await assert.rejects(
				apiPosts.editQueuedPost({ uid: globalModUid }, null),
				{ message: '[[error:invalid-data]]' },
			);
		});

		it('should edit post in queue', async () => {
			await apiPosts.editQueuedPost({ uid: globalModUid }, { id: queueId, content: 'newContent' });
			const { body } = await request.get(`${nconf.get('url')}/api/post-queue`, { jar });
			const { posts } = body;
			assert.equal(posts[1].type, 'reply');
			assert.equal(posts[1].data.content, 'newContent');
		});

		it('should edit topic title in queue', async () => {
			await apiPosts.editQueuedPost({ uid: globalModUid }, { id: topicQueueId, title: 'new topic title' });
			const { body } = await request.get(`${nconf.get('url')}/api/post-queue`, { jar });
			const { posts } = body;
			assert.equal(posts[0].type, 'topic');
			assert.equal(posts[0].data.title, 'new topic title');
		});

		it('should edit topic category in queue', async () => {
			const { cid: targetCid } = await categories.create({ name: 'Queue Retarget Target' });
			await apiPosts.editQueuedPost({ uid: globalModUid }, { id: topicQueueId, cid: targetCid });
			const { body } = await request.get(`${nconf.get('url')}/api/post-queue`, { jar });
			const { posts } = body;
			assert.equal(posts[0].type, 'topic');
			assert.equal(posts[0].data.cid, targetCid);
			await apiPosts.editQueuedPost({ uid: globalModUid }, { id: topicQueueId, cid: cid });
		});


		it('should fail to approve self post', async () => {
			const { id, queued} = await apiTopics.create({ uid: uid }, { title: 'should be queued', content: 'queued topic content', cid });
			assert.strictEqual(queued, true);

			await assert.rejects(
				apiPosts.acceptQueuedPost({ uid: uid }, { id: id }),
				{ message: '[[error:no-post]]' },
			);
			// junk cids are rejected by validation now; use a title edit to exercise a benign edit
			await apiPosts.editQueuedPost({ uid: uid }, { id: id, title: 'edited by owner' });
			await assert.rejects(
				apiPosts.acceptQueuedPost({ uid: uid }, { id: id }),
				{ message: '[[error:no-post]]' },
			);
		});

		it('should prevent regular users from approving posts', async () => {
			// Restricted and missing queue entries respond identically (no existence oracle)
			await assert.rejects(
				apiPosts.acceptQueuedPost({ uid: uid }, { id: queueId }),
				{ message: '[[error:no-post]]' },
			);
		});

		it('should fail if there is no data', async () => {
			for (const method of ['acceptQueuedPost', 'removeQueuedPost', 'notifyQueuedPostOwner']) {
				// eslint-disable-next-line no-await-in-loop
				await assert.rejects(apiPosts[method]({ uid: uid }, null), { message: '[[error:invalid-data]]' });
			}
		});

		it('should prevent regular users from approving non existing posts', async () => {
			await assert.rejects(
				apiPosts.acceptQueuedPost({ uid: uid }, { id: 123123 }),
				{ message: '[[error:no-post]]' },
			);
		});

		it('should accept queued posts and submit', async () => {
			const ids = await db.getSortedSetRange('post:queue', 0, -1);
			await apiPosts.acceptQueuedPost({ uid: globalModUid }, { id: ids[0] });
			await apiPosts.acceptQueuedPost({ uid: globalModUid }, { id: ids[1] });
		});

		it('should not crash if id does not exist', async () => {
			await assert.rejects(
				apiPosts.removeQueuedPost({ uid: globalModUid }, { id: '123123123' }),
				{ message: '[[error:no-post]]' },
			);
		});

		it('should bypass post queue if user is in exempt group', async () => {
			const oldValue = meta.config.groupsExemptFromPostQueue;
			meta.config.groupsExemptFromPostQueue = ['registered-users'];
			const uid = await user.create({ username: 'mergeexemptuser' });
			const result = await apiTopics.create({ uid: uid, emit: () => {} }, { title: 'should not be queued', content: 'topic content', cid: cid });
			assert.strictEqual(result.title, 'should not be queued');
			meta.config.groupsExemptFromPostQueue = oldValue;
		});

		it('should update queued post\'s topic if target topic is merged', async () => {
			const uid = await user.create({ username: 'mergetestsuser' });
			const result1 = await apiTopics.create({ uid: globalModUid }, { title: 'topic A', content: 'topic A content', cid: cid });
			const result2 = await apiTopics.create({ uid: globalModUid }, { title: 'topic B', content: 'topic B content', cid: cid });

			const result = await apiTopics.reply({ uid: uid }, { content: 'the moved queued post', tid: result1.tid });

			await topics.merge([
				result1.tid, result2.tid,
			], globalModUid, { mainTid: result2.tid });

			let postData = await posts.getQueuedPosts();
			postData = postData.filter(p => parseInt(p.data.tid, 10) === parseInt(result2.tid, 10));
			assert.strictEqual(postData.length, 1);
			assert.strictEqual(postData[0].data.content, 'the moved queued post');
			assert.strictEqual(postData[0].data.tid, result2.tid);
		});

		it('should not translate queued topic title & content', async () => {
			const text = '[[global:403.login, javascript:alert(document.domain)]]';
			const result = await apiTopics.create({ uid: uid }, {
				cid: cid,
				title: text,
				content: text,
			});
			const { body } = await request.get(`${nconf.get('url')}/post-queue/${result.id}`, { jar });
			// should not contain the translated message
			assert(body.indexOf('Perhaps you should') === -1);
		});

		it('should merge notifications for multiple queued posts from the same user', async () => {
			const queueUid = await user.create({ username: 'queuemerger' });
			await apiTopics.reply({ uid: queueUid }, { content: 'first queued reply', tid: topicData.tid });
			await sleep(5);
			await apiTopics.reply({ uid: queueUid }, { content: 'second queued reply', tid: topicData.tid });

			const { unread } = await helpers.waitFor(async () => {
				const notifs = await user.notifications.get(globalModUid);
				const queued = notifs.unread.filter(n => n && n.type === 'post-queue' && n.mergeId && n.mergeId.endsWith(`-uid-${queueUid}`));
				return queued.length === 1 ? notifs : undefined;
			});
			const queued = unread.filter(n => n && n.type === 'post-queue' && n.mergeId && n.mergeId.endsWith(`-uid-${queueUid}`));
			assert.strictEqual(queued.length, 1);
		});
	});

	describe('post editors', () => {
		it('should fail with invalid data', async () => {
			await assert.rejects(
				socketPosts.saveEditors({ uid: 0 }, {
					pid: 1,
					uids: [1],
				}),
				{ message: '[[error:no-privileges]]' },
			);
			await assert.rejects(
				socketPosts.saveEditors({ uid: 0 }, null),
				{ message: '[[error:invalid-data]]' },
			);
			await assert.rejects(
				socketPosts.saveEditors({ uid: 0 }, {
					pid: null,
					uids: [1],
				}),
				{ message: '[[error:invalid-data]]' },
			);
			await assert.rejects(
				socketPosts.saveEditors({ uid: 0 }, {
					pid: 1,
					uids: null,
				}),
				{ message: '[[error:invalid-data]]' },
			);

			await assert.rejects(
				socketPosts.getEditors({ uid: 0 }, null),
				{ message: '[[error:invalid-data]]' },
			);

			await assert.rejects(
				socketPosts.saveEditors({ uid: 0 }, { pid: null }),
				{ message: '[[error:invalid-data]]' },
			);
		});

		it('should add another user to post editors', async () => {
			const ownerUid = await user.create({ username: 'owner user' });
			const editorUid = await user.create({ username: 'editor user' });
			const oldValue = meta.config.trackIpPerPost;
			meta.config.trackIpPerPost = 1;
			const topic = await topics.post({
				uid: ownerUid,
				cid,
				title: 'just a topic for multi editor testing',
				content: `Some text here for the OP`,
				req: {
					ip: '127.0.0.1',
				},
			});
			const { pid } = topic.postData;
			await socketPosts.saveEditors({ uid: ownerUid }, {
				pid: pid,
				uids: [editorUid],
			});

			const { users } = await socketPosts.getEditors({ uid: ownerUid }, { pid: pid });
			assert.strictEqual(users[0].username, 'editor user');

			const result = await apiPosts.edit({ uid: editorUid }, { pid, content: 'edited by editor' });
			assert.strictEqual(Object.hasOwn(result, 'ip'), false);
			const content = await posts.getPostField(pid, 'content');
			assert.strictEqual(content, 'edited by editor');

			meta.config.trackIpPerPost = oldValue;
		});

		it('should allow members of an editor group to edit the post', async () => {
			const ownerUid = await user.create({ username: 'group owner user' });
			const memberUid = await user.create({ username: 'group editor user' });
			const outsiderUid = await user.create({ username: 'not a group member' });
			await groups.create({ name: 'editors-test-group' });
			await groups.join('editors-test-group', memberUid);

			const topic = await topics.post({
				uid: ownerUid,
				cid,
				title: 'a topic for group editor testing',
				content: 'Some text here for the OP',
			});
			const { pid } = topic.postData;
			await socketPosts.saveEditors({ uid: ownerUid }, {
				pid: pid,
				uids: [],
				groups: ['editors-test-group'],
			});

			const { groups: groupNames } = await socketPosts.getEditors({ uid: ownerUid }, { pid: pid });
			assert.deepStrictEqual(groupNames, ['editors-test-group']);
			assert(await db.isSortedSetMember('group:editors-test-group:editor:pids', pid));

			await apiPosts.edit({ uid: memberUid }, { pid, content: 'edited by group member' });
			assert.strictEqual(await posts.getPostField(pid, 'content'), 'edited by group member');

			const canEdit = await privileges.posts.canEdit(pid, outsiderUid);
			assert.strictEqual(canEdit.flag, false);
		});

		it('should not leave an unhandled rejection if pid is an object', async () => {
			let unhandled = 0;
			const count = () => { unhandled += 1; };
			process.on('unhandledRejection', count);
			await assert.rejects(privileges.posts.canEdit({ toString: 1 }, 1), TypeError);
			await sleep(50);
			process.off('unhandledRejection', count);
			assert.strictEqual(unhandled, 0);
		});

		it('should keep group editors working when the group is renamed', async () => {
			const ownerUid = await user.create({ username: 'rename owner user' });
			const memberUid = await user.create({ username: 'rename editor user' });
			await groups.create({ name: 'editors-rename-group' });
			await groups.join('editors-rename-group', memberUid);

			const topic = await topics.post({
				uid: ownerUid,
				cid,
				title: 'a topic for group rename testing',
				content: 'Some text here for the OP',
			});
			const { pid } = topic.postData;
			await socketPosts.saveEditors({ uid: ownerUid }, {
				pid: pid,
				uids: [],
				groups: ['editors-rename-group'],
			});

			await groups.update('editors-rename-group', { name: 'editors-renamed-group' });

			const { groups: groupNames } = await socketPosts.getEditors({ uid: ownerUid }, { pid: pid });
			assert.deepStrictEqual(groupNames, ['editors-renamed-group']);
			assert(await db.isSortedSetMember('group:editors-renamed-group:editor:pids', pid));
			assert(!await db.exists('group:editors-rename-group:editor:pids'));

			const canEdit = await privileges.posts.canEdit(pid, memberUid);
			assert.strictEqual(canEdit.flag, true);
		});

		it('should remove group from post editors when the group is deleted', async () => {
			const ownerUid = await user.create({ username: 'delete owner user' });
			await groups.create({ name: 'editors-delete-group' });

			const topic = await topics.post({
				uid: ownerUid,
				cid,
				title: 'a topic for group delete testing',
				content: 'Some text here for the OP',
			});
			const { pid } = topic.postData;
			await socketPosts.saveEditors({ uid: ownerUid }, {
				pid: pid,
				uids: [],
				groups: ['editors-delete-group'],
			});

			await groups.destroy('editors-delete-group');

			const { groups: groupNames } = await socketPosts.getEditors({ uid: ownerUid }, { pid: pid });
			assert.deepStrictEqual(groupNames, []);
			assert(!await db.exists('group:editors-delete-group:editor:pids'));
		});

		it('should clean up editor groups when the post is purged', async () => {
			const ownerUid = await user.create({ username: 'purge owner user' });
			await groups.create({ name: 'editors-purge-group' });

			const topic = await topics.post({
				uid: ownerUid,
				cid,
				title: 'a topic for group purge testing',
				content: 'Some text here for the OP',
			});
			const { pid } = topic.postData;
			await socketPosts.saveEditors({ uid: ownerUid }, {
				pid: pid,
				uids: [],
				groups: ['editors-purge-group'],
			});

			await posts.purge([pid], ownerUid);

			assert(!await db.exists(`pid:${pid}:editors:groups`));
			assert(!await db.isSortedSetMember('group:editors-purge-group:editor:pids', pid));
		});

		it('should not save privilege or non-existent groups as editors', async () => {
			const ownerUid = await user.create({ username: 'filter owner user' });
			const topic = await topics.post({
				uid: ownerUid,
				cid,
				title: 'a topic for group filter testing',
				content: 'Some text here for the OP',
			});
			const { pid } = topic.postData;
			await socketPosts.saveEditors({ uid: ownerUid }, {
				pid: pid,
				uids: [],
				groups: ['cid:0:privileges:admin:admincp', 'guests', 'does-not-exist-group'],
			});

			const { groups: groupNames } = await socketPosts.getEditors({ uid: ownerUid }, { pid: pid });
			assert.deepStrictEqual(groupNames, []);
		});
	});

	describe('editing posts in locked topics', () => {
		let ownerUid;
		let pid;

		before(async () => {
			ownerUid = await user.create({ username: 'locked topic owner' });
			const topic = await topics.post({
				uid: ownerUid,
				cid,
				title: 'a topic that gets locked',
				content: 'Some text here for the OP',
			});
			pid = topic.postData.pid;
			await topics.setTopicField(topic.topicData.tid, 'locked', 1);
		});

		it('should not allow the owner to edit a post in a locked topic', async () => {
			const { flag, message } = await privileges.posts.canEdit(pid, ownerUid);
			assert.strictEqual(flag, false);
			assert.strictEqual(message, '[[error:topic-locked]]');
		});

		it('should let a plugin grant edit access by unsetting isLocked', async () => {
			const method = (data) => {
				assert.strictEqual(data.isLocked, true);
				data.isLocked = false;
				return data;
			};
			plugins.hooks.register('test-edit-locked', {
				hook: 'filter:privileges.posts.edit',
				method: method,
			});
			try {
				const { flag } = await privileges.posts.canEdit(pid, ownerUid);
				assert.strictEqual(flag, true);
			} finally {
				plugins.hooks.unregister('test-edit-locked', 'filter:privileges.posts.edit', method);
			}
		});

		it('should not allow the owner to delete a post in a locked topic', async () => {
			const { flag, message } = await privileges.posts.canDelete(pid, ownerUid);
			assert.strictEqual(flag, false);
			assert.strictEqual(message, '[[error:topic-locked]]');
		});

		it('should let a plugin grant delete access by unsetting isLocked', async () => {
			const method = (data) => {
				assert.strictEqual(data.isLocked, true);
				data.isLocked = false;
				return data;
			};
			plugins.hooks.register('test-delete-locked', {
				hook: 'filter:privileges.posts.delete',
				method: method,
			});
			try {
				const { flag } = await privileges.posts.canDelete(pid, ownerUid);
				assert.strictEqual(flag, true);
			} finally {
				plugins.hooks.unregister('test-delete-locked', 'filter:privileges.posts.delete', method);
			}
		});
	});

	describe('Topic Backlinks', () => {
		let tid1;
		before(async () => {
			tid1 = await topics.post({
				uid: 1,
				cid,
				title: 'Topic backlink testing - topic 1',
				content: 'Some text here for the OP',
			});
			tid1 = tid1.topicData.tid;
		});

		describe('.syncBacklinks()', () => {
			it('should error on invalid data', async () => {
				await assert.rejects(
					topics.syncBacklinks(),
					{ message: '[[error:invalid-data]]' },
				);
			});

			it('should do nothing if the post does not contain a link to a topic', async () => {
				const backlinks = await topics.syncBacklinks({
					content: 'This is a post\'s content',
				});

				assert.strictEqual(backlinks, 0);
			});

			it('should create a backlink if it detects a topic link in a post', async () => {
				const count = await topics.syncBacklinks({
					pid: 2,
					content: `This is a link to [topic 1](${nconf.get('url')}/topic/1/abcdef)`,
				});
				const events = await topics.events.get(1, 1);
				const backlinks = await db.getSortedSetMembers('pid:2:backlinks');

				assert.strictEqual(count, 1);
				assert(events);
				assert.strictEqual(events.length, 1);
				assert(backlinks);
				assert(backlinks.includes('1'));
			});

			it('should remove the backlink (but keep the event) if the post no longer contains a link to a topic', async () => {
				const count = await topics.syncBacklinks({
					pid: 2,
					content: 'This is a link to [nothing](http://example.org)',
				});
				const events = await topics.events.get(1, 1);
				const backlinks = await db.getSortedSetMembers('pid:2:backlinks');

				assert.strictEqual(count, 0);
				assert.strictEqual(events.length, 1);
				assert.strictEqual(backlinks.length, 0);
			});

			it('should not detect backlinks if they are in quotes', async () => {
				const content = `
					@baris said in [ok testing backlinks](/post/32145):
					> here is a back link to a topic
					>
					>
					> This is a link to [topic 1](${nconf.get('url')}/topic/1/abcdef

					This should not generate backlink
				`;
				const count = await topics.syncBacklinks({
					pid: 2,
					content: content,
				});

				const backlinks = await db.getSortedSetMembers('pid:2:backlinks');

				assert.strictEqual(count, 0);
				assert(backlinks);
				assert.strictEqual(backlinks.length, 0);
			});

			it('should not create a wrong backlink to topic/1 with AP topic url', async () => {
				const { postData } = await topics.post({
					uid: 1,
					cid,
					title: 'Topic backlink testing - topic 2',
					content: `testing ${nconf.get('url')}/topic/1aef954c-d0dc-45cf-acf2-e3a59f6cc134/foo`,
				});
				const backlinks = await db.getSortedSetMembers(`pid:${postData.pid}:backlinks`);
				assert.strictEqual(backlinks.length, 0);
			});
		});

		describe('integration tests', () => {
			it('should create a topic event in the referenced topic', async () => {
				const topic = await topics.post({
					uid: 1,
					cid,
					title: 'Topic backlink testing - topic 2',
					content: `Some text here for the OP &ndash; ${nconf.get('url')}/topic/${tid1}`,
				});

				const events = await topics.events.get(tid1, 1);
				assert(events);
				assert.strictEqual(events.length, 1);
				assert.strictEqual(events[0].type, 'backlink');
				assert.strictEqual(parseInt(events[0].uid, 10), 1);
				assert.strictEqual(events[0].href, `/post/${topic.postData.pid}`);
			});

			it('should not create a topic event if referenced topic is the same as current topic', async () => {
				await topics.reply({
					uid: 1,
					tid: tid1,
					content: `Referencing itself &ndash; ${nconf.get('url')}/topic/${tid1}`,
				});

				const events = await topics.events.get(tid1, 1);
				assert(events);
				assert.strictEqual(events.length, 1); // should still equal 1
			});

			it('should not show backlink events if the feature is disabled', async () => {
				meta.config.topicBacklinks = 0;

				await topics.post({
					uid: 1,
					cid,
					title: 'Topic backlink testing - topic 3',
					content: `Some text here for the OP &ndash; ${nconf.get('url')}/topic/${tid1}`,
				});

				const events = await topics.events.get(tid1, 1);
				assert(events);
				assert.strictEqual(events.length, 0);
			});
		});
	});
});

describe('Post edit broadcasts', () => {
	let ownerUid;
	let moderatorUid;
	let cid;

	before(async () => {
		ownerUid = await user.create({ username: `edit-owner-${utils.generateUUID()}` });
		moderatorUid = await user.create({ username: `edit-moderator-${utils.generateUUID()}` });
		({ cid } = await categories.create({ name: `edit-race-${utils.generateUUID()}` }));
		await groups.join(groups.GLOBAL_MODERATORS, moderatorUid);
	});

	it('should not broadcast an edit to the topic room after a concurrent deletion', async () => {
		const { postData } = await topics.post({
			uid: ownerUid,
			cid,
			title: 'Concurrent edit and delete',
			content: 'Original post content',
		});
		const emitted = [];
		const originalIn = websockets.in;
		const originalGetPostData = posts.getPostData;
		let intercept = true;

		websockets.in = room => ({
			emit: (event) => {
				emitted.push({ room: String(room), event });
			},
		});
		posts.getPostData = async (pid) => {
			const data = await originalGetPostData(pid);
			if (intercept && String(pid) === String(postData.pid)) {
				intercept = false;
				const staleData = { ...data, deleted: 0 };
				await posts.delete(postData.pid, moderatorUid);
				return staleData;
			}
			return data;
		};

		try {
			await apiPosts.edit({ uid: ownerUid }, {
				pid: postData.pid,
				title: 'Edited after concurrent deletion',
				content: 'This must stay out of the topic room',
			});
		} finally {
			posts.getPostData = originalGetPostData;
			websockets.in = originalIn;
		}

		assert.strictEqual(parseInt(await posts.getPostField(postData.pid, 'deleted'), 10), 1);
		assert.strictEqual(emitted.some(item => item.room === `topic_${postData.tid}`), false);
		assert.strictEqual(emitted.some(item => item.room.startsWith('uid_')), true);
	});
});

describe('Posts\'', async () => {
	let files;

	before(async () => {
		files = await file.walk(path.resolve(__dirname, './posts'));
	});

	it('subfolder tests', () => {
		files.forEach((filePath) => {
			require(filePath);
		});
	});
});

describe('restricted post existence', () => {
	// Endpoints must respond identically to a post the caller cannot read as
	// they do to a post that does not exist, so that restricted post ids
	// cannot be enumerated.
	let privCid;
	let publicCid;
	let restrictedTid;
	let restrictedPid;
	let publicTid;
	let replyUid;
	let adminUid;
	let fooUid;
	let fooJar;

	const missingPid = Number.MAX_SAFE_INTEGER;

	before(async () => {
		adminUid = await user.create({ username: 'restrictedadmin', password: '12345678' });
		await groups.join('administrators', adminUid);
		fooUid = await user.create({ username: 'restrictedfoo2', password: '12345678' });
		fooJar = (await helpers.loginUser('restrictedfoo2', '12345678')).jar;

		privCid = (await categories.create({
			name: 'Restricted Post Category',
			description: 'category hidden from guests and regular users',
			slug: 'restricted-post-category',
		})).cid;
		await privileges.categories.rescind(['groups:topics:read'], privCid, 'guests');
		await privileges.categories.rescind(['groups:topics:read'], privCid, 'registered-users');

		publicCid = (await categories.create({
			name: 'Public Post Category',
			description: 'public category',
			slug: 'public-post-category',
		})).cid;

		const posted = await topics.post({
			uid: adminUid, cid: privCid, title: 'restricted post topic', content: 'restricted content',
		});
		restrictedTid = posted.topicData.tid;
		restrictedPid = posted.postData.pid;

		const publicPost = await topics.post({
			uid: adminUid, cid: publicCid, title: 'public post topic', content: 'public content',
		});
		publicTid = publicPost.topicData.tid;

		// populate voters, diffs and keep the main post from being the last post
		replyUid = await user.create({ username: 'restrictedreplyer', password: '12345678' });
		await topics.reply({ uid: replyUid, tid: restrictedTid, content: 'restricted reply' });
		// give upvote temporarily so a non-author can populate the voters set
		await privileges.categories.give(['groups:posts:upvote'], privCid, 'registered-users');
		await posts.upvote(restrictedPid, replyUid);

		// upvote/downvote + history/edit privs are not needed for the read check,
		// rescind them too so voters/diffs/edit probes exercise the read gate
		await privileges.categories.rescind(['groups:posts:upvote', 'groups:posts:downvote'], privCid, 'registered-users');
		await privileges.categories.rescind(['groups:posts:history'], privCid, 'registered-users');
		await privileges.categories.rescind(['groups:posts:edit'], privCid, 'registered-users');
		await posts.edit({ uid: adminUid, pid: restrictedPid, content: 'restricted content edited' });
	});

	const probes = [
		['get', p => `/api/v3/posts/${p}`],
		['get', p => `/api/v3/posts/${p}/index`],
		['get', p => `/api/v3/posts/${p}/raw`],
		['get', p => `/api/v3/posts/${p}/summary`],
		['get', p => `/api/v3/posts/${p}/replies`],
		['get', p => `/api/v3/posts/${p}/voters`],
		['get', p => `/api/v3/posts/${p}/upvoters`],
		['get', p => `/api/v3/posts/${p}/announcers`],
		['get', p => `/api/v3/posts/${p}/announcers/tooltip`],
		['get', p => `/api/v3/posts/${p}/diffs`],
		['get', p => `/api/v3/posts/${p}/diffs/1`],
		['put', p => `/api/v3/posts/${p}`, { body: { content: 'edited' } }],
		['put', p => `/api/v3/posts/${p}/vote`, { body: { delta: 1 } }],
		['delete', p => `/api/v3/posts/${p}/vote`],
		['put', p => `/api/v3/posts/${p}/bookmark`],
		['delete', p => `/api/v3/posts/${p}/bookmark`],
		['put', p => `/api/v3/posts/${p}/state`],
		['delete', p => `/api/v3/posts/${p}/state`],
		['delete', p => `/api/v3/posts/${p}`],
		['put', p => `/api/v3/posts/${p}/move`, () => ({ body: { tid: publicTid } })],
		// The route pattern '/+byIndex' matches a literal slash (the '+'
		// quantifies the slash), so the matching form is 'byIndex'.
		['get', p => `/api/v3/posts/byIndex/0?tid=${p}`],
	];

	for (const [method, path, extra] of probes) {
		const target = path(':id').includes('byIndex') ? restrictedTid : restrictedPid;
		const missing = missingPid;
		for (const who of ['guest', 'logged in']) {
			it(`${method.toUpperCase()} ${path(':id')} (${who})`, async () => {
				const opts = typeof extra === 'function' ? extra() : { ...extra };
				if (who === 'logged in') {
					opts.jar = fooJar;
				}
				const restricted = await helpers.statusCode(method, path(target), opts);
				const absent = await helpers.statusCode(method, path(missing), opts);
				assert.strictEqual(restricted, absent, `restricted=${restricted} missing=${absent}`);
			});
		}
	}
});
