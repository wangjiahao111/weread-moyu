import { buildEpub, escapeXml } from './epub';
import { progressOf, warningsOf } from './collect';
import type { ExportBook, ExportChapter, ExportFormat, ExportFormatId } from './types';

/** 导出格式清单：顺序即 QuickPick 里的顺序 */
export const FORMATS: ExportFormat[] = [
	{
		id: 'markdown',
		label: 'Markdown',
		description: '带目录的 .md，适合 Obsidian / Typora / 笔记软件',
		ext: 'md',
		filterName: 'Markdown',
	},
	{
		id: 'text',
		label: '纯文本',
		description: '无任何标记的 .txt，适合手机自带阅读器',
		ext: 'txt',
		filterName: '纯文本',
	},
	{
		id: 'html',
		label: '单文件 HTML',
		description: '自带样式的 .html，双击用浏览器就能看，可打印成 PDF',
		ext: 'html',
		filterName: 'HTML',
	},
	{
		id: 'epub',
		label: 'EPUB 电子书',
		description: '标准 .epub，可导入 Kindle / Apple Books / 微信读书',
		ext: 'epub',
		filterName: 'EPUB 电子书',
		binary: true,
	},
	{
		id: 'json',
		label: 'JSON',
		description: '结构化 .json，方便自己写脚本二次处理',
		ext: 'json',
		filterName: 'JSON',
	},
];

export function formatOf(id: string): ExportFormat {
	return FORMATS.find((f) => f.id === id) ?? FORMATS[0];
}

function heading(chapter: ExportChapter, book: ExportBook): string {
	return book.numbering && chapter.index > 0 ? `${chapter.index}. ${chapter.title}` : chapter.title;
}

function partialNote(chapter: ExportChapter): string {
	if (!chapter.partial) {
		return '';
	}
	const size =
		chapter.chars && chapter.expected ? `${chapter.chars}/${chapter.expected} 字` : '字数不足';
	return `⚠️ 本章缓存不完整（${size}），重新打开这一章会自动补抓`;
}

function metaLines(book: ExportBook, prefix: string): string[] {
	return [
		book.author ? `${prefix}${book.author}` : '',
		`${prefix}导出时间：${book.exportedAt.toLocaleString()} · 已导出 ${progressOf(book)} 章`,
		`${prefix}来源：${book.source}`,
		...warningsOf(book).map((line) => `${prefix}${line}`),
	].filter(Boolean);
}

export function toMarkdown(book: ExportBook): string {
	const toc = book.chapters.map((c) => `${c.index}. ${c.title}`).join('\n');
	const blocks = book.chapters.map((c) => {
		const note = partialNote(c);
		return [
			`## ${heading(c, book)}`,
			'',
			note ? `> ${note}\n` : '',
			c.text,
			'',
		]
			.filter((part) => part !== '')
			.join('\n');
	});
	return [
		`# ${book.title}`,
		...metaLines(book, '> '),
		'',
		'## 目录',
		'',
		toc,
		'',
		'---',
		'',
		blocks.join('\n'),
	].join('\n');
}

export function toPlainText(book: ExportBook): string {
	const rule = '─'.repeat(40);
	const head = [
		book.title,
		book.author ? `作者：${book.author}` : '',
		...metaLines(book, ''),
	]
		.filter(Boolean)
		.join('\n');
	const blocks = book.chapters.map((c) => {
		const note = partialNote(c);
		const chapterHead = book.numbering ? `${c.index}. ${c.title}` : c.title;
		return [rule, chapterHead, rule, note ? `【${note}】` : '', '', c.text, '']
			.filter((part) => part !== '')
			.join('\n');
	});
	return `${head}\n\n${blocks.join('\n')}\n`;
}

