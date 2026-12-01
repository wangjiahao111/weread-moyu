import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { WereadApi } from '../api/weread';
import type { Chapter, ShelfBook } from '../api/types';
import type { SessionStore } from '../auth/session';
import { BookPage, closeBrowser } from '../content/browser';
import { countGaps } from '../content/decode';
import type { CaptureInfo } from '../content/browser';
import type { ChapterCache } from '../content/cache';
import { LOCAL_EXTS, loadLocalBook } from '../local/book';
import { isLoginExpired } from '../auth/actions';
import { ERR_LOGIN_EXPIRED, WereadError } from '../api/http';
import { normalizeText, paginate } from './paginate';

interface ReadingState {
	bookId: string;
	title: string;
	chapterIndex: number;
	pageIndex: number;
	/** 本地算出来的全书进度。云端那份靠官方客户端上报，插件这边不会动它 */
	percent?: number;
	totalChapters?: number;
	/** 最近一次落盘时间（毫秒），用来跟云端的 updateTime 比谁更新 */
	savedAt?: number;
	/** 本地文件没有云端进度，靠它区分 */
	local?: boolean;
}

/** 当前正在读的位置，侧边栏用它高亮目录 */
export interface ActiveChapter {
	bookId: string;
	chapterUid: number;
	chapterIndex: number;
	chapterTitle: string;
	pageIndex: number;
	pageCount: number;
	/** 全书进度（按字数加权算出来的本地进度，不依赖云端） */
	percent?: number;
	chapterCount?: number;
}

const STATE_KEY = 'weread.readingState';
/** 本地书的 bookId 前缀，后面直接跟磁盘路径，重启后能靠它找回同一个文件 */
const LOCAL_PREFIX = 'local:';

/**
 * 状态栏阅读器。
 * 当前章的分页数组常驻内存，翻页只移动下标，不产生网络请求；
 * 只有换章才可能触发一次浏览器取文（已缓存则跳过）。
 */
export class Reader {
	private readonly status: vscode.StatusBarItem;
	private book?: ShelfBook;
	private chapters: Chapter[] = [];
	private pages: string[] = [];
	private chapterIndex = 0;
	private pageIndex = 0;
	private bookPage?: BookPage;
	private busy = false;
	private timer?: NodeJS.Timeout;
	/** 本地文件阅读时，各章正文直接在内存里，不碰网络也不碰缓存 */
	private localTexts?: string[];
	private localMeta?: { path: string; encoding: string; chars: number };
	/** 最近一次从云端拿到的进度，只用于状态栏提示，不参与翻页 */
	private cloudProgress?: { percent: number; anchor: number; chapterTitle?: string };
	private readonly chapterEmitter = new vscode.EventEmitter<ActiveChapter | undefined>();
	/** 当前读到哪一章变了（含停止阅读时的 undefined），侧边栏订阅它刷新高亮 */
	readonly onDidChangeChapter = this.chapterEmitter.event;
	/**
	 * 登录态失效时的兜底：由 extension 注入「引导重新登录」的实现，
	 * 返回 true 表示已经登录成功，调用方会自动重试刚才失败的那一步。
	 */
	onAuthExpired?: (reason: string) => Promise<boolean>;

	constructor(
		private readonly api: WereadApi,
		private readonly session: SessionStore,
		private readonly cache: ChapterCache,
		private readonly context: vscode.ExtensionContext,
		private readonly log: (msg: string) => void
	) {
		this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
		this.status.command = 'weread.nextPage';
		this.startTimer();
	}

	get currentBookId(): string | undefined {
		return this.book?.bookId;
	}

	get currentTitle(): string | undefined {
		return this.book?.title;
	}

	get currentChapterUid(): number | undefined {
		return this.chapters[this.chapterIndex]?.chapterUid;
	}

	/** 当前读的是本地文件（不联网、不写云端进度） */
	get isLocal(): boolean {
		return Boolean(this.localTexts);
	}

	get localPath(): string | undefined {
		return this.localMeta?.path;
	}

	/** 本地书的分章正文，供「另存为其他格式」使用 */
	get localChapters(): Array<{ title: string; text: string }> | undefined {
		if (!this.localTexts) {
			return undefined;
		}
		return this.chapters.map((c, i) => ({ title: c.title, text: this.localTexts![i] ?? '' }));
	}

