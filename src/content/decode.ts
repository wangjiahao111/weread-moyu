/**
 * 微信读书章节密文的本地解码。
 *
 * 格式：`<32 位 hex> <1 位分隔符> <base64>`，base64 解出来的就是章节 HTML。
 * 分片有两套命名：`e_0 / e_1 / e_3`（epub 版，e_0 含 <body>，e_1/e_3 是续文，e_2 是样式表）
 * 和 `t_0 / t_1`（文本版）。解码方式一样，这里不写死名字，靠内容特征区分。
 *
 * 拿到密文的正确位置是「阅读页自己的网络响应」——我们不碰签名，只捡它已经下载下来的数据。
 * 这样就完全不需要从 DOM 抠正文，也不存在「抓到目录」的问题。
 */

/** 32 位 hex + 1 位分隔符，后面必须是足够长的 base64 */
const CIPHER_HEAD = /^[0-9A-Fa-f]{32}.[A-Za-z0-9+/=_-]{40,}$/;

/**
 * 找一个字段里所有「32 位 hex + 1 位任意字符」的头。
 *
 * 为什么必须找而不只是跳开头 33 个字符：一个字段里可能塞了**多段**密文，
 * 每段各自带 33 位头。中间那 32 个 hex 字符（0-9A-F）全都在 base64 字母表里，
 * Node 的解码器不会报错，只会让之后的 4 字符分组**整体移位**，
 * 结果就是前半段文字正常、后半段全是控制字符——这正是「第二十八章乱码」的成因。
 */
const HEAD_SCAN = /[0-9A-Fa-f]{32}./g;

/**
 * 乱码率超过这个比例就认为整段解码失败。
 *
 * 阈值定在 12% 有实测依据：分组错位的坏数据乱码率在 40%~97%，
 * 而正常章节偶尔有几处源数据损坏（U+FFFD），量级只有 1~7%，两者拉得很开。
 * 介于两者之间的部分错位由 keepLine 逐行剔除，不必整章丢弃。
 */
export const GARBLED_LIMIT = 0.12;

/** 单行里的乱码比例超过这个就丢掉这一行（只影响那一行，不牵连整章） */
const LINE_GARBLED_LIMIT = 0.25;

export interface CipherPart {
	key: string;
	chars: number;
	html: string;
	/** 这一段的乱码率，正常是 0 */
	garbled: number;
	/** 原始密文，落盘留档用（出问题时能离线回放，不用重抓） */
	raw: string;
}

export interface DecodedChapter {
	text: string;
	parts: CipherPart[];
	skipped: string[];
	/** 是否按章节标题精确切出了目标章 */
	matched: boolean;
	/** 标题不完全一致、按最相似一章切的 */
	fuzzy: boolean;
	/** 实际切出来的章标题 */
	pickedTitle?: string;
	/** 正文整体乱码率 */
	garbled: number;
	/** 因乱码被丢弃的分片（正常应为空） */
	garbledParts: string[];
	/** 有分片被丢弃 = 这一章肯定是残缺的，调用方要提示，别当成完整正文 */
	incomplete: boolean;
	/** 每段解码时选中的策略，排错用 */
	strategies: string[];
	/**
	 * 正文里无法恢复的缺字数（用 □ 标出）。
	 * 实测每章 0~5 处，来源是服务端下发时那几个字节就已经坏了 —— 重复请求拿到的是
	 * 一模一样的结果，不是网络问题、也不是解码算法问题，本地补不回来。
	 */
	gaps: number;
}

export function looksLikeCipher(value: unknown): value is string {
	if (typeof value !== 'string' || value.length < 200) {
		return false;
	}
	return CIPHER_HEAD.test(value.replace(/\s+/g, ''));
}

/**
 * 一个字符是不是「中文正文里不可能出现的东西」。
 *
 * 判定用白名单而不是黑名单：错位解出来的字节会落在任意区段（实测最常见的是
 * 控制字符、C1、拉丁扩展、西里尔、私用区、U+FFFD），黑名单永远列不全。
 * 白名单只放中文正文真正会用到的区段，误判风险由 12% 的阈值兜着。
 */
