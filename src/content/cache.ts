import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { countGaps, garbledRatio, isGarbled, looksLikeUiJunk } from './decode';

export interface CachedChapter {
	bookId: string;
	chapterUid: number;
	text: string;
	fetchedAt: number;
	/** 解出来的正文字数，用来和 expected 比对 */
	chars?: number;
	/** 服务端给的章节字数（chapterInfos.wordCount），可能为 0 */
	expected?: number;
	/**
	 * 明显短于 expected，怀疑只缓存到试读片段。
	 * 会员过期前没抓全的章节会留下这个标记，读的时候要提示。
	 */
	partial?: boolean;
	/** 解码时有分片被丢弃 = 这章肯定缺内容，即使字数看着够也不能当完整 */
	incomplete?: boolean;
	/** 正文里无法恢复的缺字数（□ 的个数），服务端下发时字节就坏了 */
	gaps?: number;
	/** 原始密文分片：出问题能离线重解，不用重新抓 */
	raw?: string[];
	/** 与 raw 一一对应的分片 key，离线重解时靠它还原正确顺序 */
	rawKeys?: string[];
	/** 写的时候就被判为乱码，没落盘 */
	garbled?: boolean;
	/** 这一章解码时的乱码率 */
	garbledRatio?: number;
}

export interface CacheStats {
	books: number;
	chapters: number;
	bytes: number;
}

/**
 * 缓存版本。
 * v9：修正 base64 起点浮动导致「后半章被判乱码丢掉」。
 * v10：修正「正文里出现章名就被当成章节起点」导致前半章被砍——v9 的正文一律不可信。
 * v11：改用「客户端自解正文」——自己解 base64 每章会缺几个字（□），客户端解开是完好的。
 * 改解码/清洗逻辑就把它 +1，旧目录会被自动清掉。
 */
const CACHE_VERSION = 11;
const CACHE_DIR = `chapters-v${CACHE_VERSION}`;

/** 删掉更老版本的缓存目录（只认 chapters-vN，别的目录不碰） */
function pruneOldVersions(root: string): void {
	let names: string[] = [];
	try {
		names = fs.readdirSync(root);
	} catch {
		return;
	}
	for (const name of names) {
		const m = /^chapters-v(\d+)$/.exec(name);
		if (!m) {
			continue;
		}
		const version = Number(m[1]);
		if (version >= CACHE_VERSION) {
			continue;
		}
		try {
			fs.rmSync(path.join(root, name), { recursive: true, force: true });
		} catch {
			/* 删不掉也不影响使用 */
		}
	}
}

/** 章节正文按「书 + 章」落盘缓存，重开不用再等浏览器 */
export class ChapterCache {
	private readonly dir: string;

	constructor(context: vscode.ExtensionContext) {
		// 带版本号：提取策略变更后旧缓存自动作废，不会继续吐错内容
		this.dir = path.join(context.globalStorageUri.fsPath, CACHE_DIR);
		fs.mkdirSync(this.dir, { recursive: true });
		pruneOldVersions(context.globalStorageUri.fsPath);
	}

	private file(bookId: string, chapterUid: number): string {
		return path.join(this.dir, `${sanitize(bookId)}_${chapterUid}.json`);
	}

