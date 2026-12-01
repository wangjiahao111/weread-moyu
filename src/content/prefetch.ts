import * as vscode from 'vscode';
import type { Chapter } from '../api/types';
import type { WereadApi } from '../api/weread';
import type { SessionStore } from '../auth/session';
import { BookPage, holdBrowser, releaseBrowser } from './browser';
import type { CaptureInfo } from './browser';
import type { ChapterCache } from './cache';

export interface PrefetchOptions {
	api: WereadApi;
	session: SessionStore;
	cache: ChapterCache;
	bookId: string;
	bookTitle: string;
	token: vscode.CancellationToken;
	log: (msg: string) => void;
	/** done/total 用于进度条，message 用于那行说明 */
	onProgress: (done: number, total: number, message: string) => void;
}

export interface PrefetchResult {
	/** 目录总章数 */
	total: number;
	/** 本次新缓存 */
	cached: number;
	/** 之前就有、这次跳过 */
	skipped: number;
	failed: Array<{ title: string; reason: string }>;
	/** 疑似只有试读片段（字数明显少于服务端标注） */
	partial: string[];
	aborted: boolean;
	ms: number;
}

let running = false;

export function isPrefetching(): boolean {
	return running;
}

/**
 * 整本缓存。
 *
 * 做法就是逐章 `goto`（每章一次页面导航），因此**必须限速**：太快会被风控盯上，
 * 而且本地也会同时压着浏览器渲染。默认 1.2 秒一章，可通过设置调整。
 *
 * 已缓存的章节直接跳过，所以中断之后重新执行会接着往下走，不会重复抓。
 * 连续 3 章失败就中止——这种失败通常是 cookie 失效或这本书没权限，继续刷没意义。
 */
export async function prefetchBook(opts: PrefetchOptions): Promise<PrefetchResult> {
	if (running) {
		throw new Error('已经有一个整本缓存任务在跑，等它结束或先取消。');
	}
	running = true;
	// 期间不允许 closeBrowser 把浏览器关掉（用户此时点「停止阅读」也不该打断缓存）
	holdBrowser();
	const started = Date.now();
	const result: PrefetchResult = {
		total: 0,
		cached: 0,
		skipped: 0,
		failed: [],
		partial: [],
		aborted: false,
		ms: 0,
	};

	try {
		const chapters = await opts.api.getChapters(opts.bookId);
		if (!chapters.length) {
			throw new Error('这本书没拿到目录，可能需要在微信读书里先打开一次。');
		}
		result.total = chapters.length;

		const have = opts.cache.cachedUids(opts.bookId);
		const todo = chapters.filter((c) => !have.has(c.chapterUid));
		result.skipped = chapters.length - todo.length;

		if (!todo.length) {
			result.ms = Date.now() - started;
			opts.log(`[cache] 《${opts.bookTitle}》${chapters.length} 章全部已缓存，无需动作`);
			return result;
		}

		const creds = await opts.session.get();
		if (!creds) {
			throw new Error('未登录');
		}

		const delay = delayMs();
		opts.log(
			`[cache] 开始《${opts.bookTitle}》：共 ${chapters.length} 章，已缓存 ${result.skipped}，待缓存 ${todo.length}，间隔 ${delay}ms`
		);

		// 独立上下文：不占用（也不打乱）当前阅读页的状态
		const page = await BookPage.open(
			creds,
			opts.bookId,
			todo[0].chapterUid,
			{ channel: channelSetting(), log: opts.log },
			todo[0].title,
			todo[0].wordCount
		);

		let index = 0;
		let consecutiveFail = 0;
		try {
			// open() 内部已经导航并解码过第一章，别浪费
			const first = page.lastText;
			if (first && first.length >= 80) {
				save(opts, todo[0], first, result, page.captureInfo);
				index = 1;
				opts.onProgress(index, todo.length, `已缓存 1/${todo.length} · ${todo[0].title}`);
			}

			for (; index < todo.length; index += 1) {
				if (opts.token.isCancellationRequested) {
					result.aborted = true;
					opts.log(`[cache] 用户取消，已完成 ${result.cached} 章（已落盘，可继续）`);
					break;
				}
				const chapter = todo[index];
				opts.onProgress(index, todo.length, `${index + 1}/${todo.length} · ${chapter.title}`);
				try {
					const text = await page.goto(
						opts.bookId,
						chapter.chapterUid,
						opts.log,
						chapter.title,
						chapter.wordCount
					);
					if (!text || text.length < 80) {
						throw new Error(`正文过短（${text?.length ?? 0} 字）`);
					}
					save(opts, chapter, text, result, page.captureInfo);
					consecutiveFail = 0;
				} catch (err) {
					const reason = err instanceof Error ? err.message : String(err);
					result.failed.push({ title: chapter.title, reason });
					consecutiveFail += 1;
					opts.log(`[cache] 失败「${chapter.title}」: ${reason}`);
					if (consecutiveFail >= 3) {
						opts.log('[cache] 连续 3 章失败，中止（多半是权限/cookie 问题）');
						break;
					}
				}
				opts.onProgress(index + 1, todo.length, `已缓存 ${result.cached} 章 · ${chapter.title}`);
				if (index < todo.length - 1 && !opts.token.isCancellationRequested) {
					await sleep(delay);
				}
			}
		} finally {
			await page.close();
		}

		result.ms = Date.now() - started;
		opts.log(
			`[cache] 结束：新增 ${result.cached} 章，跳过 ${result.skipped}，失败 ${result.failed.length}，疑似试读 ${result.partial.length}，用时 ${Math.round(
				result.ms / 1000
			)} 秒`
		);
		if (result.partial.length) {
			opts.log(`[cache] 疑似只有试读片段: ${result.partial.slice(0, 8).join(' | ')}`);
		}
		return result;
	} finally {
		running = false;
		releaseBrowser();
	}
}

function save(
	opts: PrefetchOptions,
	chapter: Chapter,
	text: string,
	result: PrefetchResult,
	capture?: CaptureInfo
): void {
	const saved = opts.cache.write({
		bookId: opts.bookId,
		chapterUid: chapter.chapterUid,
		text,
		fetchedAt: Date.now(),
		expected: chapter.wordCount ?? 0,
		raw: capture?.raws,
		rawKeys: capture?.keys,
		incomplete: capture?.incomplete,
	});
	if (saved.garbled) {
		// 乱码不落盘，也不算「已缓存」，否则导出时会带出一堆控制字符
		result.failed.push({ title: chapter.title, reason: '解码乱码' });
		opts.log(`[cache] 「${chapter.title}」解码成乱码，已丢弃（未写缓存）`);
		return;
	}
	result.cached += 1;
	if (saved.partial) {
		result.partial.push(chapter.title);
	}
}

function delayMs(): number {
	const value = vscode.workspace.getConfiguration('weread').get<number>('prefetchDelayMs', 1200);
	return Math.max(300, Math.min(10000, Number(value) || 1200));
}

function channelSetting(): string {
	return vscode.workspace.getConfiguration('weread').get<string>('browserChannel', 'auto');
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