export function isBadChar(code: number): boolean {
	// 空白类：不算坏字，但也算不上「正常汉字」
	if (code === 9 || code === 10 || code === 13 || code === 0x20 || code === 0xfeff || code === 0xa0) {
		return false;
	}
	if (code < 0x20) {
		return true;
	}
	if (code < 0x7f) {
		return false;
	}
	if (code < 0xa0) {
		return true;
	}
	if (code === 0xb7 || code === 0xd7) {
		return false;
	}
	if (code >= 0x100 && code <= 0x2ff) {
		return true;
	}
	if (code >= 0x300 && code <= 0x36f) {
		return false;
	}
	if (code >= 0x370 && code <= 0x52f) {
		return true;
	}
	// 通用标点（“ ” … — ）、箭头、数字序号
	if (code >= 0x2000 && code <= 0x21ff) {
		return false;
	}
	// 中日韩标点、假名、注音
	if (code >= 0x3000 && code <= 0x30ff) {
		return false;
	}
	if (code >= 0x3400 && code <= 0x9fff) {
		return false;
	}
	// 谚文
	if (code >= 0xac00 && code <= 0xd7af) {
		return false;
	}
	if (code >= 0xe000 && code <= 0xf8ff) {
		return true;
	}
	if (code >= 0xf900 && code <= 0xfaff) {
		return false;
	}
	if (code >= 0xfe30 && code <= 0xfe4f) {
		return false;
	}
	if (code >= 0xff01 && code <= 0xff60) {
		return false;
	}
	if (code >= 0xff61 && code <= 0xff9f) {
		// 半角片假名：中文书里不会出现，基本是截断后残留的半个字
		return true;
	}
	if (code >= 0xffe0 && code <= 0xffe6) {
		return false;
	}
	if (code === 0xfffd) {
		return true;
	}
	// 星平面（emoji、扩展汉字）按正常处理
	if (code >= 0x10000) {
		return false;
	}
	return true;
}

/**
 * 乱码率：控制字符、Latin-1 补充区、私用区在中文正文里几乎不可能出现。
 * 一旦出现就说明 base64 分组错位了（字节流被整体移了 1~3 位）。
 */
export function garbledRatio(text: string): number {
	if (!text) {
		return 1;
	}
	let bad = 0;
	let total = 0;
	for (const ch of text) {
		const c = ch.codePointAt(0)!;
		if (c === 9 || c === 10 || c === 13 || c === 0xfeff) {
			continue;
		}
		total += 1;
		if (isBadChar(c)) {
			bad += 1;
		}
	}
	return total ? Math.min(1, bad / total) : 0;
}

/**
 * 去掉首尾的坏字符。
 *
 * 分片是按字节切的，切点常常落在汉字中间：一段的结尾会剩半个字（U+FFFD），
 * 下一段的开头会剩另半个字节（一个控制符或半角假名）。这些残渣留着会
 * 混进正文、混进缓存、混进导出的 Markdown。
 */
export function trimJunkEdges(text: string): string {
	let start = 0;
	let end = text.length;
	while (start < end) {
		const c = text.codePointAt(start)!;
		if (!isBadChar(c) || c === 9 || c === 10 || c === 13) {
			break;
		}
		start += c > 0xffff ? 2 : 1;
	}
	while (end > start) {
		const c = text.codePointAt(end - 1)!;
		if (!isBadChar(c) || c === 9 || c === 10 || c === 13) {
			break;
		}
		end -= 1;
	}
	return text.slice(start, end);
}

export function isGarbled(text: string): boolean {
	return garbledRatio(text) > GARBLED_LIMIT;
}

/** 标准 base64 → UTF-8。长度 %4 === 1 是非法的，要先把尾巴扔掉再补齐 */
function b64ToText(body: string): string {
	let s = body;
	if (s.length % 4 === 1) {
		s = s.slice(0, -1);
	}
	const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
	try {
		return Buffer.from(s + pad, 'base64').toString('utf8');
	} catch {
		return '';
	}
}

/**
 * 把一段密文切成若干段 base64（每段都已去掉自己的 33 位头）。
 * 没有头（或头不在开头）时，整段当 base64 返回。
 */