	/** 当前正在读的位置，给侧边栏高亮用 */
	get activeChapter(): ActiveChapter | undefined {
		const chapter = this.chapters[this.chapterIndex];
		if (!this.book || !chapter) {
			return undefined;
		}
		return {
			bookId: this.book.bookId,
			chapterUid: chapter.chapterUid,
			chapterIndex: this.chapterIndex,
			chapterTitle: chapter.title,
			pageIndex: this.pageIndex,
			pageCount: this.pages.length,
			percent: this.percentOf(),
			chapterCount: this.chapters.length,
		};
	}

	/** 上次退出时读到哪，侧边栏启动时用它把本地进度先摆出来 */
	persistedProgress():
		| { bookId: string; percent: number; chapterIndex: number; totalChapters?: number; savedAt: number }
		| undefined {
		const saved = this.context.globalState.get<ReadingState>(STATE_KEY);
		if (!saved?.bookId || !saved.percent) {
			return undefined;
		}
		return {
			bookId: saved.bookId,
			percent: saved.percent,
			chapterIndex: saved.chapterIndex,
			totalChapters: saved.totalChapters,
			savedAt: saved.savedAt ?? 0,
		};
	}

	/**
	 * 全书进度（百分比）。
	 *
	 * 微信读书的进度是「客户端上报后才更新」的，而我们为了避免污染手机上的阅读记录，
	 * 主动拦掉了 POST /web/book/read —— 所以云端那份永远停在 0%。
	 * 这里按章节字数加权自己算：前面章节字数之和 + 当前章字数 × 章内页进度。
	 */
	private percentOf(index = this.chapterIndex, page = this.pageIndex): number {
		const count = this.chapters.length;
		if (!count) {
			return 0;
		}
		const pageRatio = this.pages.length > 1 ? Math.min(1, page / this.pages.length) : 0;
		const total = this.chapters.reduce((n, c) => n + Math.max(0, c.wordCount ?? 0), 0);
		let ratio: number;
		if (total > 0) {
			let before = 0;
			for (let i = 0; i < index && i < count; i += 1) {
				before += Math.max(0, this.chapters[i].wordCount ?? 0);
			}
			const current = Math.max(0, this.chapters[index]?.wordCount ?? 0);
			ratio = (before + current * pageRatio) / total;
		} else {
			// 目录没给字数（少见）：退化成按章数算
			ratio = (index + pageRatio) / count;
		}
		return Math.max(0, Math.min(100, Math.round(ratio * 100)));
	}

	async continueLast(): Promise<void> {
		const saved = this.context.globalState.get<ReadingState>(STATE_KEY);
		if (!saved?.bookId) {
			void vscode.window.showInformationMessage('还没有阅读记录，先在书架里挑一本。');
			return;
		}
		if (saved.bookId.startsWith(LOCAL_PREFIX)) {
			await this.openLocalFile(
				saved.bookId.slice(LOCAL_PREFIX.length),
				saved.chapterIndex,
				saved.pageIndex
			);
			return;
		}
		await this.openBook(saved.bookId, saved.chapterIndex, saved.pageIndex);
	}

