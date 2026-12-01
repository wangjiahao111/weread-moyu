/**
 * 解码器回归测试：node test/decode.test.js
 *
 * fixture-cipher.txt 是一段真实抓到的章节密文（e_0，尾部被截断）。
 * 断言点不是「内容一字不差」，而是：能解出、能分段、不是把 HTML 标签漏出来。
 */
const fs = require('fs');
const path = require('path');
const {
	decodeChapter,
	looksLikeCipher,
	htmlToText,
	sliceChapter,
	looksLikeUiJunk,
} = require('../out/content/decode.js');

const raw = fs.readFileSync(path.join(__dirname, 'fixture-cipher.txt'), 'utf8').replace(/\s+/g, '');

const checks = [];
const check = (name, ok, detail = '') => checks.push({ name, ok, detail });

check('密文格式识别', looksLikeCipher(raw), `${raw.length} 字符`);

const { text, parts, skipped } = decodeChapter(new Map([['root.content.e_0', raw]]));
check('解出正文', text.length > 500, `${text.length} 字`);
check('分段正常', text.split('\n').length > 20, `${text.split('\n').length} 段`);
check('没有残留标签', !/<[a-z/][^>]*>/i.test(text));
check('没有替换符', !text.includes('\uFFFD'));
check('开头是正文而不是目录', /^[\u4e00-\u9fa5]/.test(text), text.slice(0, 20));
check('样式表被识别（不需要，但不应报错）', skipped.length === 0, skipped.join(', ') || '无跳过');

// htmlToText 单测
check(
	'实体解码',
	htmlToText('<p>a&amp;b&nbsp;&#20320;</p>') === 'a&b 你',
	JSON.stringify(htmlToText('<p>a&amp;b&nbsp;&#20320;</p>'))
);
check('br 转行', htmlToText('甲<br/>乙') === '甲\n乙');

// 分片命名不写死：t_0 / t_1 这种顺序也必须拼对
const fakePart = 'X'.repeat(33) + Buffer.from('<p>第二片的内容</p>').toString('base64');
const shuffled = decodeChapter(
	new Map([
		['/web/book/chapter/t_1', fakePart],
		['/web/book/chapter/t_0', raw],
	])
);
check(
	't_0/t_1 顺序与拼接',
	shuffled.text.startsWith('对亨') && shuffled.text.includes('第二片的内容'),
	shuffled.text.slice(-20).replace(/\n/g, ' ')
);

// 密文 HTML 里混着阅读器界面按钮，必须清掉
const wrap = (html) => 'ABCDEF0123456789ABCDEF0123456789P' + Buffer.from(html).toString('base64');
const body = Array.from(
	{ length: 5 },
	(_, i) => `<p>　　${i + 1}、这是一段真正的正文，长度足够长，不会被当成界面文案过滤掉。</p>`
).join('');
const dirty =
	wrap(`<html><body><div class="toolbar"><a>点评一下</a><a>推荐</a><a>加入书架</a></div>${body}
<div class="footer"><span>上一章</span><span>目录</span><span>下一章</span><span>第 3 / 12 页</span></div>
<p>点评一下</p></body></html>`);
const cleaned = decodeChapter(new Map([['/web/book/chapter/t_0', dirty]]));
check('过滤界面按钮', !/(点评|推荐|加入书架|上一章|目录|下一章)/.test(cleaned.text), cleaned.text.slice(0, 40));
check('正文段落保住', cleaned.text.split('\n').length === 5, `${cleaned.text.split('\n').length} 段`);
check('缩进被清掉', !cleaned.text.startsWith('　'), cleaned.text.slice(0, 8));