export function splitSegments(clean: string): string[] {
	const cuts: number[] = [];
	HEAD_SCAN.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = HEAD_SCAN.exec(clean)) !== null) {
		cuts.push(m.index);
	}
	if (cuts.length < 2 || cuts[0] !== 0) {
		// 只有一个头（常规情况）或压根没有头
		return [clean];
	}
	return cuts.map((start, i) =>
		clean.slice(start + 33, i + 1 < cuts.length ? cuts[i + 1] : clean.length)
	);
}

/**
 * 候选起点。
 *
 * 之前固定「跳过 33 个字符」（32 位 hex + 1 位分隔符），实测**不成立**：
 * 同一章的两段密文，一段起点是 33，另一段是 35（还有 31、29 的）。
 * 起点差 2 个字符不是 4 的倍数，base64 分组就整体错位，
 * 解出来是 50% 以上的乱码 → 被当成「乱码分片」丢掉 → 后半章直接没了。
 *
 * 所以不猜了：33 附近整段扫一遍，另外保留「不跳头」的 0~4，
 * 谁解出来最干净就用谁（纯净 base64 用 0 才最长，也不会被带偏）。
 */
function candidateStarts(payload: string): number[] {
	const out: number[] = [0, 1, 2, 3, 4];
	for (let i = 24; i <= 40; i += 1) {
		out.push(i);
	}
	return out;
}

/** 32 位 hex 打头 = 带真实头部，此时「最优起点」应该在 33 附近 */
const HEAD_AT = /^[0-9A-Fa-f]{32}/;

interface Candidate {
	text: string;
	offset: number;
	garbled: number;
	/** 坏字绝对个数：起点多带几个字节的后果，用它比比例更准 */
	bad: number;
	/** 起点离「应有位置」有多远，同分时取近的 */
	dist: number;
}

function countBad(text: string): number {
	let n = 0;
	for (const ch of text) {
		if (isBadChar(ch.codePointAt(0)!)) {
			n += 1;
		}
	}
	return n;
}

function decodeAt(payload: string, offset: number, anchored: boolean): Candidate | undefined {
	if (offset >= payload.length) {
		return undefined;
	}
	const text = b64ToText(payload.slice(offset));
	if (!text.trim()) {
		return undefined;
	}
	return {
		text,
		offset,
		bad: countBad(text),
		garbled: garbledRatio(text),
		dist: anchored ? Math.abs(offset - 33) : offset,
	};
}

function scanPayload(payload: string): Candidate[] {
	const anchored = HEAD_AT.test(payload);
	const out: Candidate[] = [];
	for (const offset of candidateStarts(payload)) {
		const hit = decodeAt(payload, offset, anchored);
		if (hit) {
			out.push(hit);
		}
	}
	return out;
}

/**
 * a 比 b 更可信？
 *
 * 先看能不能读（乱码率），再比坏字绝对个数——起点头多带两个 char
 * 只会多出 1~2 个坏字，绝对值比比例敏感得多；
 * 然后取离应有起点更近的（少带/少丢内容），最后才比长度。
 */
function betterCandidate(a: Candidate, b: Candidate): boolean {
	const aOk = a.garbled <= GARBLED_LIMIT;
	const bOk = b.garbled <= GARBLED_LIMIT;
	if (aOk !== bOk) {
		return aOk;
	}
	if (!aOk) {
		return a.garbled < b.garbled;
	}
	if (a.bad !== b.bad) {
		return a.bad < b.bad;
	}
	if (a.dist !== b.dist) {
		return a.dist < b.dist;
	}
	return a.text.length > b.text.length;
}

function pickBest(cands: Candidate[]): Candidate | undefined {
	let best: Candidate | undefined;
	for (const cand of cands) {
		if (!best || betterCandidate(cand, best)) {
			best = cand;
		}
	}
	return best;
}

/**
 * 解码一段密文。
 *
 * 不再假定「跳 33 个字符后整体 base64」是唯一形态。实际有四种排布：
 *   1. 单段、带头：跳过头整体解           ← 绝大多数章节
 *   2. 单段、不带头：整段直接解
 *   3. 多段、每段带头：按头切开分别解再拼
 *   4. 多段、只有首段带头：后续是 base64 的延续，必须整段拼起来再解（否则错位）
 * 而且「跳过多少」本身就是浮动的（见 candidateStarts），所以起点也一起搜。
 */
