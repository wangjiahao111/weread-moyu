import { WereadHttp } from './http';
import type {
	BookInfo,
	Bookmark,
	Chapter,
	ReadingProgress,
	Review,
	ShelfBook,
} from './types';

export class WereadApi {
	constructor(private readonly http: WereadHttp) {}

	/** 书架。同时返回归档（已读）列表里的书，避免漏书。 */
	async getShelf(): Promise<ShelfBook[]> {
		const raw = await this.http.get<any>('/web/shelf/sync', {
			synckey: 0,
			lectureSynckey: 0,
		});
		const buckets: any[] = [];
		if (Array.isArray(raw?.books)) {
			buckets.push(...raw.books);
		}
		// archive 有时是 { books: [] }，有时直接就是数组
		if (Array.isArray(raw?.archive?.books)) {
			buckets.push(...raw.archive.books);
		} else if (Array.isArray(raw?.archive)) {
			buckets.push(...raw.archive);
		}
		if (Array.isArray(raw?.data?.books)) {
			buckets.push(...raw.data.books);
		}
		// 进度在顶层的 bookProgress 数组里，跟书对象是分开的两份数据
		const progress = collectProgress(raw);
		const seen = new Set<string>();
		const books: ShelfBook[] = [];
		for (const item of buckets) {
			const bookId = String(item?.bookId ?? '');
			if (!bookId || seen.has(bookId)) {
				continue;
			}
			seen.add(bookId);
			const read = progress.get(bookId) ?? readProgressOf(item);
			const fallbackTime = Number(item?.readingTime ?? item?.readTime ?? 0) || 0;
			const time = read.readingTime ?? fallbackTime;
			books.push({
				bookId,
				title: String(item?.title ?? '未命名'),
				author: String(item?.author ?? ''),
				cover: String(item?.cover ?? ''),
				progress: read.percent,
				readingTime: time,
				finishReading: Boolean(item?.finishReading),
				encodeId: firstString(item?.encodeId, item?.encode_id, item?.readerUrl),
				lastChapterUid: read.chapterUid,
				lastOffset: read.offset,
				updateTime: read.updateTime,
			});
		}
		return books;
	}

	async getBookInfo(bookId: string): Promise<BookInfo> {
		const raw = await this.http.get<any>('/web/book/info', { bookId });
		return {
			bookId: String(raw?.bookId ?? bookId),
			title: String(raw?.title ?? ''),
			author: String(raw?.author ?? ''),
			cover: String(raw?.cover ?? ''),
			deepLink: firstString(raw?.deepLink),
			encodeId: firstString(raw?.encodeId, raw?.encode_id),
			publishTime: firstString(raw?.publishTime, raw?.publishDate),
			isbn: firstString(raw?.isbn),
			newRating: Number(raw?.newRating ?? 0) || 0,
		};
	}

	async getChapters(bookId: string): Promise<Chapter[]> {
		const raw = await this.http.request<any>('/web/book/chapterInfos', {
			method: 'POST',
			body: { bookIds: [bookId], synckeys: [0] },
		});
		const bundle = Array.isArray(raw?.data) ? raw.data[0] : raw?.data;
		const updated: any[] = Array.isArray(bundle?.updated) ? bundle.updated : [];
		const chapters: Chapter[] = [];
		for (const item of updated) {
			const uid = Number(item?.chapterUid ?? 0);
			if (!uid) {
				continue;
			}
			chapters.push({
				chapterUid: uid,
				chapterIdx: Number(item?.chapterIdx ?? chapters.length + 1),
				title: String(item?.title ?? `第 ${chapters.length + 1} 节`),
				level: Number(item?.level ?? 1) || 1,
				wordCount: Number(item?.wordCount ?? 0) || 0,
			});
		}
		return chapters.sort((a, b) => a.chapterIdx - b.chapterIdx);
	}

	async getBookmarks(bookId: string): Promise<Bookmark[]> {
		const raw = await this.http.get<any>('/web/book/bookmarklist', { bookId });
		const updated: any[] = Array.isArray(raw?.updated) ? raw.updated : [];
		return updated.map((item) => ({
			bookId: String(item?.bookId ?? bookId),
			chapterUid: Number(item?.chapterUid ?? 0),
			chapterName: firstString(item?.chapterName),
			markText: String(item?.markText ?? ''),
			range: String(item?.range ?? ''),
			colorStyle: Number(item?.colorStyle ?? 0) || 0,
			createTime: Number(item?.createTime ?? 0) || 0,
		}));
	}

	async getReviews(bookId: string): Promise<Review[]> {
		const raw = await this.http.get<any>('/web/review/list', {
			bookId,
			listType: 11,
			mine: 1,
			syncKey: 0,
		});
		const list: any[] = Array.isArray(raw?.reviews) ? raw.reviews : [];
		const out: Review[] = [];
		for (const entry of list) {
			const review = entry?.review ?? entry;
			const content = firstString(review?.content);
			const abstract = firstString(review?.abstract);
			if (!content && !abstract) {
				continue;
			}
			out.push({
				reviewId: String(entry?.reviewId ?? review?.reviewId ?? ''),
				abstract,
				content: content ?? '',
				chapterName: firstString(review?.chapterName),
				chapterUid: Number(review?.chapterUid ?? 0) || 0,
				createTime: Number(review?.createTime ?? 0) || 0,
			});
		}
		return out;
	}