	read(bookId: string, chapterUid: number): CachedChapter | undefined {
		const file = this.file(bookId, chapterUid);
		if (!fs.existsSync(file)) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as CachedChapter;
			if (!parsed?.text) {
				return undefined;
			}
			// 历史遗留的乱码章（比如 base64 分组错位那种）当未命中处理，
			// 上层会自动重抓覆盖，用户不用手动清缓存。
			if (isGarbled(parsed.text)) {
				return undefined;
			}
			// 抓到的是「全书完 / 点评此书」这类界面文字：不是正文，同样当未命中
			if (looksLikeUiJunk(parsed.text)) {
				return undefined;
			}
			return parsed;
		} catch {
			return undefined;
		}
	}

	write(entry: CachedChapter): CachedChapter {
		const chars = entry.chars ?? entry.text.length;
		const expected = entry.expected ?? 0;
		const ratio = garbledRatio(entry.text);
		// 乱码正文一律不落盘：宁可下次重抓，也不要把垃圾写进离线副本
		if (isGarbled(entry.text)) {
			return { ...entry, chars, expected, garbled: true, garbledRatio: ratio };
		}
		// 缺字数：正文里 □ 的个数。这是服务端下发时就坏掉的字节，本地补不回来，
		// 记下来只是为了「体检」和导出时能告诉你「这本书共有 N 处缺字」。
		const gaps = countGaps(entry.text);
		// 清洗只去掉标题/页眉，实测正常章节 chars / expected ≈ 1.03（wordCount 只数汉字不含标点）。
		// 所以掉到 90% 以下就不是「清洗损耗」，而是真的少了一截——标残缺，读的时候会自动重抓。
		// 有分片被判乱码丢弃时，无论如何都要标残缺——那是最典型的「后半章消失」。
		const short = expected > 200 && chars < expected * 0.9;
		const partial = Boolean(entry.incomplete) || short;
		const record: CachedChapter = { ...entry, chars, expected, partial, gaps, garbledRatio: ratio };
		try {
			fs.writeFileSync(this.file(entry.bookId, entry.chapterUid), JSON.stringify(record), 'utf-8');
		} catch {
			/* 缓存失败不影响阅读 */
		}
		return record;
	}

	/**
	 * 体检：列出不可信的缓存章，供「体检缓存」命令使用。
	 * garbled = 历史遗留的乱码章；short = 字数明显少于服务端标注（疑似只抓到一部分）。
	 */
	audit(): Array<{
		bookId: string;
		chapterUid: number;
		ratio: number;
		kind: 'garbled' | 'short' | 'junk';
		chars?: number;
		expected?: number;
	}> {
		const out: Array<{
			bookId: string;
			chapterUid: number;
			ratio: number;
			kind: 'garbled' | 'short' | 'junk';
			chars?: number;
			expected?: number;
		}> = [];
		let names: string[] = [];
		try {
			names = fs.readdirSync(this.dir);
		} catch {
			return out;
		}
		for (const name of names) {
			if (!name.endsWith('.json')) {
				continue;
			}
			try {
				const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, name), 'utf-8')) as CachedChapter;
				if (!parsed?.text) {
					continue;
				}
				const ratio = garbledRatio(parsed.text);
				if (ratio > 0.02) {
					out.push({ bookId: parsed.bookId, chapterUid: parsed.chapterUid, ratio, kind: 'garbled' });
					continue;
				}
				if (looksLikeUiJunk(parsed.text)) {
					out.push({ bookId: parsed.bookId, chapterUid: parsed.chapterUid, ratio, kind: 'junk' });
					continue;
				}
				const expected = parsed.expected ?? 0;
				const chars = parsed.chars ?? parsed.text.length;
				if (expected > 300 && chars < expected * 0.9) {
					out.push({
						bookId: parsed.bookId,
						chapterUid: parsed.chapterUid,
						ratio,
						kind: 'short',
						chars,
						expected,
					});
				}
			} catch {
				/* 坏 JSON 也算坏缓存，但没法报出章节号 */
			}
		}
		return out;
	}

	/** 删掉指定的坏章，返回删除数量 */
	drop(bookId: string, chapterUids: number[]): number {
		let n = 0;
		for (const uid of chapterUids) {
			try {
				fs.unlinkSync(this.file(bookId, uid));
				n += 1;
			} catch {
				/* ignore */
			}
		}
		return n;
	}

	/** 某本书已经缓存了哪些章 */
	cachedUids(bookId: string): Set<number> {
		const out = new Set<number>();
		const prefix = `${sanitize(bookId)}_`;
		try {
			for (const name of fs.readdirSync(this.dir)) {
				if (!name.startsWith(prefix) || !name.endsWith('.json')) {
					continue;
				}
				const uid = Number(name.slice(prefix.length, -'.json'.length));
				if (uid) {
					out.add(uid);
				}
			}
		} catch {
			/* ignore */
		}
		return out;
	}

	/** 整本读出（未按目录排序，调用方自己按 chapters 排） */
	readAll(bookId: string): CachedChapter[] {
		const list: CachedChapter[] = [];
		for (const uid of this.cachedUids(bookId)) {
			const hit = this.read(bookId, uid);
			if (hit) {
				list.push(hit);
			}
		}
		return list.sort((a, b) => a.chapterUid - b.chapterUid);
	}

	stats(): CacheStats {
		let chapters = 0;
		let bytes = 0;
		const books = new Set<string>();
		try {
			for (const name of fs.readdirSync(this.dir)) {
				if (!name.endsWith('.json')) {
					continue;
				}
				chapters += 1;
				books.add(name.slice(0, name.lastIndexOf('_')));
				try {
					bytes += fs.statSync(path.join(this.dir, name)).size;
				} catch {
					/* ignore */
				}
			}
		} catch {
			/* ignore */
		}
		return { books: books.size, chapters, bytes };
	}

	clear(): void {
		try {
			for (const name of fs.readdirSync(this.dir)) {
				fs.unlinkSync(path.join(this.dir, name));
			}
		} catch {
			/* ignore */
		}
	}
}

function sanitize(input: string): string {
	return input.replace(/[^A-Za-z0-9_-]/g, '_');
}