export function decodeCipherDetailed(
	raw: string
): { text: string; strategy: string; garbled: number; offset: number } {
	const clean = raw.replace(/\s+/g, '');
	const segments = splitSegments(clean);

	// 1) 整段当一个 payload 扫
	const single = pickBest(scanPayload(clean));
	let best = single;
	let mode: 'single' | 'merged' | 'split' = 'single';

	if (segments.length > 1) {
		// 2) 段头合并（首段带头、后续是纯 base64 延续）
		const merged = pickBest(scanPayload(segments.join('')));
		if (merged && (!best || betterCandidate(merged, best))) {
			best = merged;
			mode = 'merged';
		}
		// 3) 每段各自搜起点，解完再拼
		const pieces = segments.map((seg) => pickBest(scanPayload(seg)));
		if (pieces.every((p) => p !== undefined)) {
			const ready = pieces as Candidate[];
			const text = ready.map((p) => p.text).join('');
			const split: Candidate = {
				text,
				offset: ready[0].offset,
				garbled: garbledRatio(text),
				bad: countBad(text),
				dist: ready[0].dist,
			};
			if (!best || betterCandidate(split, best)) {
				best = split;
				mode = 'split';
			}
		}
	}

	if (!best) {
		return { text: '', strategy: '解码失败', garbled: 1, offset: 0 };
	}

	const trimmed = trimJunkEdges(best.text);
	const text = trimmed || best.text;

	let strategy: string;
	if (mode === 'split') {
		strategy = `按 ${segments.length} 段头切分解码`;
	} else if (mode === 'merged' || best.offset !== 33) {
		strategy = `调整起点解码（起点 ${best.offset}）`;
	} else {
		strategy = '跳过头整体解码';
	}
	return { text, strategy, garbled: garbledRatio(text), offset: best.offset };
}

/** 跳过 33 个字符（或按多段头切分）后 base64 解码为 UTF-8 文本 */
export function decodeCipher(raw: string): string {
	return decodeCipherDetailed(raw).text;
}

/** e_0 是完整文档，其余是片段；取 <body> 内的内容 */
export function pickBody(html: string): string {
	const m = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
	return m ? m[1] : html;
}

function cjkCount(text: string): number {
	const m = text.match(/[\u4e00-\u9fa5]/g);
	return m ? m.length : 0;
}

/** e_2 是 CSS：几乎没有汉字、带大括号 */
function isStylesheet(html: string): boolean {
	if (!html.includes('{') || !html.includes('}')) {
		return false;
	}
	return cjkCount(html) < Math.max(10, html.length * 0.02);
}

/**
 * 在任意 JSON 里递归找出所有密文字段。
 * 不绑定具体 schema——接口改字段名也能继续用。
 */
export function collectCipher(node: unknown, out: Map<string, string>, path = 'root', depth = 0): void {
	if (depth > 8 || node === null || node === undefined) {
		return;
	}
	if (typeof node === 'string') {
		if (looksLikeCipher(node) && !out.has(path)) {
			out.set(path, node);
		}
		return;
	}
	if (Array.isArray(node)) {
		node.forEach((item, i) => collectCipher(item, out, `${path}[${i}]`, depth + 1));
		return;
	}
	if (typeof node === 'object') {
		for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
			collectCipher(value, out, `${path}.${key}`, depth + 1);
		}
	}
}

/**
 * 用 key 里最后一个数字决定顺序，保证 t_0 → t_1 → t_2 这类分片的拼接顺序。
 * 分片命名不写死：e_0/e_1（epub）和 t_0/t_1（文本）都能排对。
 */
function lastNumber(key: string): number {
	const m = key.match(/(\d+)(?!.*\d)/);
	return m ? Number(m[1]) : 0;
}

function naturalCompare(a: string, b: string): number {
	const diff = lastNumber(a) - lastNumber(b);
	return diff !== 0 ? diff : a.localeCompare(b);
}