// 真实多章载荷（同一份密文里含书籍信息页 + 第53/55/56章 + 会员提示）
const payload = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixture-multichapter.json'), 'utf8')).text;
const s53 = sliceChapter(payload, '第53章 往后余生');
check('多章载荷：切出第53章', s53.matched && s53.text.includes('游手好闲') && !s53.text.includes('第55章'), s53.text.length + ' 字');
const s56 = sliceChapter(payload, '第56章 如此可怕');
check(
	'多章载荷：切出第56章且无界面残留',
	s56.matched && s56.text.includes('大象') && !/点评此书|推荐值|会员卡|简介/.test(s56.text),
	s56.text.slice(-24).replace(/\n/g, ' ')
);
const sMiss = sliceChapter(payload, '第99章 不存在');
check(
	'找不到标题时退到最长一章（不是整篇混在一起）',
	sMiss.fuzzy && sMiss.text.length > 100 && !/微信读书推荐值|会员卡可读/.test(sMiss.text),
	(sMiss.pickedTitle ?? '?') + ' / ' + sMiss.text.length + ' 字'
);

// ---- 章名出现在正文里，不能被当成章节起点（第 3、8 章「少很多内容」的回归用例）----
// 真实事故：第 8 章标题是「很强」，正文里有一句「“很强啊……”」，
// 切章把它当成了章节起点，于是前面 2000 多字被整段砍掉，看上去像这章本来就这么短。
const bodyWithTitle = [
	'　　许青推开门，屋里一片狼藉。',
	'　　“那内功呢？降龙十八掌？长生诀？天魔大法？”许青继续问。',
	'　　姜禾一脸茫然，皱眉道：“那是什么？”',
	'　　“你熟悉的那些人他们都已经成为历史。”',
	'　　他点点头，晃动鼠标打开视频。',
	'　　“很强啊……”',
	'　　许青被她的样子逗笑了：“有这么强吗？”',
].join('\n');
const sInner = sliceChapter(bodyWithTitle, '很强');
check(
	'正文里的章名不会当成章节起点',
	!sInner.matched && sInner.text === bodyWithTitle,
	`matched=${sInner.matched} ${sInner.text.length} 字`
);
const sInner2 = sliceChapter(bodyWithTitle, '他们都已经成为历史');
check('长句里包含章名也不切（第 3 章那种）', !sInner2.matched && sInner2.text === bodyWithTitle);

// 密文里压根没有章标题（标题由前端渲染），整段就是本章正文：一个字都不能丢
const noHeading = Array.from({ length: 30 }, (_, i) => `　　第${i + 1}段正文，讲的是主角在江城打工的事。`).join('\n');
const sFull = sliceChapter(noHeading, '流民');
check('没有章节标题时整段返回', !sFull.matched && sFull.text === noHeading, `${sFull.text.length} 字`);

const withTitle = decodeChapter(
	new Map([['/web/book/chapter/t_0', 'X'.repeat(33) + Buffer.from(`<p>${bodyWithTitle.replace(/\n/g, '</p><p>')}</p>`).toString('base64')]]),
	'很强'
);
check(
	'decodeChapter 带错标题也不砍正文（7 段都在）',
	!withTitle.matched && withTitle.text.split('\n').length === 7,
	`${withTitle.text.split('\n').length} 段 / ${withTitle.text.length} 字`
);

// ---- DOM 兜底抓到阅读器结尾页（真实事故：uid 327 / 10004，导出成 5 千字按钮文案）----
const endPage = `全 书 完
                            已阅读 4 小时 6 分钟
        读完的第
    标记读完微信读书推荐值 92.5%2687人点评推荐一般不行我要点评此书
        我家老婆来自一千年前
    确定删除吗？取 消删 除`;
check('界面文字被识别（DOM 兜底抓到结尾页）', looksLikeUiJunk(endPage));
check('正常正文不被误判', !looksLikeUiJunk('“那内功呢？”许青继续问。\n姜禾一脸茫然，皱眉道：“那是什么？”'));
check('短文本不误判', !looksLikeUiJunk('全 书 完'));

// ---- 乱码 / 多段密文（第二十八章乱码的回归用例）----
const {
	decodeCipher,
	decodeCipherDetailed,
	garbledRatio,
	isGarbled,
	splitSegments,
	keepLine,
} = require('../out/content/decode.js');

// 一个字段里塞两段密文（各带 33 位头）：旧算法直接 slice(33) 会让后半段整体错位
const doubled = raw + raw;
check('多段识别：切出 2 段', splitSegments(doubled).length === 2, `${splitSegments(doubled).length} 段`);

