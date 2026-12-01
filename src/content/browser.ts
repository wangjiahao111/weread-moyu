import { parseCookie } from '../api/http';
import { readerUrl } from '../api/encode';
import type { Creds } from '../api/types';
import { collectCipher, decodeChapter, looksLikeCipher, looksLikeUiJunk } from './decode';

type Any = any;

/**
 * 正文抓取。
 *
 * 主通道：阅读页自己会去下载章节密文（e_0/e_1/e_3 或 t_0/t_1），我们在路由层不拦截它，
 * 而是监听网络响应把密文捡下来，用 decode.ts 在本地解开。好处是不碰签名、不用抠 DOM，
 * 也就不会再把目录当成正文。
 *
 * 兜底通道：万一密文没抓到（接口改版、章节是纯图片），退回 DOM 提取。
 *
 * 章节切换用 /web/reader/{book}k{chapter} 深链（已验证可用），比点目录稳。
 *
 * 副作用控制：拦截 POST /web/book/read（进度上报），避免污染真实阅读进度。
 * 必须按「方法 + 路径」拦截——同路径的 GET 是拉正文，拦掉即白屏。
 */

let browser: Any | undefined;
let launching: Promise<Any> | undefined;
let idleTimer: NodeJS.Timeout | undefined;
/**
 * 长任务（整本缓存）持有计数。
 * 大于 0 时 closeBrowser() 不真的关浏览器——否则用户在缓存期间点「停止阅读」，
 * 会把缓存任务正在用的页面一起关掉，接下来每章都失败。
 */
let holds = 0;

const CONTENT_SELECTORS = ['#preRenderContent', '#renderTargetContent', '.readerChapterContent'];

/** 等章节密文的上限。分片是几个独立请求，正常 1~3 秒内到齐 */
const CIPHER_TIMEOUT_MS = 12000;

/**
 * 注入到页面里的钩子：把阅读器自己解出来的正文留一份。
 *
 * 阅读器的还原方式是 `decodeURIComponent(escape(atob(密文)))`。
 * 密文本身被服务端动过几处（我们直接解会得到坏字节），但客户端这条链路出来的是完好的，
 * 所以不去复刻它的修补逻辑，直接取它算好的结果。
 */
const CLIENT_TEXT_HOOK = `(() => {
  try {
    const store = [];
    Object.defineProperty(window, '__wrPlain', { get: () => store, configurable: true });
    const keep = (s) => {
      if (typeof s !== 'string' || s.length < 200) return;
      if (/<(div|p|span|html|body|section)\\b/i.test(s.slice(0, 400))) return;
      const cjk = (s.match(/[\\u4e00-\\u9fff]/g) || []).length;
      if (cjk < 100) return;
      if (store.indexOf(s) < 0) store.push(s);
    };
    const atob = window.atob;
    window.atob = function (input) {
      const bin = atob.apply(this, arguments);
      try { keep(decodeURIComponent(escape(bin))); } catch (e) { /* 不是 UTF-8 就算了 */ }
      return bin;
    };
  } catch (e) { /* 钩不上就退回自己解 */ }
})();`


function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface LaunchOptions {
	channel: string;
	log: (msg: string) => void;
}

/** 一次抓取留下的分片证据：密文 + key + 是否丢段 */
export interface CaptureInfo {
	raws: string[];
	keys: string[];
	incomplete: boolean;
}

export interface Candidate {
	name: string;
	length: number;
	head: string;
}

export async function ensureBrowser(opts: LaunchOptions): Promise<Any> {
	if (browser) {
		return browser;
	}
	if (!launching) {
		launching = (async () => {
			let pw: Any;
			try {
				pw = require('playwright-core');
			} catch {
				throw new Error('缺少依赖 playwright-core，请在插件目录执行 npm install 后重载窗口。');
			}
			const channels =
				opts.channel && opts.channel !== 'auto' ? [opts.channel] : ['chrome', 'msedge'];
			const errors: string[] = [];
			for (const channel of channels) {
				try {
					const instance = await pw.chromium.launch({
						channel,
						headless: true,
						args: ['--disable-blink-features=AutomationControlled'],
					});
					opts.log(`[browser] 已启动 ${channel}`);
					return instance;
				} catch (err) {
					errors.push(`${channel}: ${String(err).split('\n')[0]}`);
				}
			}
			throw new Error(
				`没有可用的浏览器内核，请确认装了 Chrome 或 Edge，或在设置里指定 weread.browserChannel。\n${errors.join('\n')}`
			);
		})().catch((err) => {
			launching = undefined;
			throw err;
		});
	}
	browser = await launching;
	return browser;
}