	/**
	 * 打开一个本地文本文件来读。
	 * 用的是和在线书同一套分页/状态栏渲染，区别只在正文直接来自磁盘，
	 * 所以不会走缓存、不会起浏览器、也不会把进度同步到云端。
	 */
	async openLocalFile(filePath?: string, chapterIndex?: number, pageIndex?: number): Promise<void> {
		if (this.busy) {
			return;
		}
		this.busy = true;
		try {
			let target = filePath;
			if (!target) {
				const picked = await vscode.window.showOpenDialog({
					title: '选择要阅读的本地文件',
					openLabel: '开始阅读',
					canSelectMany: false,
					filters: { 文本文件: LOCAL_EXTS, 所有文件: ['*'] },
				});
				if (!picked?.length) {
					return;
				}
				target = picked[0].fsPath;
			}

			const local = await loadLocalBook(target);
			// 本地阅读不需要浏览器：把可能开着的阅读页收掉，省内存
			await this.bookPage?.close();
			this.bookPage = undefined;

			this.localTexts = local.chapters.map((c) => c.text);
			this.localMeta = { path: local.path, encoding: local.encoding, chars: local.chars };
			this.book = {
				bookId: `${LOCAL_PREFIX}${local.path}`,
				title: local.title,
				author: '本地文件',
				cover: '',
				progress: 0,
				readingTime: 0,
			};
			this.chapters = local.chapters.map((c, i) => ({
				chapterUid: i + 1,
				chapterIdx: i,
				title: c.title,
				level: 1,
				wordCount: c.text.length,
			}));
			this.cloudProgress = undefined;
			this.log(
				`[reader] 本地文件 ${local.path}（${local.encoding}）${local.chars} 字 / ${local.chapters.length} 节`
			);

			const saved = this.context.globalState.get<ReadingState>(STATE_KEY);
			const sameBook = saved?.bookId === this.book.bookId;
			const start = chapterIndex ?? (sameBook ? saved!.chapterIndex : 0);
			const page = pageIndex ?? (sameBook ? saved!.pageIndex : 0);

			await this.loadChapter(clamp(start, 0, this.chapters.length - 1), page);
			void vscode.window.setStatusBarMessage(
				`已打开《${local.title}》：${local.chapters.length} 节 · ${local.chars} 字（${local.encoding}）`,
				6000
			);
		} catch (err) {
			void vscode.window.showErrorMessage(`打开本地文件失败: ${errorText(err)}`);
			this.log(`[reader] openLocalFile 失败: ${String(err)}`);
		} finally {
			this.busy = false;
		}
	}

	/**
	 * 打开一本书。
	 * - 不传 chapterIndex：用云端阅读进度定章，并按章节内字符偏移定到具体那几页
	 * - 传 chapterIndex：从该章第 1 页开始（pageIndex 可覆盖）
	 */
	async openBook(bookId: string, chapterIndex?: number, pageIndex?: number): Promise<void> {
		// 本地书走另一条完全离线的路径
		if (bookId.startsWith(LOCAL_PREFIX)) {
			await this.openLocalFile(bookId.slice(LOCAL_PREFIX.length), chapterIndex, pageIndex);
			return;
		}
		await this.openRemoteBook(bookId, chapterIndex, pageIndex, true);
	}

	/** allowRetry 只允许重登录后重试一次，避免凭据一直无效时无限循环 */
	private async openRemoteBook(
		bookId: string,
		chapterIndex: number | undefined,
		pageIndex: number | undefined,
		allowRetry: boolean
	): Promise<void> {
		if (this.busy) {
			return;
		}
		this.busy = true;
		let needRetry = false;
		try {
			this.localTexts = undefined;
			this.localMeta = undefined;
			const creds = await this.session.get();
			if (!creds) {
				// 从没登录过：直接把登录方式摆出来，别只丢一句「请先登录」
				needRetry = await this.askLogin('还没有登录微信读书。');
				if (!needRetry) {
					return;
				}
				// 登录好了就接着打开这本书（先放掉 busy，否则递归进来会被挡回去）
				this.busy = false;
				await this.openRemoteBook(bookId, chapterIndex, pageIndex, false);
				return;
			}

			let shelfBook: ShelfBook | undefined;
			try {
				shelfBook = await this.findShelfBook(bookId);
			} catch {
				/* 书架不可用时退回详情 */
			}

			const info = await this.api.getBookInfo(bookId);
			this.book = shelfBook ?? {
				bookId,
				title: info.title || '未命名',
				author: info.author,
				cover: info.cover,
				progress: 0,
				readingTime: 0,
			};

			this.chapters = await this.api.getChapters(bookId);
			if (!this.chapters.length) {
				void vscode.window.showWarningMessage('这本书没拿到目录，可能需要在微信读书里先打开一次。');
				return;
			}
			this.log(`[reader] 目录 ${this.chapters.length} 条:`);
			for (const c of this.chapters.slice(0, 8)) {
				this.log(`[reader]   idx=${c.chapterIdx} uid=${c.chapterUid} level=${c.level} 「${c.title}」`);
			}

			let target = chapterIndex;
			let anchor: number | undefined;
			if (target === undefined) {
				const located = await this.locateProgress(bookId, shelfBook);
				if (located) {
					target = located.index;
					anchor = located.anchor;
				}
			}
			if (target === undefined) {
				target = 0;
			}

			await this.loadChapter(clamp(target, 0, this.chapters.length - 1), pageIndex ?? 0, anchor);
		} catch (err) {
			this.log(`[reader] openBook 失败: ${String(err)}`);
			if (isLoginExpired(err)) {
				// 登录过期不是「打开失败」，是「需要你重新登录一下」，处理完直接重来
				needRetry = await this.askLogin('登录态已失效，重新登录后会自动继续打开这本书。');
			} else {
				void vscode.window.showErrorMessage(`打开失败: ${errorText(err)}`);
			}
		} finally {
			this.busy = false;
		}
		if (needRetry && allowRetry) {
			await this.openRemoteBook(bookId, chapterIndex, pageIndex, false);
		}
	}

