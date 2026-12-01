import type { Chapter } from '../api/types';
import type { ChapterCache } from '../content/cache';
import type { ExportBook, ExportChapter } from './types';

export interface CollectOptions {
	title: string;
	author: string;
	chapters: Chapter[];
	cache: ChapterCache;
	bookId: string;
	numbering: boolean;
	source?: string;
}

/**
 * 把「目录 + 本地缓存」整理成可渲染的导出数据。
 *
 * 三种章节要分开记：没缓存的、缓存了但解码成乱码的、缓存了但不完整的。
 * 导出文件里必须能看出来，否则用户会以为拿到的是完本。
 */
export function collectFromCache(opts: CollectOptions): ExportBook {
	const chapters: ExportChapter[] = [];
	const missing: string[] = [];
	const corrupt: string[] = [];
	const partial: string[] = [];
	const onDisk = opts.cache.cachedUids(opts.bookId);
	let gaps = 0;
	let index = 0;

	for (const chapter of opts.chapters) {
		const hit = opts.cache.read(opts.bookId, chapter.chapterUid);
		if (!hit || !hit.text.trim()) {
			if (onDisk.has(chapter.chapterUid)) {
				corrupt.push(chapter.title);
			} else {
				missing.push(chapter.title);
			}
			continue;
		}
		index += 1;
		gaps += hit.gaps ?? 0;
		if (hit.partial) {
			partial.push(chapter.title);
		}
		chapters.push({
			index,
			title: chapter.title,
			text: hit.text.trim(),
			partial: hit.partial === true,
			chars: hit.chars,
			expected: hit.expected,
		});
	}

	return {
		title: opts.title,
		author: opts.author,
		chapters,
		totalChapters: opts.chapters.length,
		missing,
		corrupt,
		gaps,
		exportedAt: new Date(),
		source: opts.source ?? '微信读书本地缓存',
		numbering: opts.numbering,
	};
}

/** 导出文件头的提示行：只写真正存在的问题 */
export function warningsOf(book: ExportBook): string[] {
	const out: string[] = [];
	if (book.missing.length) {
		out.push(
			`未缓存 ${book.missing.length} 章：${book.missing.slice(0, 5).join('、')}${
				book.missing.length > 5 ? ' 等' : ''
			}`
		);
	}
	if (book.corrupt.length) {
		out.push(
			`有 ${book.corrupt.length} 章缓存已损坏（解码乱码）被跳过：${book.corrupt.slice(0, 5).join('、')}${
				book.corrupt.length > 5 ? ' 等' : ''
			}`
		);
	}
	if (book.gaps > 0) {
		out.push(`全书共 ${book.gaps} 处无法恢复的缺字（正文里用 □ 标出）`);
	}
	return out;
}

/** 目录进度：42/397 */
export function progressOf(book: ExportBook): string {
	return `${book.chapters.length}/${book.totalChapters}`;
}