const oldWay = Buffer.from(doubled.slice(33), 'base64').toString('utf8');
check('复现旧 bug：错位后乱码率极高', garbledRatio(oldWay) > 0.3, `${(garbledRatio(oldWay) * 100).toFixed(1)}%`);

const fixed = decodeCipherDetailed(doubled);
check('多段解码：选对策略', fixed.strategy.includes('切分'), fixed.strategy);
check('多段解码：不判为乱码', !isGarbled(fixed.text), `${(fixed.garbled * 100).toFixed(2)}%`);
check(
	'多段解码：内容是两倍',
	fixed.text.length >= decodeCipher(raw).length * 1.9,
	`${fixed.text.length} vs ${decodeCipher(raw).length * 2}`
);
// 单段必须保持原有行为，不能被多段逻辑带偏
check('单段不回退', decodeCipherDetailed(raw).strategy === '跳过头整体解码', decodeCipherDetailed(raw).strategy);

// 乱码行过滤：分组错位的产物一个字都不该留下
const garbledLine = '\u001eYʎ[\u0018\u000exhKn\u001e[>Z[>iȾX[nYi^{K\u000eyȾyȾ8';
check('乱码行被丢弃', !keepLine(garbledLine), `${garbledLine.length} 字符`);
check('正常行保留', keepLine('姜禾把书放回原位，不打算和他讨论。'));
// 少量源数据损坏（U+FFFD）不该毁掉整段
check(
	'轻度损坏不误判',
	!isGarbled('他在椅子上被外套罩住，变成\uFFFD\uFFFD，只伸着两只手按在键盘上。'.repeat(6)),
	`${(garbledRatio('他在椅子上被外套罩住，变成\uFFFD\uFFFD，只伸着两只手按在键盘上。'.repeat(6)) * 100).toFixed(2)}%`
);

// ---- 分片起点浮动（「后面差了很多」的回归用例）----
// 真实数据里同一章的 t_1 密文，base64 起点是 35 而不是 33（t_0 是 33）。
// 固定 slice(33) 会把整段解成 52% 乱码，然后被当成「乱码分片」丢掉 —— 后半章直接消失。
const head = 'ABCDEF0123456789ABCDEF0123456789Q';
const seg1 = Array.from({ length: 4 }, (_, i) => `<p>　　前半段第 ${i + 1} 段，内容要足够长，免得被当成界面文案过滤掉。</p>`).join('');
const seg2 = Array.from({ length: 4 }, (_, i) => `<p>　　后半段第 ${i + 1} 段，同样要写长一点，这样才不会被丢掉。</p>`).join('');
const driftedMap = new Map([
	['/web/book/chapter/t_0', head + Buffer.from(seg1).toString('base64')],
	['/web/book/chapter/t_1', `${head}0K${Buffer.from(seg2).toString('base64')}`],
]);
const drifted = decodeChapter(driftedMap);
check(
	'分片起点浮动：两段都解出来',
	drifted.text.includes('前半段第 1 段') && drifted.text.includes('后半段第 4 段'),
	`${drifted.text.length} 字 / 乱码段 ${drifted.garbledParts.length}`
);
check('分片起点浮动：没有被当成乱码丢掉', drifted.garbledParts.length === 0 && !drifted.incomplete, drifted.garbledParts.join(', ') || '无');
check('分片起点浮动：字数两段之和', drifted.text.length > seg1.length + seg2.length * 0.5, `${drifted.text.length} 字`);

let failed = 0;
for (const c of checks) {
	if (!c.ok) {
		failed += 1;
	}
	console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.detail ? `  (${c.detail})` : ''}`);
}
console.log('\n--- 解出的前 3 段 ---');
console.log(text.split('\n').slice(0, 3).join('\n'));
console.log(`\n${checks.length - failed}/${checks.length} 通过${parts.length ? `，用到 ${parts.length} 段密文` : ''}`);
process.exit(failed ? 1 : 0);
