// 缓存层回归测试：试读判定、整本读取、导出拼装
// 这些模块只用到 vscode 的类型（运行时被 elide），prefetch 取配置时才需要 vscode，用最小桩顶掉。
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') {
		return { workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) } };
	}
	return originalLoad.apply(this, arguments);
};

const os = require('os');
const path = require('path');
const fs = require('fs');

const { ChapterCache } = require('../out/content/cache.js');
const { collectFromCache } = require('../out/export/collect.js');
const { renderExport } = require('../out/export/render.js');

let failed = 0;
function check(name, ok, detail) {
	if (ok) {
		console.log(`PASS  ${name}`);
	} else {
		failed += 1;
		console.log(`FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
	}
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weread-cache-'));
const cache = new ChapterCache({ globalStorageUri: { fsPath: dir } });

// 试读判定：实测正常章节 chars / expected ≈ 1.03（wordCount 只数汉字、不含标点），
// 掉到 90% 以下才是真的少了一截。
check(
	'正常章节不标记 partial',
	cache.write({ bookId: '1', chapterUid: 11, text: 'x'.repeat(1240), fetchedAt: 1, expected: 1200 })
		.partial === false
);
check(
	'缺一截（0.76）也要标记 partial', // 真实事故：uid 268 只有 1839/2408，旧阈值 0.7 放过了
	cache.write({ bookId: '1', chapterUid: 13, text: 'x'.repeat(1839), fetchedAt: 1, expected: 2408 })
		.partial === true
);
check(
	'只有试读片段时标记 partial',
	cache.write({ bookId: '1', chapterUid: 12, text: 'x'.repeat(300), fetchedAt: 1, expected: 3000 })
		.partial === true
);
check(
	'没有 wordCount 时不误判',
	cache.write({ bookId: '1', chapterUid: 13, text: 'x'.repeat(100), fetchedAt: 1, expected: 0 })
		.partial === false
);

// 按书隔离
cache.write({ bookId: 'MP_WXS_99', chapterUid: 21, text: 'y'.repeat(500), fetchedAt: 1, expected: 500 });
check(
	'不同书的缓存互不干扰',
	cache.cachedUids('1').size === 3 && cache.cachedUids('MP_WXS_99').size === 1,
	`${cache.cachedUids('1').size} / ${cache.cachedUids('MP_WXS_99').size}`
);
check(
	'readAll 按章节 uid 升序',
	cache
		.readAll('1')
		.map((c) => c.chapterUid)
		.join(',') === '11,12,13'
);

// 导出：按目录顺序拼，章节前带序号，缺章在文首点名
const chapters = [
	{ chapterUid: 11, chapterIdx: 1, title: '第1章 开始', level: 1, wordCount: 100 },
	{ chapterUid: 12, chapterIdx: 2, title: '第2章 中间', level: 1, wordCount: 100 },
	{ chapterUid: 14, chapterIdx: 3, title: '第4章 没缓存', level: 1, wordCount: 100 },
];
const book = collectFromCache({
	title: '测试书',
	author: '某某',
	chapters,
	cache,
	bookId: '1',
	numbering: true,
});
check('导出统计章节数', book.chapters.length === 2 && book.missing.length === 1, `${book.chapters.length}/${book.missing.length}`);
check('导出的章节序号是连续的 1、2', book.chapters.map((c) => c.index).join(',') === '1,2');

const md = renderExport(book, 'markdown').text;
check('Markdown 章节标题带序号', md.includes('## 1. 第1章 开始') && md.includes('## 2. 第2章 中间'));
check(
	'Markdown 不含未缓存章节（只在文首点名）',
	!md.split('\n').some((line) => line.startsWith('##') && line.includes('第4章'))
);
check('Markdown 文首点名缺失章', md.includes('未缓存 1 章：第4章 没缓存'));
check('Markdown 有目录块', md.includes('## 目录'));

const txt = renderExport(book, 'text').text;
check('纯文本带序号且无 Markdown 标记', txt.includes('1. 第1章 开始') && !txt.includes('## '));

const html = renderExport(book, 'html').text;
check(
	'HTML 是完整文档且含目录锚点',
	html.startsWith('<!DOCTYPE html>') && html.includes('href="#c1"') && html.includes('id="c1"')
);
check('HTML 转义章节标题', renderExport(
	{ ...book, chapters: [{ ...book.chapters[0], title: 'a<b>&c' }] },
	'html'
).text.includes('a&lt;b&gt;&amp;c'));

const json = JSON.parse(renderExport(book, 'json').text);
check('JSON 结构可解析且带序号', json.chapters.length === 2 && json.chapters[1].index === 2);
check('JSON 记录缺失章', json.missing.length === 1 && json.missing[0] === '第4章 没缓存');

const epub = renderExport(book, 'epub').bytes;
check('EPUB 是 ZIP 容器', epub.slice(0, 4).toString('hex') === '504b0304');
check('EPUB 第一个条目是 mimetype 且未压缩', epub.readUInt16LE(8) === 0 && epub.slice(30, 38).toString() === 'mimetype');
check('EPUB 内嵌正文', epub.includes(Buffer.from('application/epub+zip')) && epub.length > 1500);

// 序号可以关掉：不想让「1.」和标题里自带的「第1章」重复
const plain = collectFromCache({
	title: '测试书',
	author: '',
	chapters,
	cache,
	bookId: '1',
	numbering: false,
});
check('关掉序号后标题不再加前缀', renderExport(plain, 'markdown').text.includes('## 第1章 开始'));

// ---- 乱码章：不能进缓存，历史坏缓存要自动作废（第二十八章乱码的回归用例）----
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'weread-garble-'));
const cache2 = new ChapterCache({ globalStorageUri: { fsPath: dir2 } });
const subdir = fs.readdirSync(dir2)[0];
const garbage = '\u001eYʎ[\u0018\u000exhKn\u001e[>Z[>iȾX[nYi^{K\u000eyȾyȾ8\u0019KK\u000e;jN[\bX'
	.repeat(20);

const badWrite = cache2.write({ bookId: '7', chapterUid: 71, text: garbage, fetchedAt: 1, expected: 400 });
check('乱码章标记 garbled', badWrite.garbled === true, `ratio=${badWrite.garbledRatio}`);
check('乱码章不落盘', !fs.existsSync(path.join(dir2, subdir, '7_71.json')));
check('乱码章读不到', cache2.read('7', 71) === undefined);

// 模拟旧版本已经写进去的坏缓存
fs.writeFileSync(
	path.join(dir2, subdir, '7_72.json'),
	JSON.stringify({ bookId: '7', chapterUid: 72, text: garbage, fetchedAt: 1 })
);
check('历史坏缓存自动作废（当未命中重抓）', cache2.read('7', 72) === undefined);
check(
	'audit 能查出坏章',
	cache2.audit().some((a) => a.chapterUid === 72),
	JSON.stringify(cache2.audit())
);
check('drop 能删掉坏章', cache2.drop('7', [72]) === 1 && cache2.audit().length === 0);
fs.rmSync(dir2, { recursive: true, force: true });

// 统计与清空
const stats = cache.stats();
check('stats 统计书/章数', stats.books === 2 && stats.chapters === 4, JSON.stringify(stats));
cache.clear();
check('clear 后归零', cache.stats().chapters === 0);

fs.rmSync(dir, { recursive: true, force: true });

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