export async function closeBrowser(force = false): Promise<void> {
	if (holds > 0 && !force) {
		// 还有长任务在用，交给它结束后的 releaseBrowser() 收尾
		return;
	}
	if (idleTimer) {
		clearTimeout(idleTimer);
		idleTimer = undefined;
	}
	const instance = browser;
	browser = undefined;
	launching = undefined;
	if (instance) {
		await instance.close().catch(() => undefined);
	}
}

/** 长任务开始：期间 closeBrowser 不生效 */
export function holdBrowser(): void {
	holds += 1;
}

/** 长任务结束：计数归零后重新开始空闲计时 */
export function releaseBrowser(): void {
	holds = Math.max(0, holds - 1);
	if (holds === 0) {
		touchIdle();
	}
}

/** 日志里只留最后两段路径，避免刷屏 */
function shortKey(key: string): string {
	const tail = key.split(/[./]/).filter(Boolean).slice(-2).join('.');
	return tail || key;
}

/**
 * 章节结尾正常应该落在句末标点上。
 * 落在半个词上（比如「他把旁边的」）说明后面还有内容没下来。
 */
function tailUnfinished(text: string): boolean {
	const tail = text.trim().slice(-6);
	if (!tail) {
		return true;
	}
	return !/[。！？…”’」』）】\.!?~～]$/.test(tail);
}