export function decodeChapter(map: Map<string, string>, expectedTitle?: string): DecodedChapter {
	const parts: CipherPart[] = [];
	const skipped: string[] = [];
	const garbledParts: string[] = [];
	const strategies: string[] = [];
	const keys = Array.from(map.keys()).sort(naturalCompare);

	for (const key of keys) {
		const raw = map.get(key);
		if (!raw) {
			continue;
		}
		let html = '';
		let strategy = '';
		let ratio = 1;
		try {
			const detail = decodeCipherDetailed(raw);
			html = detail.text;
			strategy = detail.strategy;
			ratio = detail.garbled;
		} catch {
			skipped.push(`${key}（解码失败）`);
			continue;
		}
		if (!html.trim()) {
			skipped.push(`${key}（空）`);
			continue;
		}
		// 乱码段绝不能进正文——它会把整章变成一堆控制字符，而且看不出是哪一步错的
		if (ratio > GARBLED_LIMIT) {
			garbledParts.push(`${shortName(key)}（${(ratio * 100).toFixed(1)}% 乱码 · ${strategy}）`);
			continue;
		}
		if (isStylesheet(html)) {
			skipped.push(`${key}（样式表 ${html.length} 字符）`);
			continue;
		}
		strategies.push(`${shortName(key)}:${strategy}`);
		parts.push({ key, chars: html.length, html: pickBody(html), garbled: ratio, raw });
	}

	// 正文和阅读器界面按钮混在同一份 HTML 里（「点评一下」「推荐」这类），
	// 有段落标记时只认段落，比整段 innerText 干净得多。
	const joined = parts.map((p) => p.html).join('\n');
	// 在 HTML 原文上算一次：htmlToText 会清掉替换符，只看清洗后的文本会低估乱码程度
	const htmlGarbled = garbledRatio(joined);
	const full = htmlToText(joined);

	// 已知目标章节标题时，先按标题切片——密文常常一次带着书籍信息页和好几章
	let text: string | undefined;
	let matched = false;
	let fuzzy = false;
	let pickedTitle: string | undefined;
	if (expectedTitle) {
		const sliced = sliceChapter(full, expectedTitle);
		if (sliced.matched && sliced.text.length >= 50) {
			text = sliced.text;
			matched = true;
			fuzzy = sliced.fuzzy;
			pickedTitle = sliced.pickedTitle;
		}
	}
	if (text === undefined) {
		text = paragraphText(joined) ?? full;
	}
	return {
		text,
		parts,
		skipped,
		matched,
		fuzzy,
		pickedTitle,
		garbled: Math.max(htmlGarbled, garbledRatio(text)),
		garbledParts,
		// 丢掉任何一段都意味着正文少了一截，必须让上层知道
		incomplete: garbledParts.length > 0,
		strategies,
		gaps: countGaps(text),
	};
}

/** 日志里只留 key 的最后两段，避免刷屏 */
function shortName(key: string): string {
	const tail = key.split(/[./]/).filter(Boolean).slice(-2).join('.');
	return tail || key;
}

/** 阅读器界面文案，短行命中即丢 */
const UI_LABELS =
	/(点评|推荐|想法|划线|书架|目录|分享|举报|投诉|设置|进度|购买|会员|试读|本章|上一章|下一章|下一页|上一页|全部|展开|收起|字号|夜间|听书|笔记|下载|缓存|退出|登录|关注|赞赏|月票)/;

/**
 * 一行里异常字符占比过高 = 这一行是乱码（分组错位的产物）。
 * 只丢这一行，不牵连整章：分区错位往往只毁掉后半部分，前半仍然可读。
 */
function lineGarbled(s: string): boolean {
	if (s.length < 6) {
		return false;
	}
	let bad = 0;
	for (const ch of s) {
		if (isBadChar(ch.codePointAt(0)!)) {
			bad += 1;
		}
	}
	return bad / s.length > LINE_GARBLED_LIMIT;
}