	/** 引导登录，返回是否登录成功 */
	private async askLogin(reason: string): Promise<boolean> {
		if (!this.onAuthExpired) {
			void vscode.window.showWarningMessage(`${reason}请执行「微信读书: 登录」。`);
			return false;
		}
		return this.onAuthExpired(reason);
	}

	/**
	 * 把云端进度换算成「第几章 + 章节内偏移」。
	 * getProgress 只给 chapterUid 和 chapterOffset，后者是章节正文里的字符偏移，
	 * 正好可以用来定位到具体页；书架接口里也带同一份进度，可作为兜底。
	 */
	private async locateProgress(
		bookId: string,
		shelfBook?: ShelfBook
	): Promise<{ index: number; anchor: number } | undefined> {
		const progress = await this.api.getProgress(bookId).catch((err) => {
			this.log(`[reader] 取阅读进度失败: ${errorText(err)}`);
			return undefined;
		});
		const uid = progress?.chapterUid || shelfBook?.lastChapterUid;
		if (!uid) {
			this.log('[reader] 云端没有这本书的阅读记录，从第 1 章开始');
			return undefined;
		}
		const index = this.chapters.findIndex((c) => c.chapterUid === uid);
		if (index < 0) {
			this.log(`[warn] 云端进度 chapterUid=${uid} 不在目录中，从第 1 章开始`);
			return undefined;
		}
		const anchor = progress?.chapterOffset ?? shelfBook?.lastOffset ?? 0;
		const percent = progress?.progress ?? shelfBook?.progress ?? 0;
		this.cloudProgress = { percent, anchor, chapterTitle: progress?.chapterTitle };
		this.log(
			`[reader] 云端进度 ${percent}% · 第 ${index + 1}/${this.chapters.length} 章 uid=${uid}「${
				this.chapters[index].title
			}」· 章内偏移 ${anchor} 字${progress?.chapterTitle ? ` · 服务端章名「${progress.chapterTitle}」` : ''}`
		);
		return { index, anchor };
	}

	/** 最近在读的书（按进度更新时间排序），给「从进度继续」用 */
	async listRecent(limit = 15): Promise<ShelfBook[]> {
		const books = await this.api.getShelf();
		return books
			.filter((b) => b.lastChapterUid || b.progress > 0)
			.sort((a, b) => (b.updateTime ?? 0) - (a.updateTime ?? 0))
			.slice(0, limit);
	}

	private async findShelfBook(bookId: string): Promise<ShelfBook | undefined> {
		const shelf = await this.api.getShelf();
		return shelf.find((b) => b.bookId === bookId);
	}

