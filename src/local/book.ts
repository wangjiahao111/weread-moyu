import * as fs from 'fs';
import * as path from 'path';

export interface LocalChapter {
	title: string;
	text: string;
}

export interface LocalBook {
	/** 绝对路径 */
	path: string;
	title: string;
	author: string;
	chapters: LocalChapter[];
	/** 实际用的编码，只用于提示 */
	encoding: string;
	/** 总字数 */
	chars: number;
}

/** 支持的扩展名 */
export const LOCAL_EXTS = ['txt', 'md', 'markdown', 'text', 'log'];

/** 行首的章节标记：第一章 / 第 12 节 / 第三回 / 第2卷 */
const CHAPTER_LINE = /^\s*(第\s*[0-9０-９零〇一二三四五六七八九十百千万两]+\s*[章节節回卷篇部集话話])(?:\s|$|[：:、.．])?(.*)$/;

/** 独立成行的特殊章节名 */
const SPECIAL_LINE = /^\s*(序章|序言|序|楔子|引子|前言|引言|后记|後記|尾声|尾聲|番外|终章|終章)(?:\s|$|[：:、.．])?(.*)$/;

/** Markdown 标题 */
const MD_HEADING = /^(#{1,3})\s+(.+?)\s*#*\s*$/;

export function isLocalBookFile(file: string): boolean {
	return LOCAL_EXTS.includes(path.extname(file).replace(/^\./, '').toLowerCase());
}

export async function loadLocalBook(file: string): Promise<LocalBook> {
	const stat = await fs.promises.stat(file).catch(() => undefined);
	if (!stat || !stat.isFile()) {
		throw new Error('文件不存在或不是普通文件');
	}
	const buf = await fs.promises.readFile(file);
	const { text, encoding } = decodeBuffer(buf);
	if (!text.trim()) {
		throw new Error('文件是空的（或者编码无法识别）');
	}
	const ext = path.extname(file).replace(/^\./, '').toLowerCase();
	const chapters = splitChapters(text, ext === 'md' || ext === 'markdown');
	const title = path.basename(file, path.extname(file));
	return {
		path: file,
		title,
		author: '',
		chapters: chapters.length ? chapters : [{ title, text: text.trim() }],
		encoding,
		chars: text.replace(/\s/g, '').length,
	};
}

/**
 * 解码。UTF-8 优先，解出来大量「�」就退到 GB18030——
 * 中文 txt 里 GBK 存量很大，不试一下会满屏乱码。
 */
export function decodeBuffer(buf: Buffer): { text: string; encoding: string } {
	if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
		return { text: buf.slice(3).toString('utf8'), encoding: 'UTF-8 (BOM)' };
	}
	if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
		return { text: decodeWith(buf, 'utf-16le'), encoding: 'UTF-16 LE' };
	}
	if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
		return { text: decodeWith(buf, 'utf-16be'), encoding: 'UTF-16 BE' };
	}

	const utf8 = buf.toString('utf8');
	const bad = countReplacement(utf8);
	if (bad === 0) {
		return { text: utf8, encoding: 'UTF-8' };
	}
	// 少量坏字节可能只是文件尾部脏数据，比例够低就仍按 UTF-8
	const ratio = bad / Math.max(1, utf8.length);
	if (ratio < 0.002) {
		return { text: utf8, encoding: 'UTF-8' };
	}
	for (const enc of ['gb18030', 'big5']) {
		try {
			const decoded = decodeWith(buf, enc);
			if (countReplacement(decoded) < bad) {
				return { text: decoded, encoding: enc.toUpperCase() };
			}
		} catch {
			/* 当前 Node 没带这个编码，跳过 */
		}
	}
	return { text: utf8, encoding: 'UTF-8（有无法解码的字节）' };
}

function decodeWith(buf: Buffer, encoding: string): string {
	try {
		return new TextDecoder(encoding, { fatal: false }).decode(buf);
	} catch {
		return buf.toString('utf8');
	}
}

function countReplacement(text: string): number {
	let n = 0;
	for (let i = 0; i < text.length; i += 1) {
		if (text.charCodeAt(i) === 0xfffd) {
			n += 1;
		}
	}
	return n;
}

