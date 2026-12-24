
'use strict';

const _ = require('lodash');
const winston = require('winston');

const db = require('../database');
const meta = require('../meta');
const plugins = require('../plugins');
const search = require('../search');
const categories = require('../categories');
const user = require('../user');
const topics = require('../topics');
const pagination = require('../pagination');
const privileges = require('../privileges');
const tx = require('../translator');
const helpers = require('./helpers');

const searchController = module.exports;

searchController.search = async function (req, res, next) {
	if (!plugins.hooks.hasListeners('filter:search.query')) {
		return next();
	}
	const page = Math.max(1, parseInt(req.query.page, 10)) || 1;

	const searchOnly = parseInt(req.query.searchOnly, 10) === 1;
	const searchQuery = { ...req.query };
	const [canSearchUsers, canSearchContent, canSearchTags] = await privileges.global.can([
		'search:users', 'search:content', 'search:tags',
	], req.uid);

	const searchIn = searchQuery.in || meta.config.searchDefaultIn || 'titlesposts';
	let allowed = (searchIn === 'users' && canSearchUsers) ||
					(searchIn === 'tags' && canSearchTags) ||
					(searchIn === 'categories') ||
					(['titles', 'titlesposts', 'posts', 'bookmarks'].includes(searchIn) && canSearchContent);
	({ allowed } = await plugins.hooks.fire('filter:search.isAllowed', {
		uid: req.uid,
		query: searchQuery,
		allowed,
	}));
	if (!allowed) {
		return helpers.notAllowed(req, res);
	}

	if (searchQuery.categories && !Array.isArray(searchQuery.categories)) {
		searchQuery.categories = [searchQuery.categories];
	}
	if (searchQuery.hasTags && !Array.isArray(searchQuery.hasTags)) {
		searchQuery.hasTags = [searchQuery.hasTags];
	}

	const validation = {
		in: ['titles', 'titlesposts', 'posts', 'users', 'categories', 'tags', 'bookmarks'],
		matchWords: ['all', 'any'],
		repliesFilter: ['atmost', 'atleast'],
		replies: 'number',
		timeFilter: ['newer', 'older'],
		timeRange: 'number',
		sortBy: ['relevance', 'timestamp', 'votes', 'topic.lastposttime', 'topic.title', 'topic.postcount', 'topic.viewcount', 'topic.votes', 'topic.timestamp', 'user.username', 'category.name'],
		sortDirection: ['asc', 'desc'],
	};
	const validParams = helpers.validateParameters(searchQuery, Object.keys(validation), validation);
	const data = {
		query: searchQuery.term,
		searchIn: validParams.in || 'titlesposts',
		matchWords: validParams.matchWords || 'all',
		postedBy: searchQuery.by,
		categories: searchQuery.categories,
		searchChildren: searchQuery.searchChildren === 'true',
		hasTags: searchQuery.hasTags,
		replies: validParams.replies || '',
		repliesFilter: validParams.repliesFilter || 'atleast',
		timeRange: validParams.timeRange || '',
		timeFilter: validParams.timeFilter || 'newer',
		sortBy: validParams.sortBy || meta.config.searchDefaultSortBy || '',
		sortDirection: validParams.sortDirection || 'desc',
		page: page,
		itemsPerPage: req.query.itemsPerPage,
		uid: req.uid,
		qs: searchQuery,
	};

	const [searchData] = await Promise.all([
		search.search(data),
		recordSearch(data),
	]);

	searchData.pagination = pagination.create(page, searchData.pageCount, searchQuery);
	searchData.multiplePages = searchData.pageCount > 1;
	searchData.search_query = String(searchQuery.term || '');
	searchData.term = searchQuery.term;

	if (searchOnly) {
		return res.json(searchData);
	}

	searchData.breadcrumbs = helpers.buildBreadcrumbs([{ text: '[[global:search]]' }]);
	searchData.showAsPosts = !searchQuery.showAs || searchQuery.showAs === 'posts';
	searchData.showAsTopics = searchQuery.showAs === 'topics';
	searchData.title = '[[global:header.search]]';
	if (Array.isArray(data.categories)) {
		searchData.selectedCids = data.categories.map(cid => String(cid));
		if (!searchData.selectedCids.includes('all') && searchData.selectedCids.length) {
			searchData.selectedCategory = { cid: 0 };
		}
	}
	const userFilter = await getSelectedUsers(data.postedBy);
	searchData.userFilterSelected = userFilter;

	searchData.filters = {
		replies: {
			active: !!(data.repliesFilter && data.replies),
			label: tx.compile(`search:replies-${data.repliesFilter || 'atleast'}-count`, data.replies),
		},
		time: {
			active: !!(data.timeFilter && data.timeRange),
			label: `[[search:time-${data.timeFilter}-than-${data.timeRange}]]`,
		},
		sort: {
			active: !!(data.sortBy && data.sortBy !== 'relevance'),
			label: `[[search:sort-by-${data.sortBy}-${data.sortDirection}]]`,
		},
		users: {
			active: !!userFilter.length,
			label: tx.compile(
				'search:posted-by-usernames',
				(Array.isArray(userFilter) ? userFilter : [])
					.map(u => tx.escape(String(u.username))).join(', ')
			),
		},
		tags: {
			active: !!(Array.isArray(data.hasTags) && data.hasTags.length),
			label: tx.compile(
				'search:tags-x',
				(Array.isArray(data.hasTags) ? data.hasTags : [])
					.map(u => tx.escape(String(u))).join(', ')
			),
		},
		categories: {
			active: !!(Array.isArray(data.categories) && data.categories.length &&
				(data.categories.length > 1 || data.categories[0] !== 'all')),
			label: await buildSelectedCategoryLabel(searchData.selectedCids),
		},
	};


	searchData.tagFilterSelected = getSelectedTags(data.hasTags);
	searchData.searchDefaultSortBy = meta.config.searchDefaultSortBy || '';
	searchData.searchDefaultIn = meta.config.searchDefaultIn || 'titlesposts';
	searchData.privileges = {
		'search:users': canSearchUsers,
		'search:content': canSearchContent,
		'search:tags': canSearchTags,
	};

	res.render('search', searchData);
};