	async getProgress(bookId: string): Promise<ReadingProgress | undefined> {
		const raw = await this.http.get<any>('/web/book/getProgress', { bookId });
		const book = raw?.book ?? raw?.data?.book ?? raw;
		if (!book || typeof book !== 'object') {
			return undefined;
		}
		const chapterUid = Number(book?.chapterUid ?? 0) || 0;
		if (!chapterUid && !book?.progress) {
			return undefined;
		}
		return {
			chapterUid,
			chapterOffset: Number(book?.chapterOffset ?? book?.offset ?? 0) || 0,
			chapterIdx: Number(book?.chapterIdx ?? 0) || undefined,
			chapterTitle: firstString(book?.chapterTitle, book?.chapterName),
			progress: toPercent(book?.progress),
			updateTime: Number(book?.updateTime ?? 0) || undefined,
			readingTime:
				Number(book?.recordReadingTime ?? book?.readingTime ?? book?.readTime ?? 0) || undefined,
		};
	}

	/** 诊断用：返回原始响应，任何路径都能打 */
	async rawGet(path: string, query?: Record<string, string | number>): Promise<unknown> {
		return this.http.get<unknown>(path, query);
	}
}

interface ShelfProgress {
	percent: number;
	chapterUid?: number;
	offset?: number;
	updateTime?: number;
	readingTime?: number;
}

/**
 * 从 `/web/shelf/sync` 的顶层 `bookProgress` 里攒出「每本书读到哪」。
 *
 * 实测响应（2026-12-01）：
 *   books[]        → bookId/title/author/cover/readUpdateTime/…，**没有 progress**
 *   bookProgress[] → { bookId, progress, chapterUid, chapterOffset, chapterIdx, updateTime, readingTime }
 *
 * 进度跟书是两份独立数据，靠 bookId 关联。以前只在书对象身上找 `progress`，
 * 所以侧边栏永远是 0%（书读完了也是 0%）。
 */
function collectProgress(raw: any): Map<string, ShelfProgress> {
	const out = new Map<string, ShelfProgress>();
	const entries: any[] = [];
	for (const list of [raw?.bookProgress, raw?.data?.bookProgress, raw?.archive?.bookProgress]) {
		if (Array.isArray(list)) {
			entries.push(...list);
		}
	}
	for (const e of entries) {
		const bookId = String(e?.bookId ?? '');
		if (!bookId) {
			continue;
		}
		const entry: ShelfProgress = {
			percent: toPercent(e?.progress),
			chapterUid: Number(e?.chapterUid ?? 0) || undefined,
			offset: Number(e?.chapterOffset ?? e?.offset ?? 0) || 0,
			updateTime: Number(e?.updateTime ?? 0) || undefined,
			readingTime: Number(e?.readingTime ?? 0) || undefined,
		};
		// 同一本书可能出现多条（多端同步），留更新时间新的那条
		const prev = out.get(bookId);
		if (!prev || (entry.updateTime ?? 0) >= (prev.updateTime ?? 0)) {
			out.set(bookId, entry);
		}
	}
	return out;
}

/**
 * 兜底：极少数接口形态会把进度塞在书对象里。
 * 只在顶层 bookProgress 里查不到这本书时才会走到这里。
 */
function readProgressOf(item: any): ShelfProgress {
	const candidates = [
		item?.readingProgress,
		Array.isArray(item?.bookProgress) ? item.bookProgress[0] : item?.bookProgress,
		item?.progress,
		item?.book?.progress,
	];
	for (const candidate of candidates) {
		if (candidate === undefined || candidate === null) {
			continue;
		}
		if (typeof candidate === 'object') {
			const chapterUid = Number(candidate.chapterUid ?? 0) || undefined;
			if (!chapterUid && !candidate.progress) {
				continue;
			}
			return {
				percent: toPercent(candidate.progress),
				chapterUid,
				offset: Number(candidate.chapterOffset ?? candidate.offset ?? 0) || 0,
				updateTime: Number(candidate.updateTime ?? 0) || undefined,
			};
		}
		const percent = toPercent(candidate);
		if (percent > 0) {
			return { percent };
		}
	}
	return { percent: 0 };
}

function toPercent(value: unknown): number {
	const n = Number(value ?? 0);
	if (!Number.isFinite(n) || n <= 0) {
		return 0;
	}
	return Math.max(0, Math.min(100, Math.round(n)));
}

function firstString(...values: unknown[]): string | undefined {
	for (const value of values) {
		if (typeof value === 'string' && value.trim()) {
			return value.trim();
		}
	}
	return undefined;
}