	private async loadChapter(index: number, pageIndex = 0, anchor?: number): Promise<void> {
		const chapter = this.chapters[index];
		if (!chapter) {
			return;
		}
		this.chapterIndex = index;
		this.status.text = '$(sync~spin) 正在取正文…';
		this.status.show();

		this.log(
			`[reader] 打开第 ${index + 1}/${this.chapters.length} 章 uid=${chapter.chapterUid} 「${chapter.title}」`
		);

		const localText = this.localTexts?.[index];
		let raw: string | undefined;

		if (localText !== undefined) {
			// 本地文件：正文就在内存里，没有任何网络/缓存/解码环节需要担心
			raw = localText;
			this.log(`[reader] 本地第 ${index + 1}/${this.chapters.length} 节「${chapter.title}」${raw.length} 字`);
		} else {
			const cached = this.cache.read(this.book!.bookId, chapter.chapterUid);
			raw = cached?.text;
			// 残缺缓存不能直接信，重抓一次，抓到更长的才用。
			// 不只看 partial 标记：字数对不上就说明这章没抓全（哪怕是旧版本写进来的）
			const stale = cached?.partial === true || tooShort(cached);
			this.log(
				`[reader] 缓存${cached ? (stale ? '命中但残缺' : '命中') : '未命中'}（${this.book!.bookId}/${chapter.chapterUid}）`
			);
			if (stale) {
				this.log(
					`[warn] 这章缓存只有 ${cached?.chars ?? '?'} 字，服务端标注 ${cached?.expected} 字，重抓一次`
				);
			}

			if (!raw || stale) {
				const fetched = await this.fetchChapter(index);
				const longer = fetched.text.length >= (raw?.length ?? 0);
				if (raw && !longer) {
					this.log(`[warn] 重抓到的正文更短（${fetched.text.length} < ${raw.length}），保留旧缓存`);
				} else if (fetched.text) {
					raw = fetched.text;
					const saved = this.cache.write({
						bookId: this.book!.bookId,
						chapterUid: chapter.chapterUid,
						text: raw,
						fetchedAt: Date.now(),
						expected: chapter.wordCount ?? 0,
						raw: fetched.capture?.raws,
						rawKeys: fetched.capture?.keys,
						incomplete: fetched.capture?.incomplete,
					});
					if (saved.garbled) {
						this.log(
							`[warn] 这一章解码结果是乱码（${((saved.garbledRatio ?? 0) * 100).toFixed(1)}%），未写入缓存`
						);
						void vscode.window.showWarningMessage(
							`「${chapter.title}」解码成了乱码，已放弃缓存。请运行「诊断正文（导出当前页 HTML）」把日志发我。`
						);
					}
				}
			}
		}

		// 字数明显对不上就是没抓全，别让人以为读到了完整一章
		const expected = chapter.wordCount ?? 0;
		if (!raw) {
			throw new Error(`「${chapter.title}」没有取到正文，可能是图片章或权限问题。`);
		}
		if (!this.localTexts && expected > 300 && raw.length < expected * 0.9) {
			this.log(
				`[warn] 「${chapter.title}」只有 ${raw.length}/${expected} 字，这一章不完整`
			);
			void vscode.window.setStatusBarMessage(
				`「${chapter.title}」正文只有 ${raw.length} 字（标注 ${expected}），疑似没抓全`,
				8000
			);
		}

		// 缺字（□）是服务端下发时就坏掉的字节，重抓也是同一份，只能如实报出来。
		// 本地文件里的 □ 是作者自己打的，别去吓人。
		const gaps = this.localTexts ? 0 : countGaps(raw);
		if (gaps > 0) {
			this.log(`[warn] 「${chapter.title}」有 ${gaps} 处缺字（服务端下发的字节已损坏，用 □ 标出）`);
			void vscode.window.setStatusBarMessage(
				`「${chapter.title}」有 ${gaps} 处缺字（□）——服务端下发的数据本身就不完整，无法恢复`,
				6000
			);
		}

		this.pages = paginate(normalizeText(raw), pageSize());
		this.log(
			`[reader] 原文 ${raw.length} 字 → 规整分页 ${this.pages.length} 页（每页 ${pageSize()} 字）`
		);

		// 抓错容器的典型症状：正文里混进了大量章节标题（其实是目录）
		const titles = this.chapters.map((c) => c.title).filter((t) => t && t.length >= 2);
		const leaked = titles.filter((t) => raw.includes(t));
		if (!this.localTexts && leaked.length >= Math.max(4, Math.floor(titles.length * 0.3))) {
			this.log(
				`[warn] 提取文本里出现 ${leaked.length}/${titles.length} 个章节标题，很可能抓到了目录容器`
			);
			this.log(`[warn] 疑似泄漏的标题: ${leaked.slice(0, 6).join(' | ')}`);
			void vscode.window.showWarningMessage(
				`「${chapter.title}」提取到的内容像目录而不是正文，请运行「诊断正文（导出当前页 HTML）」把日志发我。`
			);
		}

		if (this.pages[0]) {
			this.log(`[reader] 第 1 页: ${this.pages[0].slice(0, 80)}`);
		}
		if (!this.pages.length) {
			throw new Error(`「${chapter.title}」没有解析出正文，可能是图片页或空章。`);
		}
		let startPage = pageIndex;
		if (anchor && anchor > 0) {
			// chapterOffset 是本章正文里的字符偏移，按每页字数折算成页码。
			// 它和我们的规整分页不完全一致（服务端计的是原始字符），所以只作为「大致落点」，
			// 误差通常在一两页内，翻一下就能对上。
			startPage = Math.floor(anchor / pageSize());
			this.log(
				`[reader] 按章内偏移 ${anchor} 字定位到第 ${startPage + 1} 页（每页 ${pageSize()} 字，本章共 ${this.pages.length} 页）`
			);
			if (startPage >= this.pages.length) {
				this.log('[warn] 偏移超出本章页数，停在最后一页');
			}
		}
		this.pageIndex = clamp(startPage, 0, this.pages.length - 1);
		this.render();
		void this.persist();
	}