/** 这一行像不像正文 */
export function keepLine(line: string): boolean {
	const s = line.replace(/\s+/g, '');
	if (!s) {
		return false;
	}
	// 乱码行一个字都不能留，否则会跟着缓存和导出跑出去
	if (lineGarbled(s)) {
		return false;
	}
	// 纯数字、纯标点（页码、分隔符）
	if (/^[\d.、,:：;；\-—…·()（）\[\]【】"'“”]+$/.test(s)) {
		return false;
	}
	if (s.length <= 14 && UI_LABELS.test(s)) {
		return false;
	}
	return true;
}

/**
 * 界面文字识别：密文没抓到、退回 DOM 时，很容易把「全书完 / 点评此书 / 删除确认」那套
 * 阅读器结尾页当成正文。这种文本会带着几千字按钮文案进缓存，还会被导出成 Markdown。
 *
 * 判定：命中 2 条以上强特征才算（单条可能是正文里恰好提到的词）。
 */
const JUNK_MARKERS = [
	/微信读书推荐值/,
	/我要点评此书/,
	/点评此书/,
	/确定删除吗/,
	/暂无评论/,
	/标记读完/,
	/全\s*书\s*完/,
	/已阅读\s*\d+\s*小时/,
	/阅读\s*\d+(\.\d+)?\s*万人/,
];

export function looksLikeUiJunk(text: string): boolean {
	if (!text || text.length < 30) {
		return false;
	}
	const hit = JUNK_MARKERS.filter((re) => re.test(text)).length;
	if (hit >= 2) {
		return true;
	}
	// 没有换行、又长又全是空格的「竖排字幕」也是界面元素
	const lines = text.split('\n').filter((line) => line.trim());
	return text.length > 400 && lines.length <= 2 && hit >= 1;
}

/** 剥标签、解实体，行内换行压成空格 */
function textOf(fragment: string): string {	const stripped = fragment.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
	return decodeEntities(stripped)
		.split('\n')
		.map((line) => line.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim())
		.filter(Boolean)
		.join(' ');
}

/** 章末的界面残留，从这些位置截断 */
const END_RE =
	/^(点评此书|复制全部笔记|书友想法|写想法|公开发表|上\s*一\s*页|下\s*一\s*页|试读结束|暂无评论|发\s*表|回复|赞|全部\s*\(|微信读书推荐值)/;

/** 去掉空白、标点、章节序号，只留可比较的标题主体 */
function loose(text: string): string {
	return text
		.replace(/\s+/g, '')
		.replace(/^第[0-9零一二三四五六七八九十百千两]+[章回节]/, '')
		.replace(/^\d+[.、]/, '')
		.replace(/[·・:：,，.。!！?？"'“”‘’《》()（）\-—]/g, '');
}

/** 「第X章」可能出现在行中间——有些排版把章标题和正文挤在同一行 */
const HEADING_ANY = /第\s*[0-9零一二三四五六七八九十百千两]{1,6}\s*[章回节]/g;
/** 后续行里，行首出现「第12章」即认为是下一章 */
const NEXT_HEADING = /^第\s*\d{1,4}\s*[章回节]/;

/** 从 from 开始跳过标题正文（忽略空白），返回标题结束后的下标 */
function skipTitle(line: string, from: number, title: string): number {
	let i = from;
	let need = title.length;
	while (i < line.length && need > 0) {
		if (!/\s/.test(line[i])) {
			need -= 1;
		}
		i += 1;
	}
	return i;
}

/**
 * 定位目标章节。
 *
 * 只认两种「真的是标题」的形态：
 *   heading —— 行首「第X章 + 标题」
 *   title   —— 整行就是标题（没有「第X章」前缀的 epub 排版）
 *
 * 以前还有第三种「短行里包含标题」，这是**重大 bug 的来源**：
 * 正文里出现书名/章名的句子（「你熟悉的那些人他们都已经成为历史」、
 * 「“很强啊……”」）会被当成章节起点，于是**前面上千字被整段丢掉**，
 * 而丢掉的部分看起来像是「这章本来就这么短」。第 3 章、第 8 章就是这么短掉的。
 */
function locateChapter(
	lines: string[],
	target: string
): { line: number; cut: number; title: string; kind: 'heading' | 'title' } | undefined {
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		HEADING_ANY.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = HEADING_ANY.exec(line)) !== null) {
			// 「第X章」必须出现在行首：正文里「他翻到第三章，发现……」这种句子不算章节起点
			if (match.index !== line.search(/\S/)) {
				continue;
			}
			const after = match.index + match[0].length;
			if (loose(line.slice(after)).startsWith(target)) {
				return {
					line: i,
					cut: skipTitle(line, after, target),
					title: loose(line.slice(after)).slice(0, 30),
					kind: 'heading',
				};
			}
		}
	}
	for (let i = 0; i < lines.length; i += 1) {
		const trimmed = lines[i].replace(/^[\s\u3000]+/, '');
		// 整行等于标题，且这一行本身不像小说正文：太长、带引号、带句末标点都不算标题
		if (
			trimmed.length <= 30 &&
			loose(trimmed) === target &&
			!/[“”"'‘’]/.test(trimmed) &&
			!/[。！？]$/.test(trimmed)
		) {
			return { line: i, cut: lines[i].length, title: loose(lines[i]), kind: 'title' };
		}
	}
	return undefined;
}

/** 把全文里所有「第X章」切点列出来，供相似匹配兜底 */
function sectionsOf(lines: string[]): Array<{ line: number; cut: number; title: string }> {
	const out: Array<{ line: number; cut: number; title: string }> = [];
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		HEADING_ANY.lastIndex = 0;
		let match: RegExpExecArray | null;
		while ((match = HEADING_ANY.exec(line)) !== null) {
			const after = match.index + match[0].length;
			const rawRest = line.slice(after).replace(/^[\s\u3000]+/, '');
			const title = rawRest.split(/[“”"'‘’：:，,。、!！?？]/)[0].slice(0, 30);
			const cut = after + (line.length - after - rawRest.length) + title.length;
			out.push({ line: i, cut, title });
		}
	}
	return out;
}

/** 标题不完全一样时，挑开头重合最多的一章 */
function bestSection(lines: string[], target: string): { line: number; cut: number; title: string } | undefined {
	let best: { line: number; cut: number; title: string } | undefined;
	let bestScore = 0;
	for (const section of sectionsOf(lines)) {
		const title = loose(section.title);
		let score = 0;
		while (score < title.length && score < target.length && title[score] === target[score]) {
			score += 1;
		}
		if (score > bestScore) {
			bestScore = score;
			best = section;
		}
	}
	return bestScore >= 2 ? best : undefined;
}

/** 兜底：取最长的一段（密文里没有目标章节时，至少给出一章完整内容而不是全部混在一起） */
function longestSection(lines: string[]): { line: number; cut: number; title: string } | undefined {
	const sections = sectionsOf(lines);
	if (!sections.length) {
		return undefined;
	}
	let best = sections[0];
	let bestChars = -1;
	for (let i = 0; i < sections.length; i += 1) {
		const end = i + 1 < sections.length ? sections[i + 1].line : lines.length;
		const chars = lines.slice(sections[i].line, end).join('').length;
		if (chars > bestChars) {
			bestChars = chars;
			best = sections[i];
		}
	}
	return best;
}

/**
 * 密文里往往一次带着好几章（还有书籍信息页、会员提示），
 * 按目标章节标题切出这一章：标题处开始，到下一个章标题或界面残留为止。
 *
 * 但**大多数情况下这一段密文就是这一章本身**：章标题根本不在密文里
 * （标题是渲染上去的，或者这一屏从上一章末尾开始）。
 * 这时候切章只会有害——所以找不到真标题就整段返回。
 */
export function sliceChapter(
	full: string,
	expectedTitle: string
): { text: string; matched: boolean; fuzzy: boolean; pickedTitle?: string } {
	const target = loose(expectedTitle);
	if (!target) {
		return { text: full, matched: false, fuzzy: false };
	}
	const lines = full.split('\n');
	const sections = sectionsOf(lines);
	let hit: { line: number; cut: number; title: string; kind: 'heading' | 'title' } | undefined =
		locateChapter(lines, target);
	let fuzzy = false;
	if (!hit) {
		if (!sections.length) {
			// 没有任何「第X章」：这说明密文没带章边界，它就是本章正文，别切
			return { text: full, matched: false, fuzzy: false };
		}
		// 有章边界但标题对不上（标题被改过/截断）→ 挑开头最像的一章
		const near = bestSection(lines, target);
		if (near) {
			hit = { ...near, kind: 'heading' };
			fuzzy = true;
		}
	}
	if (!hit) {
		// 兜底：取最长的一章（至少给出一章完整内容，而不是全部混在一起）
		const longest = longestSection(lines);
		if (!longest) {
			return { text: full, matched: false, fuzzy: false };
		}
		hit = { ...longest, kind: 'heading' };
		fuzzy = true;
	}

	const body: string[] = [];
	const head = lines[hit.line]
		.slice(hit.cut)
		.replace(/^[\s\u3000]+/, '')
		.replace(/^[·:：,，.。、!！?？"'“”]+/, '');
	if (head) {
		body.push(head);
	}
	for (let i = hit.line + 1; i < lines.length; i += 1) {
		const line = lines[i];
		const trimmed = line.replace(/^[\s\u3000]+/, '');
		if (NEXT_HEADING.test(trimmed) || END_RE.test(line.replace(/\s+/g, ''))) {
			break;
		}
		body.push(line);
	}
	const text = body.filter((line) => keepLine(line)).join('\n').trim();

	// 安全阀：切完只剩不到一半，而且切点是「整行等于标题」这种弱证据，就当没切。
	// 正文里恰好有一行只有章节名（比如引用、目录残留）时，宁可多留也不要丢内容。
	if (hit.kind === 'title' && text.length < full.length * 0.5) {
		return { text: full, matched: false, fuzzy: false };
	}
	return {
		text,
		matched: true,
		fuzzy,
		pickedTitle: hit.title,
	};
}

/**
 * 只取 <p> 段落。段落是正文最稳定的结构标记，界面按钮通常在 div/a/button 里，
 * 这样能一次性甩掉大部分噪音。段落太少（<3）就说明这章的排版不是段落式的，返回 undefined 走兜底。
 */
export function paragraphText(html: string): string | undefined {
	const out: string[] = [];
	const re = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
	let match: RegExpExecArray | null;
	while ((match = re.exec(html)) !== null) {
		const text = textOf(match[1]);
		if (text && keepLine(text)) {
			out.push(text);
		}
	}
	return out.length >= 3 ? out.join('\n') : undefined;
}


const NAMED_ENTITIES: Record<string, string> = {
	nbsp: ' ',
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	hellip: '…',
	mdash: '—',
	ndash: '–',
	ldquo: '“',
	rdquo: '”',
	lsquo: '‘',
	rsquo: '’',
	middot: '·',
};

export function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9A-Fa-f]+|[a-zA-Z]+);/g, (whole, body: string) => {
		if (body[0] === '#') {
			const code =
				body[1] === 'x' || body[1] === 'X'
					? parseInt(body.slice(2), 16)
					: parseInt(body.slice(1), 10);
			return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : '';
		}
		return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
	});
}

/** 无法恢复的缺字标记：服务端下发的字节本身就坏了，本地补不回来 */
export const GAP_MARK = '□';

/** 统计正文里有多少处缺字 */
export function countGaps(text: string): number {
	return (text.match(/□/g) ?? []).length;
}

/** 章节 HTML → 干净的纯文本，一段一行 */
export function htmlToText(html: string): string {
	const text = html
		.replace(/<\?xml[^>]*\?>/gi, '')
		.replace(/<!DOCTYPE[^>]*>/gi, '')
		.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, '')
		.replace(/<br\s*\/?>/gi, '\n')
		.replace(/<\/(p|div|h[1-6]|li|section|blockquote)>/gi, '\n')
		.replace(/<[^>]+>/g, '');

	const cleaned = decodeEntities(text)
		.replace(/\r\n?/g, '\n')
		.split('\n')
		.map((line) => line.replace(/\u00a0/g, ' ').replace(/^[\s\u3000]+|[\s\u3000]+$/g, ''))
		// 先让 keepLine 看到 U+FFFD（它靠这个判断乱码行），最后再替换成可见标记
		.filter((line) => line.length > 0 && keepLine(line))
		.join('\n');
	// 原来是把替换符直接删掉 —— 结果「许青就喜欢」变成「许喜欢」，读者完全看不出少了字。
	// 现在合并成一个个 □：缺就是缺，能看见，才知道该去核对。
	return cleaned.replace(/\uFFFD+/g, GAP_MARK);
}