const searches = {};

async function recordSearch(data) {
	const { query, searchIn } = data;
	if (!query || parseInt(data.qs.composer, 10) === 1) {
		return;
	}
	const cleanedQuery = String(query).trim().toLowerCase().slice(0, 255);
	if (['titles', 'titlesposts', 'posts'].includes(searchIn) && cleanedQuery.length > 2) {
		searches[data.uid] = searches[data.uid] || { timeoutId: 0, queries: [] };
		searches[data.uid].queries.push(cleanedQuery);
		if (searches[data.uid].timeoutId) {
			clearTimeout(searches[data.uid].timeoutId);
		}
		searches[data.uid].timeoutId = setTimeout(async () => {
			if (searches[data.uid] && searches[data.uid].queries) {
				const copy = searches[data.uid].queries.slice();
				const filtered = searches[data.uid].queries.filter(
					q => !copy.find(query => query.startsWith(q) && query.length > q.length)
				);
				delete searches[data.uid];
				const dayTimestamp = (new Date());
				dayTimestamp.setHours(0, 0, 0, 0);
				try {
					await Promise.all(_.uniq(filtered).map(async (query) => {
						await db.sortedSetIncrBy('searches:all', 1, query);
						await db.sortedSetIncrBy(`searches:${dayTimestamp.getTime()}`, 1, query);
					}));
				} catch (err) {
					winston.error(err.stack);
				}
			}
		}, 5000);
	}
}

async function getSelectedUsers(postedBy) {
	if (!Array.isArray(postedBy) || !postedBy.length) {
		return [];
	}
	const uids = await user.getUidsByUsernames(postedBy);
	const userData = await user.getUsersFields(uids, ['username', 'userslug', 'picture']);
	return userData.filter(u => u && u.userslug);
}

function getSelectedTags(hasTags) {
	if (!Array.isArray(hasTags) || !hasTags.length) {
		return [];
	}
	const tags = hasTags.map(tag => ({ value: tag }));
	return topics.getTagData(tags);
}

async function buildSelectedCategoryLabel(selectedCids) {
	let label = '[[search:categories]]';
	if (Array.isArray(selectedCids)) {
		if (selectedCids.length > 1) {
			label = `[[search:categories-x, ${selectedCids.length}]]`;
		} else if (selectedCids.length === 1 && selectedCids[0] === 'watched') {
			label = `[[search:categories-watched-categories]]`;
		} else if (selectedCids.length === 1 && selectedCids[0]) {
			const categoryData = await categories.getCategoryData(selectedCids[0]);
			if (categoryData && categoryData.name) {
				label = tx.compile('search:categories-x', categoryData.name);
			}
		}
	}
	return label;
}