/** 去掉空白、标点、章节序号，只留可比较的标题主体 */
function looseTitle(title: string): string {
	return title
		.replace(/\s+/g, '')
		.replace(/^第[0-9一二三四五六七八九十百]+[章节篇回]/, '')
		.replace(/^\d+[.、\s]*/, '')
		.replace(/[·・:：,，.。!！?？"'“”‘’《》()（）\-—]/g, '');
}

function touchIdle(): void {
	if (idleTimer) {
		clearTimeout(idleTimer);
	}
	idleTimer = setTimeout(() => void closeBrowser(), 5 * 60 * 1000);
	idleTimer.unref?.();
}

/** 抓到的一段密文，连它属于哪一章一起记下来 */
interface CapturedPart {
	raw: string;
	url: string;
	chapterUid?: number;
	bytes: number;
	contentType: string;
}

/**
 * 从请求里挖出 chapterUid。
 * 分片 URL 对所有章节都一样（`/web/book/chapter/t_0`），只有 query 或 POST body
 * 才带得动章节信息，所以两处都找。
 */
function extractChapterUid(url: string, postData: string): number | undefined {
	const text = `${url} ${postData}`;
	const patterns = [
		/[?&](?:chapterUid|chapter_uid|cu)=(\d{3,})/i,
		/["']?(?:chapterUid|chapter_uid)["']?\s*[:=]\s*(\d{3,})/i,
		/%22(?:chapterUid|chapter_uid)%22%3A(\d{3,})/i,
	];
	for (const re of patterns) {
		const m = text.match(re);
		if (m) {
			return Number(m[1]);
		}
	}
	return undefined;
}

/** 一本书一个浏览器上下文，同一页复用，切章只导航不重开 */
export class BookPage {
	/**
	 * 本次导航抓到的密文。
	 * key 前缀带上 chapterUid（`123456#/web/book/chapter/t_0`），
	 * 这样即使阅读页预取相邻章节，也不会把 A 章的 t_0 和 B 章的 t_1 拼到一起。
	 */
	private cipher = new Map<string, CapturedPart>();
	/** 抓到密文的响应 URL，排错用 */
	private cipherFrom: string[] = [];
	/** 还在读 body 的响应，取正文前要等它们收尾 */
	private pending = new Set<Promise<void>>();
	/** 本次要读的章节 */
	private targetUid?: number;
	/** 本次要读的章节标题，用于从「一次带好几章」的密文里切出目标章 */
	private expectedTitle?: string;
	/** 服务端标注的章节字数，用来判断分片是不是抓全了 */
	private expectedChars?: number;
	/** assemble() 结果缓存，key 是密文段数——collectCipher 会反复调用它 */
	private assembled?: { size: number; text: string; detail: string };
	/** 上一次成功解码的结果，导出命令要用 */
	private lastDecoded?: { text: string; parts: Array<{ key: string; chars: number; html: string }> };
	/** 上次解码每段用了哪种策略、哪些段因为乱码被丢弃 */
	private lastStrategies: string[] = [];
	private lastGarbled: { ratio: number; parts: string[] } = { ratio: 0, parts: [] };
	/** 上次抓到的原始密文，写缓存时留档，日后能离线重解 */
	private lastRaws: string[] = [];
	/** 与 lastRaws 一一对应的分片 key（`uid#/web/book/chapter/t_0`） */
	private lastRawKeys: string[] = [];
	/** 最近一次 goto 取到的正文（密文优先，兜底才是 DOM） */
	private lastTextValue = '';

	/** open() 内部已经取过一次正文，外部直接用它，别再从 DOM 重取 */
	get lastText(): string {
		return this.lastTextValue;
	}

	/** 上次抓到的原始密文分片（缓存留档 / 离线复现用） */
	get capturedRaws(): string[] {
		return this.lastRaws;
	}

	/**
	 * 分片留档：密文 + 对应 key + 是否有段被丢弃。
	 *
	 * key 一定要一起存：离线和「按到达顺序」拼出来的正文可能是错的
	 * （t_1 先到很常见），排查时会得出完全相反的结论。
	 */
	get captureInfo(): CaptureInfo {
		return {
			raws: this.lastRaws,
			keys: this.lastRawKeys,
			incomplete: this.lastGarbled.parts.length > 0,
		};
	}

	/** 上次解码的策略与乱码情况 */
	get lastDecodeInfo(): { strategies: string[]; garbled: number; garbledParts: string[] } {
		return { strategies: this.lastStrategies, garbled: this.lastGarbled.ratio, garbledParts: this.lastGarbled.parts };
	}

	private constructor(
		private readonly ctx: Any,
		private readonly page: Any,
		private readonly log: (msg: string) => void
	) {}

	static async open(
		creds: Creds,
		bookId: string,
		chapterUid: number | undefined,
		opts: LaunchOptions,
		expectedTitle?: string,
		expectedChars?: number
	): Promise<BookPage> {
		const instance = await ensureBrowser(opts);
		const ctx = await instance.newContext({
			userAgent: creds.ua,
			locale: 'zh-CN',
			viewport: { width: 1200, height: 900 },
		});

		const jar = parseCookie(creds.cookie);
		await ctx.addCookies(
			Object.entries(jar).map(([name, value]) => ({
				name,
				value,
				domain: '.weread.qq.com',
				path: '/',
			}))
		);

		// 关键一步：不要自己解 base64。
		//
		// 实测（同一章抓三遍、逐字符比对）：密文里每章有几处 32 位头之外的字符被替换过，
		// 我们自己 base64 解码会得到「行□力也太强了」这种残缺；而客户端用的是
		// decodeURIComponent(escape(atob(拼好的密文)))，出来的正文是完好的「行动力也太强了」。
		// 也就是说：拼装/修补这段逻辑在它自己的 JS 里，我们复刻不出来，但可以直接要结果。
		//
		// 所以在页面脚本执行前挂上 atob 钩子，把它解出来的正文留一份。
		await ctx.addInitScript(CLIENT_TEXT_HOOK);
		const page = await ctx.newPage();

		// 只拦 POST /web/book/read（进度上报），GET 放行否则正文拉不出来
		await page.route('**/web/book/read**', async (route: Any) => {
			if (route.request().method() === 'POST') {
				await route.fulfill({
					status: 200,
					contentType: 'application/json',
					body: '{"errcode":0,"errCode":0}',
				});
				return;
			}
			await route.continue();
		});
		// 阅读用不到图片/字体/媒体
		await page.route('**/*', async (route: Any) => {
			const type = route.request().resourceType();
			if (type === 'image' || type === 'font' || type === 'media') {
				await route.abort();
				return;
			}
			await route.continue();
		});

		const session = new BookPage(ctx, page, opts.log);
		page.on('response', (resp: Any) => session.absorb(resp));

		try {
			await session.goto(bookId, chapterUid, opts.log, expectedTitle, expectedChars);
		} catch (err) {
			await session.close();
			throw err;
		}
		return session;
	}

	/**
	 * 监听每一个响应，把章节密文捡下来。
	 *
	 * 不假设分片叫什么名字：`e_0/e_1` 是 epub 版，`t_0/t_1` 是文本版，字段名随时会变，
	 * 所以只用 URL 当 key，内容靠「看起来像密文」来判定。
	 *
	 * 但分片 URL 对所有章节都一样，必须把 chapterUid 一起带上，否则预取的相邻章节会串台。
	 */
	private absorb(resp: Any): void {
		const task = (async () => {
			try {
				const request = typeof resp.request === 'function' ? resp.request() : undefined;
				const url = String(request?.url?.() ?? resp.url() ?? '');
				if (!/weread\.qq\.com/.test(url)) {
					return;
				}
				const status = resp.status();
				if (status < 200 || status >= 300) {
					return;
				}
				const path = url.replace(/^https?:\/\/[^/]+/, '').split('?')[0];
				const contentType = String(resp.headers()['content-type'] || '').toLowerCase();
				const chapterUrl = /\/web\/book\/chapter\//.test(url);
				// 只读可能是内容的响应，避免把 JS/CSS/图片全拉一遍
				const maybeContent =
					chapterUrl ||
					contentType.includes('json') ||
					contentType.includes('text/plain') ||
					contentType.includes('octet-stream');
				if (!maybeContent) {
					return;
				}

				let postData = '';
				try {
					postData = String(request?.postData?.() ?? '');
				} catch {
					postData = '';
				}
				const chapterUid = extractChapterUid(url, postData);

				const body = await resp.text();
				if (!body || body.length < 200) {
					return;
				}
				const trimmed = body.trim();

				// key 前缀放 chapterUid：预取到别的章时不会挤掉当前章的同名分片
				const key = `${chapterUid ?? '?'}#${path}`;
				const found = new Map<string, string>();
				if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
					try {
						collectCipher(JSON.parse(trimmed), found, key);
					} catch {
						/* 不是 JSON，按纯密文再试一次 */
					}
				}
				if (!found.size && looksLikeCipher(trimmed)) {
					found.set(`${key}#raw`, trimmed);
				}

				let added = 0;
				let dropped = 0;
				for (const [k, v] of found) {
					if (this.targetUid !== undefined && chapterUid !== undefined && chapterUid !== this.targetUid) {
						dropped += 1;
						continue;
					}
					if (this.addCipher(k, { raw: v, url, chapterUid, bytes: body.length, contentType })) {
						added += 1;
					}
				}
				const uidText = chapterUid === undefined ? 'uid未知' : `uid=${chapterUid}`;
				if (added) {
					this.cipherFrom.push(`${path}（${uidText}）`);
					this.log(`[net] 命中 ${path} · ${uidText} · ${contentType || '无 content-type'} · ${body.length} 字节 · +${added} 段`);
				} else if (dropped) {
					this.log(`[net] 丢弃 ${path} · ${uidText} · 不是当前章 ${this.targetUid}`);
				} else if (chapterUrl) {
					// 章节接口返回了但里面没有密文，说明格式又变了，把线索留全
					this.log(
						`[net] ${path} 没有密文 · ${uidText} · ${contentType || '无 content-type'} · ${body.length} 字节 · 开头 ${trimmed.slice(0, 60)}`
					);
				}
			} catch {
				/* 响应体可能已被浏览器丢弃，忽略 */
			}
		})();
		this.pending.add(task);
		void task.finally(() => this.pending.delete(task));
	}

	/** 同一段内容可能被多个接口重复下发，按内容去重 */
	private addCipher(key: string, part: CapturedPart): boolean {
		if (this.cipher.has(key)) {
			return false;
		}
		for (const existing of this.cipher.values()) {
			if (existing.raw === part.raw) {
				return false;
			}
		}
		this.cipher.set(key, part);
		// 有新分片就必须重解，缓存作废
		this.assembled = undefined;
		return true;
	}

	/** 等所有在途响应读完 body（最多 2 秒） */
	private async settle(timeout = 2000): Promise<void> {
		if (!this.pending.size) {
			return;
		}
		await Promise.race([
			Promise.allSettled(Array.from(this.pending)),
			new Promise((resolve) => setTimeout(resolve, timeout)),
		]);
	}

	/**
	 * 客户端自己解出来的正文。
	 *
	 * 阅读器用 `decodeURIComponent(escape(atob(...)))` 还原，出来的文字和我们自己解 base64 的不一样：
	 * 同一章、同一份密文，它得到「行动力也太强了」，我们得到「行□力也太强了」。
	 * 差别在于它拼装/修补密文的逻辑在它自己的 JS 里，我们复刻不出来 —— 那就直接拿它的结果。
	 */
	private async clientPlain(): Promise<string> {
		const arr = (await this.page
			.evaluate(() => (window as unknown as { __wrPlain?: string[] }).__wrPlain ?? [])
			.catch(() => [])) as string[];
		let best = '';
		for (const item of arr) {
			if (typeof item === 'string' && item.length > best.length) {
				best = item;
			}
		}
		if (!best) {
			return '';
		}
		const cleaned = best
			.replace(/\r\n?/g, '\n')
			.split('\n')
			.map((line) => line.replace(/^[\s\u3000]+/, '').replace(/[\s\u3000]+$/, ''))
			.filter((line) => line.length > 0)
			.join('\n');
		// 太短说明钩子抓到的是别的东西（作者简介之类），宁可退回自己解
		if (cleaned.length < 200 || !/[\u4e00-\u9fff]/.test(cleaned)) {
			return '';
		}
		return cleaned;
	}

	/** 把已抓到的密文解成正文 */
	private assemble(): { text: string; detail: string } {
		if (!this.cipher.size) {
			return { text: '', detail: '没有抓到密文' };
		}
		// collectCipher 每 150ms 就会问一次「够长了吗」，没有新分片就别重复解
		if (this.assembled && this.assembled.size === this.cipher.size) {
			return { text: this.assembled.text, detail: this.assembled.detail };
		}
		const raws = new Map<string, string>();
		for (const [key, part] of this.cipher) {
			raws.set(key, part.raw);
		}
		const { text, parts, skipped, matched, fuzzy, pickedTitle, garbled, garbledParts, strategies, gaps } =
			decodeChapter(raws, this.expectedTitle);
		// 留档：解码策略、乱码段、原始密文，出问题时能离线复现
		this.lastStrategies = strategies;
		this.lastGarbled = { ratio: garbled, parts: garbledParts };
		this.lastRaws = Array.from(raws.values());
		this.lastRawKeys = Array.from(raws.keys());
		this.lastDecoded = { text, parts: parts.map((p) => ({ key: p.key, chars: p.chars, html: p.html })) };
		if (fuzzy && this.expectedTitle) {
			this.log(`[warn] 密文里没有「${this.expectedTitle}」，实际切到的是「${pickedTitle ?? '未知'}」`);
		}
		const detail = [
			`抓到 ${this.cipher.size} 段密文`,
			`用上 ${parts.map((p) => `${shortKey(p.key)}=${p.chars}字符`).join(', ') || '无'}`,
			skipped.length ? `跳过 ${skipped.map((s) => shortKey(s)).join(', ')}` : '',
			garbledParts.length ? `乱码丢弃 ${garbledParts.join(', ')}` : '',
			matched ? (fuzzy ? `按最相似标题切章（${pickedTitle ?? '?'}）` : '已按标题切章') : '密文即本章（未切章）',
			gaps ? `缺字 ${gaps} 处（服务端下发时已损坏，用 □ 标出）` : '',
		]
			.filter(Boolean)
			.join('；');
		this.assembled = { size: this.cipher.size, text, detail };
		return { text, detail };
	}

	/**
	 * 字数明显少于服务端标注、或者结尾不像「收尾」时，说明还有分片没下来。
	 *
	 * 阅读页是懒加载的：一屏一屏往下要，不滚动就只拿到前面几屏。
	 * 所以这里主动往下滚，把后面的分片逼出来，直到看起来完整或者滚不动了。
	 * 字数阈值放宽到 70%——清洗会去掉标题、缩进、页眉，正常也会掉几个百分点。
	 */
	private async fillRemaining(expected: number, log?: (m: string) => void): Promise<void> {
		const target = expected * 0.88;
		let text = this.assemble().text;
		const done = (): boolean => {
			const t = this.assemble().text;
			const enough = expected <= 300 || t.length >= target;
			return enough && !tailUnfinished(t);
		};
		const short = expected > 300 && text.length < target;
		if (!short && !tailUnfinished(text)) {
			return;
		}
		log?.(
			short
				? `[net] 只解出 ${text.length} 字，服务端标注 ${expected} 字，往下滚补抓剩余分片`
				: `[net] 结尾「${text.slice(-12)}」不像收尾，往下滚确认有没有漏掉分片`
		);
		for (let round = 0; round < 8; round += 1) {
			const before = this.cipher.size;
			await this.page
				.evaluate(() => {
					const host =
						document.querySelector('#preRenderContent') ||
						document.querySelector('#renderTargetContent') ||
						document.querySelector('.readerChapterContent');
					let node: HTMLElement | null = host as HTMLElement | null;
					while (node) {
						if (node.scrollHeight > node.clientHeight + 40) {
							node.scrollTop += node.clientHeight * 0.9;
							return;
						}
						node = node.parentElement;
					}
					window.scrollBy(0, window.innerHeight * 0.9);
				})
				.catch(() => undefined);
			const grew = await this.waitCipherGrow(before, 1600);
			text = this.assemble().text;
			log?.(`[net] 第 ${round + 1} 次滚动后：${this.cipher.size} 段 / ${text.length} 字`);
			if (done()) {
				return;
			}
			if (!grew) {
				log?.(
					`[warn] 已经滚到底：${this.cipher.size} 段 / ${text.length} 字（服务端标注 ${expected}），结尾「${text.slice(
						-12
					)}」`
				);
				return;
			}
		}
	}

	/** 等新分片到齐（或超时），返回是否真的等到了新的 */
	private async waitCipherGrow(before: number, timeout: number): Promise<boolean> {
		const deadline = Date.now() + timeout;
		while (Date.now() < deadline) {
			await this.settle(300);
			if (this.cipher.size > before) {
				return true;
			}
			await sleep(120);
		}
		return this.cipher.size > before;
	}
	/** 上一次成功解码的原始分片，导出命令用 */
	getLastDecoded(): { text: string; parts: Array<{ key: string; chars: number; html: string }> } | undefined {
		return this.lastDecoded;
	}

	/** 本次抓到的分片元信息，导出报告用 */
	listCaptured(): Array<{ key: string; uid?: number; bytes: number; contentType: string }> {
		return Array.from(this.cipher.entries()).map(([key, part]) => ({
			key,
			uid: part.chapterUid,
			bytes: part.bytes,
			contentType: part.contentType,
		}));
	}

	/** 导航到指定章节并返回正文纯文本 */
	async goto(
		bookId: string,
		chapterUid: number | undefined,
		log?: (m: string) => void,
		expectedTitle?: string,
		expectedChars?: number
	): Promise<string> {
		const target = readerUrl(bookId, chapterUid);
		log?.(`[browser] 打开 ${target}`);
		touchIdle();

		this.cipher.clear();
		this.cipherFrom = [];
		this.pending.clear();
		this.targetUid = chapterUid;
		this.expectedTitle = expectedTitle;
		this.expectedChars = expectedChars;
		this.lastDecoded = undefined;
		this.lastTextValue = '';
		this.lastStrategies = [];
		this.lastGarbled = { ratio: 0, parts: [] };
		this.lastRaws = [];
		this.lastRawKeys = [];
		this.assembled = undefined;
		log?.(`[browser] 目标章节 uid=${chapterUid ?? '未知'}`);

		await this.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });

		const landed = this.page.url();
		log?.(`[browser] 落地 URL: ${landed}`);
		if (!landed.includes('/web/reader/')) {
			throw new Error(`没有进入阅读页（${landed}）。Cookie 可能已失效，或这本书没有阅读权限。`);
		}

		// 页面自己认为是哪一章：和书架里的章节标题不一致，说明深链跳错了章
		const domTitle = await this.page
			.evaluate(() => {
				const sels = [
					'.readerChapterContent h1',
					'.readerChapterContent h2',
					'#chapterTitle',
					'.chapterTitle',
					'.readerTopBar .title',
					'.readerCatalog .current',
				];
				for (const sel of sels) {
					const el = document.querySelector(sel);
					const text = (el?.textContent || '').trim();
					if (text && text.length < 60) {
						return text;
					}
				}
				return (document.title || '').trim();
			})
			.catch(() => '');
		log?.(`[browser] 页面标题: ${domTitle || '取不到'}`);

		// 深链如果被重定向到别的章，这里就能当场发现，不用靠肉眼比对正文
		let mismatched = false;
		if (expectedTitle && domTitle) {
			const a = looseTitle(domTitle);
			const b = looseTitle(expectedTitle);
			if (a && b && !a.includes(b) && !b.includes(a)) {
				mismatched = true;
				log?.(`[warn] 章节错位：要打开「${expectedTitle}」，页面却是「${domTitle}」`);
			}
		}

		// 深链没生效（阅读器恢复了上次进度）时，在目录里按标题点回去
		if (mismatched && expectedTitle) {
			const clicked = await this.clickCatalog(expectedTitle).catch(() => false);
			log?.(
				clicked
					? `[browser] 已在目录里点开「${expectedTitle}」`
					: `[browser] 目录里没找到「${expectedTitle}」，只能按当前页解码`
			);
			if (clicked) {
				this.cipher.clear();
				this.cipherFrom = [];
				this.pending.clear();
				this.assembled = undefined;
				await sleep(600);
			}
		}

		// 只等密文。DOM 一定比密文先有字（骨架/目录也会超 80 字），
		// 用「密文或 DOM」做条件会被 DOM 抢先放行，正文又变成目录。
		const started = Date.now();
		await this.collectCipher(CIPHER_TIMEOUT_MS);

		// 先问客户端要它自己解出来的正文：那是它渲染用的那份，比我们自己解 base64 准。
		// 它一次就解完整章，不用滚动补抓，所以能省掉后面那几轮等待。
		let plain = await this.clientPlain();
		const enough = (text: string): boolean =>
			!this.expectedChars || this.expectedChars <= 300 || text.length >= this.expectedChars * 0.85;
		if (plain && enough(plain)) {
			this.log(`[net] 取到客户端解码正文 ${plain.length} 字（等待 ${Date.now() - started}ms）`);
			this.log(`[net] 正文开头: ${plain.replace(/\s+/g, ' ').slice(0, 80)}`);
			this.log(`[net] 正文结尾: ${plain.replace(/\s+/g, ' ').slice(-80)}`);
			this.lastTextValue = plain;
			return plain;
		}

		// 分片是懒加载的，一屏一屏往下要；字数对不上就主动滚动补抓
		const first = this.assemble();
		if (first.text.length >= 80 && this.expectedChars && this.expectedChars > 300) {
			await this.fillRemaining(this.expectedChars, log);
		}
		if (!plain) {
			plain = await this.clientPlain();
		}
		if (plain) {
			this.log(`[net] 取到客户端解码正文 ${plain.length} 字（补抓后，等待 ${Date.now() - started}ms）`);
			this.lastTextValue = plain;
			return plain;
		}
		const net = this.assemble();
		this.log(`[net] ${net.detail}（等待 ${Date.now() - started}ms）`);
		if (this.cipherFrom.length) {
			this.log(`[net] 密文来源: ${this.cipherFrom.join(' | ')}`);
		}
		if (net.text.length >= 80) {
			const info = this.lastDecodeInfo;
			this.log(`[net] 解码策略: ${info.strategies.join(' | ') || '无'}`);
			if (info.garbled > 0.001) {
				this.log(`[net] 乱码率 ${(info.garbled * 100).toFixed(2)}%（超过 2% 会被丢弃）`);
			}
			if (info.garbledParts.length) {
				this.log(`[warn] 有分片解码成乱码，已丢弃: ${info.garbledParts.join(' | ')}`);
			}
			this.log(`[net] 解码成功 ${net.text.length} 字，开头: ${net.text.replace(/\s+/g, ' ').slice(0, 80)}`);
			this.log(`[net] 解码结尾: ${net.text.replace(/\s+/g, ' ').slice(-80)}`);
			this.lastTextValue = net.text;
			return net.text;
		}
		this.log(`[net] 密文解码不足 80 字，退回 DOM 提取`);

		try {
			await this.waitForText(6000);
		} catch {
			const hint = await this.page
				.evaluate(() => (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 160))
				.catch(() => '');
			throw new Error(
				`正文没取到（密文和 DOM 都没成功）。Cookie 可能已失效，或这本书需要购买/会员。页面首段文字：${hint || '空'}`
			);
		}
		const fallback = await this.extractText();
		// DOM 兜底最容易抓到「全书完 / 点评此书 / 删除确认」这类结尾页文字。
		// 那种东西一旦落盘就会混进离线副本和导出的 Markdown，宁可报失败也不要。
		if (looksLikeUiJunk(fallback)) {
			this.log(
				`[warn] DOM 兜底抓到的是界面文字，不是正文：${fallback.replace(/\s+/g, ' ').slice(0, 80)}`
			);
			this.lastTextValue = '';
			return '';
		}
		this.lastTextValue = fallback;
		return fallback;
	}

	/** 在阅读页目录里按标题点开某一章（深链失效时的兜底） */
	private async clickCatalog(title: string): Promise<boolean> {
		return this.page
			.evaluate((rawTitle: string) => {
				const norm = (s: string): string =>
					s
						.replace(/\s+/g, '')
						.replace(/^第[0-9一二三四五六七八九十百]+[章节篇回]/, '')
						.replace(/^\d+[.、\s]*/, '')
						.replace(/[·・:：,，.。!！?？"'“”‘’《》()（）\-—]/g, '');
				const target = norm(rawTitle);
				if (!target) {
					return false;
				}

				// 目录可能是收起的，先尝试展开
				if (!document.querySelector('[class*=atalog] li, [class*=atalog] a')) {
					const toggle = document.querySelector(
						'[class*=atalogBtn],[class*=atalog_toggle],[class*=atalogSwitch],[title*="目录"]'
					) as HTMLElement | null;
					toggle?.click();
				}

				const nodes = Array.from(
					document.querySelectorAll('[class*=atalog] li, [class*=atalog] a, [class*=atalog] p, [class*=atalog] div')
				) as HTMLElement[];
				const hit = nodes.find((n) => norm(n.textContent || '') === target);
				if (!hit) {
					return false;
				}
				hit.scrollIntoView({ block: 'center' });
				hit.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
				hit.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
				hit.click();
				return true;
			}, title)
			.catch(() => false);
	}

	/**
	 * 等密文：先等第一段（最多 timeout），到了之后等「安静」1.2 秒收齐其余分片。
	 * 分片是多个独立请求（t_0、t_1 各一次），早到的可能只是开头几段。
	 */
	private async collectCipher(timeout: number): Promise<void> {
		const deadline = Date.now() + timeout;
		while (Date.now() < deadline && !this.cipher.size) {
			await sleep(150);
		}
		if (!this.cipher.size) {
			return;
		}

		let quietSince = Date.now();
		let lastSize = this.cipher.size;
		while (Date.now() < deadline) {
			await this.settle(400);
			if (this.cipher.size !== lastSize) {
				lastSize = this.cipher.size;
				quietSince = Date.now();
			}
			if (this.assemble().text.length >= 80 && Date.now() - quietSince >= 1200) {
				return;
			}
			await sleep(150);
		}
	}

	async waitForText(timeout = 20000): Promise<void> {
		await this.page.waitForFunction(
			(sels: string[]) => {
				for (const sel of sels) {
					const el = document.querySelector(sel);
					const text = el ? (el as HTMLElement).innerText || el.textContent || '' : '';
					if (text.trim().length > 80) {
						return true;
					}
				}
				return false;
			},
			CONTENT_SELECTORS,
			{ timeout }
		);
	}

	/**
	 * 兜底通道：按优先级逐个策略试，取第一个够长的，不再「谁最长选谁」——
	 * 那会把带目录的容器选进来，正文里全是章节标题。
	 */
	async inspect(): Promise<{ text: string; chosen: string; candidates: Candidate[] }> {
		touchIdle();
		const raw: Array<{ name: string; text: string }> = await this.page.evaluate(() => {
			const clean = (el: Element): string => {
				const clone = el.cloneNode(true) as HTMLElement;
				clone
					.querySelectorAll(
						'script,style,noscript,[class*=atalog],[class*=ontrols],[class*=oolbar],[class*=idebar]'
					)
					.forEach((n) => n.remove());
				return (clone as HTMLElement).innerText || clone.textContent || '';
			};

			const out: Array<{ name: string; text: string }> = [];

			// 1. 最理想：正文段落，天然带分段
			const host =
				document.querySelector('#preRenderContent') ||
				document.querySelector('#renderTargetContent');
			if (host) {
				const paras = Array.from(host.querySelectorAll('p'));
				if (paras.length) {
					out.push({
						name: `段落 p（${paras.length} 段，宿主 ${(host as HTMLElement).id || '无 id'}）`,
						text: paras
							.map((p) => (p as HTMLElement).innerText || p.textContent || '')
							.join('\n'),
					});
				}
			}

			// 2. 容器整体 innerText（先清掉目录/工具条节点）
			for (const sel of ['#preRenderContent', '#renderTargetContent', '.readerChapterContent']) {
				const el = document.querySelector(sel);
				if (el) {
					out.push({ name: `容器 ${sel}`, text: clean(el) });
				}
			}

			// 3. 兜底：正文每个字符都挂着 data-wr-co 坐标，只有正文有
			const spans = document.querySelectorAll('[data-wr-co]');
			if (spans.length) {
				out.push({
					name: `坐标字符 [data-wr-co]（${spans.length} 个）`,
					text: Array.from(spans)
						.map((s) => s.textContent || '')
						.join(''),
				});
			}

			return out;
		});

		const candidates: Candidate[] = raw.map((item) => ({
			name: item.name,
			length: item.text.trim().length,
			head: item.text.replace(/\s+/g, ' ').trim().slice(0, 120),
		}));

		const chosen = raw.find((item) => item.text.trim().length >= 80);
		if (!chosen) {
			const detail = candidates.map((c) => `${c.name}: ${c.length} 字`).join('; ');
			throw new Error(`所有提取策略都没拿到正文（${detail || '页面上没有候选容器'}）。`);
		}
		return { text: chosen.text, chosen: chosen.name, candidates };
	}

	async extractText(): Promise<string> {
		const { text, chosen, candidates } = await this.inspect();
		this.log(`[extract] 选中「${chosen}」共 ${text.trim().length} 字`);
		for (const c of candidates) {
			this.log(`[extract]   ${String(c.length).padStart(6)} 字 · ${c.name} · ${c.head.slice(0, 50)}`);
		}
		this.log(`[extract] 正文开头: ${text.replace(/\s+/g, ' ').slice(0, 100)}`);
		return text;
	}

	async snapshot(): Promise<{ url: string; stats: Record<string, unknown>; html: string; net: string }> {
		touchIdle();
		const stats = await this.page.evaluate(() => ({
			title: document.title,
			url: location.href,
			bodyTextLength: (document.body?.innerText || '').length,
			preRenderContent: document.querySelectorAll('#preRenderContent').length,
			renderTargetContent: document.querySelectorAll('#renderTargetContent').length,
			paragraphs: document.querySelectorAll('#preRenderContent p, #renderTargetContent p').length,
			wrCoSpans: document.querySelectorAll('[data-wr-co]').length,
			catalogNodes: document.querySelectorAll('[class*=atalog]').length,
			iframes: document.querySelectorAll('iframe').length,
		}));
		const html = await this.page.content();
		return { url: this.page.url(), stats, html, net: this.assemble().detail };
	}

	async close(): Promise<void> {
		await this.ctx.close().catch(() => undefined);
	}
}
