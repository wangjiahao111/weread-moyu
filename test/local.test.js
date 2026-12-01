// 本地文件阅读：编码识别 + 分章
const { decodeBuffer, splitChapters, isLocalBookFile } = require('../out/local/book.js');

let failed = 0;
function check(name, ok, detail) {
	if (ok) {
		console.log(`PASS  ${name}`);
	} else {
		failed += 1;
		console.log(`FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
	}
}

// ---- 编码 ----
const utf8 = Buffer.from('第一章 风起\n\n他推开门，走了出去。', 'utf8');
check('UTF-8 正常识别', decodeBuffer(utf8).text.includes('他推开门') && decodeBuffer(utf8).encoding === 'UTF-8');

const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), utf8]);
check('UTF-8 BOM 会剥掉', !decodeBuffer(bom).text.startsWith('\ufeff'));

// 「中文」的 GBK 字节 D6 D0 CE C4
const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a, 0xd6, 0xd0, 0xce, 0xc4]);
const gbkOut = decodeBuffer(gbk);
check('GBK 自动退到 GB18030', gbkOut.text.replace(/\n/g, '') === '中文中文', `${gbkOut.encoding} / ${gbkOut.text}`);

const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('你好', 'utf16le')]);
check('UTF-16 LE BOM 识别', decodeBuffer(utf16).text === '你好');

// ---- 分章 ----
const txt = [
	'书名：测试',
	'',
	'第一章 风起',
	'他推开门，走了出去。',
	'外面下着雨。',
	'',
	'第二章 云涌',
	'雨停了。',
	'',
	'第三章 归途',
	'天亮以前他回到了家。',
].join('\n');
const chapters = splitChapters(txt, false);
check('按「第X章」切出 3 章', chapters.length === 3, `得到 ${chapters.length}: ${chapters.map((c) => c.title).join(' | ')}`);
check('章标题保留序号与标题', chapters[0].title === '第一章 风起' && chapters[1].title === '第二章 云涌');
check('正文归到对应章', chapters[0].text.includes('下着雨') && !chapters[0].text.includes('雨停了'));
check(
	'开头无章名的引子算前言',
	splitChapters(`${'这是正文开始之前的引子，'.repeat(12)}\n\n${txt}`, false)[0].title === '前言'
);

const md = ['# 书名', '', '## 第一章', '甲', '', '## 第二章', '乙', '', '## 第三章', '丙'].join('\n');
const mdChapters = splitChapters(md, true);
check('Markdown 按 ## 标题切章', mdChapters.length === 3, `得到 ${mdChapters.length}`);
check('Markdown 章节标题不带 # 号', mdChapters[1].title === '第二章');

// 一句话里出现「第二章」不能当标题（行太长就排除）
const inline = ['第一章 甲', '正文正文正文正文正文正文正文正文', '他说「第二章讲的是另一件事」这句话很长'.repeat(3)].join('\n');
check('正文里的「第X章」不误切', splitChapters(inline, false).length === 1);

// 没有任何章标记 → 按长度硬切，保证状态栏不会一口吞几十万字
const long = Array.from({ length: 400 }, (_v, i) => `第${i}段`.padEnd(40, '内容')).join('\n\n');
const chunked = splitChapters(long, false);
check('无标记时按长度分节', chunked.length > 1 && chunked.every((c) => c.text.length > 0), `得到 ${chunked.length} 节`);

check('扩展名识别', isLocalBookFile('a.txt') && isLocalBookFile('b.MD') && !isLocalBookFile('c.pdf'));

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