/**
 * 切章。
 *
 * 顺序是「先信显式标记，再退到按长度硬切」：
 * - Markdown 且标题够多 → 按 # 标题切
 * - 有「第X章」这类行 → 按它切（行太长的不算，避免正文里的引用句被当成标题）
 * - 都没有 → 按段落贪心切成若干节，保证状态栏不会一次装进几十万字
 */
export function splitChapters(text: string, markdown: boolean): LocalChapter[] {
	const normalized = text.replace(/\r\n?/g, '\n').replace(/\u0000/g, '');
	const lines = normalized.split('\n');

	const md = markdown ? splitByMarkdown(lines) : [];
	if (md.length >= 2) {
		return md;
	}

	const marked = splitByChapterLines(lines);
	if (marked.length >= 2) {
		return marked;
	}
	if (marked.length === 1 && marked[0].text.length < 200 && normalized.length > 2000) {
		// 只认出一个「章」，多半是误判
		return splitByLength(normalized);
	}
	if (marked.length === 1) {
		return marked;
	}
	return splitByLength(normalized);
}

function splitByMarkdown(lines: string[]): LocalChapter[] {
	const found: Array<{ line: number; level: number; title: string }> = [];
	for (let i = 0; i < lines.length; i += 1) {
		const m = MD_HEADING.exec(lines[i]);
		if (!m) {
			continue;
		}
		const level = m[1].length;
		// 一级标题通常是书名，二级/三级才是章
		if (level === 1 && found.length > 0) {
			continue;
		}
		found.push({ line: i, level, title: m[2].trim() });
	}
	if (found.length < 2) {
		return [];
	}
	const chapters: LocalChapter[] = [];
	// 第一个标题之前若有正文，补成「前言」
	const preamble = lines.slice(0, found[0].line).join('\n').trim();
	if (preamble.length > 80) {
		chapters.push({ title: '前言', text: preamble });
	}
	for (let i = 0; i < found.length; i += 1) {
		const start = found[i].line + 1;
		const end = i + 1 < found.length ? found[i + 1].line : lines.length;
		const body = lines.slice(start, end).join('\n').trim();
		chapters.push({ title: found[i].title, text: body });
	}
	return chapters.filter((c) => c.text.length > 0);
}

function splitByChapterLines(lines: string[]): LocalChapter[] {
	const marks: Array<{ line: number; title: string }> = [];
	for (let i = 0; i < lines.length; i += 1) {
		const raw = lines[i].trim();
		if (!raw || raw.length > 40) {
			continue;
		}
		const m = CHAPTER_LINE.exec(raw) ?? SPECIAL_LINE.exec(raw);
		if (!m) {
			continue;
		}
		const rest = (m[2] ?? '').trim();
		const title = rest ? `${m[1].trim()} ${rest}` : m[1].trim();
		marks.push({ line: i, title });
	}
	if (!marks.length) {
		return [];
	}
	const chapters: LocalChapter[] = [];
	const preamble = lines.slice(0, marks[0].line).join('\n').trim();
	if (preamble.length > 80) {
		chapters.push({ title: '前言', text: preamble });
	}
	for (let i = 0; i < marks.length; i += 1) {
		const start = marks[i].line + 1;
		const end = i + 1 < marks.length ? marks[i + 1].line : lines.length;
		const body = lines.slice(start, end).join('\n').trim();
		chapters.push({ title: marks[i].title, text: body });
	}
	return chapters.filter((c) => c.text.length > 0);
}

/** 兜底：按段落凑到块大小就切一节，尽量不切断段落 */
function splitByLength(text: string, target = 6000): LocalChapter[] {
	const paras = text
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean);
	if (!paras.length) {
		return [{ title: '全文', text: text.trim() }];
	}
	if (text.length <= target * 1.5) {
		return [{ title: '全文', text: text.trim() }];
	}
	const out: LocalChapter[] = [];
	let buffer: string[] = [];
	let size = 0;
	for (const para of paras) {
		buffer.push(para);
		size += para.length;
		if (size >= target) {
			out.push({ title: `第 ${out.length + 1} 节`, text: buffer.join('\n\n') });
			buffer = [];
			size = 0;
		}
	}
	if (buffer.length) {
		out.push({ title: `第 ${out.length + 1} 节`, text: buffer.join('\n\n') });
	}
	return out;
}
