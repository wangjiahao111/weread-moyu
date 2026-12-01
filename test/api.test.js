// 书架接口解析回归：进度在顶层 bookProgress 数组里，不在书对象上
// 2026-12-01 抓的真实响应：books[] 只有 readUpdateTime，没有 progress → 以前永远解析成 0%
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request) {
	if (request === 'vscode') {
		return {};
	}
	return originalLoad.apply(this, arguments);
};

const { WereadApi } = require('../out/api/weread.js');

let failed = 0;
function check(name, ok, detail) {
	if (ok) {
		console.log(`PASS  ${name}`);
	} else {
		failed += 1;
		console.log(`FAIL  ${name}${detail !== undefined ? ` -> ${detail}` : ''}`);
	}
}

// 真实响应裁剪版：书里没有 progress，进度全在顶层 bookProgress
const SYNC = {
	bookCount: 3,
	bookProgress: [
		{
			bookId: '33867124',
			progress: 100,
			chapterUid: 10004,
			chapterOffset: 0,
			chapterIdx: 397,
			updateTime: 1796106903,
			readingTime: 14864,
		},
		// 同一本书的旧记录，应该被新的盖掉
		{ bookId: '33867124', progress: 3, chapterUid: 11, updateTime: 1700000000, readingTime: 60 },
		{ bookId: '24965201', progress: 0, chapterUid: 39, chapterOffset: 3085, updateTime: 1600317121 },
	],
	books: [
		{ bookId: '33867124', title: '我家老婆来自一千年前', author: '花还没开', finishReading: 0 },
		{ bookId: '462592', title: '从没读过的书', author: '某人' },
		{ bookId: '24965201', title: '打开过但没翻页', author: '某某' },
	],
	archive: [{ bookId: '777', title: '归档里的书', author: '归档作者' }],
};

(async () => {
	const http = { get: async () => SYNC };
	const api = new WereadApi(http);
	const books = await api.getShelf();
	const byId = Object.fromEntries(books.map((b) => [b.bookId, b]));

	check('书架书目数量（含 archive 数组里的）', books.length === 4, books.length);
	check('能从顶层 bookProgress 取到 100%', byId['33867124']?.progress === 100, byId['33867124']?.progress);
	check('读到第几章也来自 bookProgress', byId['33867124']?.lastChapterUid === 10004, byId['33867124']?.lastChapterUid);
	check('更新时间来自 bookProgress', byId['33867124']?.updateTime === 1796106903, byId['33867124']?.updateTime);
	check('阅读时长来自 bookProgress', byId['33867124']?.readingTime === 14864, byId['33867124']?.readingTime);
	check('同书多条取更新时间新的', byId['33867124']?.progress === 100, byId['33867124']?.progress);
	check('bookProgress 里 progress:0 但读到第 39 章 → 章号保留', byId['24965201']?.lastChapterUid === 39, byId['24965201']?.lastChapterUid);

	check('没有任何进度记录的书 = 0%', byId['462592']?.progress === 0, byId['462592']?.progress);
	check('没有进度记录就不给章号', byId['462592']?.lastChapterUid === undefined, byId['462592']?.lastChapterUid);
	check('archive 数组里的书也进书架', byId['777']?.title === '归档里的书', byId['777']?.title);

	// 老形态（进度塞在书对象里）仍然认
	const legacy = new WereadApi({
		get: async () => ({
			books: [
				{ bookId: '1', title: '旧接口形态', readingProgress: { chapterUid: 9, chapterOffset: 12, progress: 42 } },
			],
		}),
	});
	const legacyBooks = await legacy.getShelf();
	check('书对象里带 readingProgress 也能解析', legacyBooks[0]?.progress === 42, legacyBooks[0]?.progress);
	check('旧形态的章内偏移保留', legacyBooks[0]?.lastOffset === 12, legacyBooks[0]?.lastOffset);

	console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
	process.exit(failed === 0 ? 0 : 1);
})();