	private async fetchChapter(index: number): Promise<{ text: string; capture?: CaptureInfo }> {
		const creds = await this.session.get();
		if (!creds) {
			// 用登录过期的标准错误码，上层才知道该弹登录而不是报「取正文失败」
			throw new WereadError('登录态已失效，请重新登录微信读书。', ERR_LOGIN_EXPIRED);
		}
		const chapter = this.chapters[index];
		const channel = channelSetting();

		if (!this.bookPage) {
			this.bookPage = await BookPage.open(
				creds,
				this.book!.bookId,
				chapter.chapterUid,
				{ channel, log: this.log },
				chapter.title,
				chapter.wordCount
			);
			// open() 内部已经导航并解过密文了，这里必须用它的结果，
			// 不能再调 extractText() 从 DOM 重取——那会走成 DOM 兜底，正文里全是界面元素。
			const first = this.bookPage.lastText;
			const capture = this.bookPage.captureInfo;
			if (first) {
				return { text: first, capture };
			}
			return { text: await this.bookPage.extractText(), capture: { ...capture, incomplete: true } };
		}
		const text = await this.bookPage.goto(
			this.book!.bookId,
			chapter.chapterUid,
			this.log,
			chapter.title,
			chapter.wordCount
		);
		return { text, capture: this.bookPage.captureInfo };
	}

	private render(): void {
		const chapter = this.chapters[this.chapterIndex];
		const page = this.pages[this.pageIndex] ?? '';
		const withProgress = vscode.workspace
			.getConfiguration('weread')
			.get<boolean>('showProgressInStatusBar', true);

		const unit = this.localTexts ? '节' : '章';
		this.status.text = `$(book) ${page}${withProgress ? `  ${this.pageIndex + 1}/${this.pages.length}` : ''}`;
		this.status.tooltip = new vscode.MarkdownString(
			[
				`**${this.book?.title ?? ''}** ${this.book?.author ?? ''}`,
				'',
				`第 ${this.chapterIndex + 1}/${this.chapters.length} ${unit} · ${chapter?.title ?? ''}`,
				`第 ${this.pageIndex + 1}/${this.pages.length} 页 · 全书 ${this.percentOf()}%`,
				this.localMeta
					? `本地文件 · ${this.localMeta.chars} 字 · ${this.localMeta.encoding}`
					: this.cloudProgress
					? `云端进度 ${this.cloudProgress.percent}% · 章内 ${this.cloudProgress.anchor} 字`
					: '',
				'',
				'_点击状态栏翻页；Alt+] / Alt+[ 亦可，快捷键可在「微信读书: 快捷键设置」里改_',
				'',
				`> ${page}`,
			].join('\n')
		);
		this.status.show();
		this.chapterEmitter.fire(this.activeChapter);
	}

	async nextPage(): Promise<void> {
		if (!this.pages.length) {
			return;
		}
		if (this.pageIndex < this.pages.length - 1) {
			this.pageIndex += 1;
			this.render();
			void this.persist();
			return;
		}
		await this.step(1);
	}

	async prevPage(): Promise<void> {
		if (!this.pages.length) {
			return;
		}
		if (this.pageIndex > 0) {
			this.pageIndex -= 1;
			this.render();
			void this.persist();
			return;
		}
		await this.step(-1, true);
	}