const HTML_STYLE = `
:root { color-scheme: light dark; }
* { box-sizing: border-box; }
body {
  margin: 0 auto; padding: 48px 24px 96px; max-width: 42em;
  font: 17px/1.85 "Noto Serif CJK SC", "Source Han Serif SC", "Songti SC", Georgia, serif;
  color: #1f2328; background: #fdfdfb;
}
h1 { font-size: 2em; line-height: 1.3; margin: 0 0 .4em; }
.meta { color: #6b7280; font-size: .9em; line-height: 1.9; border-left: 3px solid #e5e7eb; padding-left: 1em; margin: 0 0 2.4em; }
.meta div.warn { color: #b45309; }
nav.toc { background: #f6f7f9; border-radius: 10px; padding: 18px 26px; margin: 0 0 3em; font-size: .95em; }
nav.toc h2 { font-size: 1em; margin: 0 0 .8em; letter-spacing: .1em; color: #6b7280; }
nav.toc ol { margin: 0; padding-left: 1.6em; max-height: 22em; overflow: auto; }
nav.toc a { color: #1f2328; text-decoration: none; }
nav.toc a:hover { color: #2563eb; text-decoration: underline; }
section.chapter { margin: 0 0 1em; }
h2 { font-size: 1.35em; margin: 2.6em 0 1.1em; padding-top: 1.2em; border-top: 1px solid #eceef1; page-break-before: always; }
h2 .num { color: #9ca3af; font-weight: 400; margin-right: .5em; font-variant-numeric: tabular-nums; }
p { margin: 0 0 .7em; text-indent: 2em; }
p.note { text-indent: 0; font-size: .88em; color: #b45309; background: #fffbeb; border-radius: 6px; padding: .6em .9em; }
footer { margin-top: 4em; color: #9ca3af; font-size: .85em; text-align: center; }
@media (prefers-color-scheme: dark) {
  body { color: #d7dae0; background: #16181c; }
  .meta { color: #98a1ad; border-color: #2b3038; }
  nav.toc { background: #1e2126; }
  nav.toc a { color: #d7dae0; }
  h2 { border-color: #262b32; }
  p.note { color: #e0b078; background: #2a2318; }
}
@media print { body { max-width: none; padding: 0; } nav.toc { display: none; } h2 { page-break-before: always; } }
`;

export function toHtml(book: ExportBook): string {
	const meta = metaLines(book, '')
		.map((line) => `<div${line.includes('未缓存') || line.includes('缺字') || line.includes('损坏') ? ' class="warn"' : ''}>${escapeXml(line)}</div>`)
		.join('\n');
	const toc = book.chapters
		.map(
			(c) =>
				// 序号由 <ol> 自己出，这里不能再拼一遍，否则会变成「1. 1. 第一章」
				`<li><a href="#c${c.index}">${escapeXml(c.title)}</a></li>`
		)
		.join('\n');
	const sections = book.chapters
		.map((c) => {
			const note = partialNote(c);
			const body = c.text
				.split(/\n+/)
				.map((line) => line.trim())
				.filter(Boolean)
				.map((line) => `<p>${escapeXml(line)}</p>`)
				.join('\n');
			return `<section class="chapter" id="c${c.index}">
<h2><span class="num">${book.numbering ? c.index : ''}</span>${escapeXml(c.title)}</h2>
${note ? `<p class="note">${escapeXml(note)}</p>` : ''}
${body}
</section>`;
		})
		.join('\n');
	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeXml(book.title)}</title>
<style>${HTML_STYLE}</style>
</head>
<body>
<h1>${escapeXml(book.title)}</h1>
<div class="meta">
${meta}
</div>
<nav class="toc">
<h2>目录</h2>
<ol>
${toc}
</ol>
</nav>
${sections}
<footer>${escapeXml(book.title)} · 导出于 ${escapeXml(book.exportedAt.toLocaleString())}</footer>
</body>
</html>`;
}

export function toJson(book: ExportBook): string {
	const payload = {
		title: book.title,
		author: book.author,
		source: book.source,
		exportedAt: book.exportedAt.toISOString(),
		totalChapters: book.totalChapters,
		exportedChapters: book.chapters.length,
		missing: book.missing,
		corrupt: book.corrupt,
		gaps: book.gaps,
		chapters: book.chapters.map((c) => ({
			index: c.index,
			title: c.title,
			partial: c.partial === true,
			chars: c.chars ?? c.text.length,
			expected: c.expected ?? 0,
			text: c.text,
		})),
	};
	return JSON.stringify(payload, null, 2);
}

export interface RenderedExport {
	/** 二进制内容（epub 用） */
	bytes: Buffer;
	/** 文本内容（可直接在编辑器里打开）；epub 为空 */
	text?: string;
	/** 给用户的说明，比如「共 42 章」 */
	summary: string;
}

/** 统一出口：按格式渲染 */
export function renderExport(book: ExportBook, formatId: ExportFormatId): RenderedExport {
	const format = formatOf(formatId);
	let text: string | undefined;
	let bytes: Buffer;

	switch (format.id) {
		case 'text':
			text = toPlainText(book);
			bytes = Buffer.from(text, 'utf8');
			break;
		case 'html':
			text = toHtml(book);
			bytes = Buffer.from(text, 'utf8');
			break;
		case 'json':
			text = toJson(book);
			bytes = Buffer.from(text, 'utf8');
			break;
		case 'epub':
			bytes = buildEpub({
				title: book.title,
				author: book.author,
				source: book.source,
				chapters: book.chapters.map((c) => ({
					index: book.numbering ? c.index : 0,
					title: c.title,
					text: c.text,
					note: partialNote(c) || undefined,
				})),
			});
			break;
		case 'markdown':
		default:
			text = toMarkdown(book);
			bytes = Buffer.from(text, 'utf8');
			break;
	}

	return {
		bytes,
		text,
		summary: `${book.chapters.length} 章 · ${format.label}`,
	};
}