	async nextChapter(): Promise<void> {
		await this.step(1);
	}

	async prevChapter(): Promise<void> {
		await this.step(-1);
	}

	private async step(delta: number, toLastPage = false, allowRetry = true): Promise<void> {
		const next = this.chapterIndex + delta;
		if (next < 0) {
			void vscode.window.setStatusBarMessage(this.localTexts ? '已经是第一节了' : '已经是第一章了', 2000);
			return;
		}
		if (next >= this.chapters.length) {
			void vscode.window.showInformationMessage(`《${this.book?.title ?? ''}》读完了 🎉`);
			await this.stop();
			return;
		}
		if (this.busy) {
			return;
		}
		this.busy = true;
		let needRetry = false;
		try {
			await this.loadChapter(next, toLastPage ? Number.MAX_SAFE_INTEGER : 0);
		} catch (err) {
			if (isLoginExpired(err)) {
				needRetry = await this.askLogin('登录态已失效，重新登录后会自动继续翻章。');
			} else {
				void vscode.window.showErrorMessage(`取正文失败: ${errorText(err)}`);
			}
		} finally {
			this.busy = false;
		}
		if (needRetry && allowRetry && !this.localTexts) {
			await this.step(delta, toLastPage, false);
		}
	}

	/** 诊断：把当前阅读页的 HTML、DOM 统计和提取候选一起落盘，方便排查 */
	async dumpCurrentPage(): Promise<void> {
		if (!this.book || !this.bookPage) {
			void vscode.window.showWarningMessage('先打开一本书开始读，再导出页面。');
			return;
		}
		try {
			const snap = await this.bookPage.snapshot();
			const dir = path.join(this.context.globalStorageUri.fsPath, 'debug');
			fs.mkdirSync(dir, { recursive: true });
			const file = path.join(dir, `reader-${Date.now()}.html`);
			fs.writeFileSync(file, snap.html, 'utf-8');

			this.log(`[dump] URL: ${snap.url}`);
			this.log(`[dump] 密文通道: ${snap.net}`);
			this.log(`[dump] HTML 落盘: ${file}（${Math.round(snap.html.length / 1024)} KB）`);
			for (const [k, v] of Object.entries(snap.stats)) {
				this.log(`[dump]   ${k} = ${String(v)}`);
			}
			try {
				const { candidates } = await this.bookPage.inspect();
				for (const c of candidates) {
					this.log(`[dump] 候选 ${String(c.length).padStart(6)} 字 · ${c.name} · ${c.head.slice(0, 40)}`);
				}
			} catch (err) {
				this.log(`[dump] 提取候选失败: ${errorText(err)}`);
			}
			const doc = await vscode.workspace.openTextDocument(file);
			await vscode.window.showTextDocument(doc, { preview: false });
		} catch (err) {
			void vscode.window.showErrorMessage(`导出页面失败: ${errorText(err)}`);
		}
	}

	/** 诊断：把当前章的解码结果（分片报告 + 正文）落盘打开，用于排查「解码成功但正文不对」 */
	async dumpDecodedChapter(): Promise<void> {
		if (!this.book || !this.bookPage) {
			void vscode.window.showWarningMessage('先打开一本书开始读，再导出。');
			return;
		}
		const decoded = this.bookPage.getLastDecoded();
		if (!decoded) {
			void vscode.window.showWarningMessage('这一章没有走密文通道（用的是 DOM 兜底），没有可导出的解码结果。');
			return;
		}
		const chapter = this.chapters[this.chapterIndex];
		const captured = this.bookPage.listCaptured();
		const info = this.bookPage.lastDecodeInfo;
		const report = [
			`书名: ${this.book.title}`,
			`期望章节: 第 ${this.chapterIndex + 1}/${this.chapters.length} 章 · uid=${chapter?.chapterUid ?? '?'} · ${chapter?.title ?? '?'}`,
			`解密后字数: ${decoded.text.length}`,
			`分片数: ${captured.length}`,
			...captured.map((c) => `  · ${c.key} · uid=${c.uid ?? '未知'} · ${c.bytes} 字节 · ${c.contentType}`),
			`用上的分片: ${decoded.parts.map((p) => `${p.key}=${p.chars}字符`).join(', ')}`,
			`解码策略: ${info.strategies.join(' | ') || '无'}`,
			`乱码率: ${(info.garbled * 100).toFixed(2)}%`,
			info.garbledParts.length ? `因乱码丢弃: ${info.garbledParts.join(' | ')}` : '',
			'',
			'=== 正文开始 ===',
			'',
		]
			.filter((line) => line !== '')
			.join('\n');

		const dir = path.join(this.context.globalStorageUri.fsPath, 'debug');
		fs.mkdirSync(dir, { recursive: true });
		const stamp = Date.now();
		const file = path.join(dir, `decoded-${stamp}.txt`);
		fs.writeFileSync(file, `${report}\n${decoded.text}\n`, 'utf-8');

		// 原始解码 HTML 一起留着：正文里如果还有界面残留，照着这份改过滤规则
		const htmlFile = path.join(dir, `decoded-${stamp}.html`);
		const htmlBody = decoded.parts
			.map((p) => `<!-- ===== ${p.key} ===== -->\n${p.html}`)
			.join('\n\n');
		fs.writeFileSync(htmlFile, htmlBody, 'utf-8');

		// 原始密文也留一份：解码出错时能离线回放，不用重新抓一遍
		const raws = this.bookPage.capturedRaws;
		let cipherFile = '';
		if (raws.length) {
			cipherFile = path.join(dir, `decoded-${stamp}.cipher.txt`);
			fs.writeFileSync(cipherFile, raws.join('\n\n'), 'utf-8');
		}

		this.log(`[dump] 解码结果落盘: ${file}`);
		this.log(`[dump] 原始 HTML 落盘: ${htmlFile}`);
		if (cipherFile) {
			this.log(`[dump] 原始密文落盘: ${cipherFile}（${raws.length} 段）`);
		}
		this.log(`[dump] 解码策略: ${info.strategies.join(' | ') || '无'}｜乱码率 ${(info.garbled * 100).toFixed(2)}%`);
		this.log(`[dump] 期望 ${chapter?.title ?? '?'}（uid=${chapter?.chapterUid ?? '?'}），解出 ${decoded.text.length} 字`);
		for (const c of captured) {
			this.log(`[dump]   分片 ${c.key} uid=${c.uid ?? '未知'} ${c.bytes} 字节`);
		}
		const doc = await vscode.workspace.openTextDocument(file);
		await vscode.window.showTextDocument(doc, { preview: false });
	}

	async stop(): Promise<void> {
		this.status.hide();
		this.pages = [];
		this.chapters = [];
		this.book = undefined;
		this.cloudProgress = undefined;
		this.localTexts = undefined;
		this.localMeta = undefined;
		await this.bookPage?.close();
		this.bookPage = undefined;
		await closeBrowser();
		this.chapterEmitter.fire(undefined);
	}

	dispose(): void {
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
		this.chapterEmitter.dispose();
		this.status.dispose();
	}

	private async persist(): Promise<void> {
		if (!this.book) {
			return;
		}
		const state: ReadingState = {
			bookId: this.book.bookId,
			title: this.book.title,
			chapterIndex: this.chapterIndex,
			pageIndex: this.pageIndex,
			percent: this.percentOf(),
			totalChapters: this.chapters.length,
			savedAt: Date.now(),
			local: Boolean(this.localTexts),
		};
		await this.context.globalState.update(STATE_KEY, state);
	}

	private startTimer(): void {
		if (this.timer) {
			clearInterval(this.timer);
		}
		this.timer = setInterval(() => {
			const seconds = vscode.workspace
				.getConfiguration('weread')
				.get<number>('autoAdvanceSeconds', 0);
			if (seconds > 0 && this.pages.length && !this.busy) {
				void this.nextPage();
			}
		}, 1000);
		this.timer.unref?.();
	}
}

function tooShort(c: { text: string; chars?: number; expected?: number } | undefined): boolean {
	if (!c) {
		return false;
	}
	const expected = c.expected ?? 0;
	return expected > 300 && (c.chars ?? c.text.length) < expected * 0.9;
}

function pageSize(): number {
	return vscode.workspace.getConfiguration('weread').get<number>('pageSize', 58);
}

function channelSetting(): string {
	return vscode.workspace.getConfiguration('weread').get<string>('browserChannel', 'auto');
}

function clamp(n: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, n));
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
