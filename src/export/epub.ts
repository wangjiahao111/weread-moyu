/**
 * 最小 ZIP 打包器 + EPUB 3 组装。
 *
 * 不引第三方库：EPUB 就是个 zip，只用得到「stored」和「deflate」两种压缩方式，
 * Node 自带 zlib.deflateRawSync 就够了。手写这一百来行比拖一个依赖进来干净。
 *
 * 两个必须遵守的细节，写错了阅读器会直接打不开：
 * 1. `mimetype` 必须是包里第一个条目，而且必须不压缩（stored）。
 * 2. 中央目录里的偏移量必须精确指向 local header，顺序不能乱。
 */

import * as zlib from 'zlib';

let crcTable: Uint32Array | undefined;

function table(): Uint32Array {
	if (crcTable) {
		return crcTable;
	}
	const out = new Uint32Array(256);
	for (let i = 0; i < 256; i += 1) {
		let c = i;
		for (let k = 0; k < 8; k += 1) {
			c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		out[i] = c >>> 0;
	}
	crcTable = out;
	return out;
}

export function crc32(buf: Buffer): number {
	const t = table();
	let c = 0xffffffff;
	for (let i = 0; i < buf.length; i += 1) {
		c = t[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
	}
	return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntry {
	/** 包内路径，统一用 / */
	name: string;
	data: Buffer;
	/** true = 不压缩（mimetype 必须这样） */
	store?: boolean;
}

/** 固定的 DOS 时间戳，保证同样的内容每次打出来的包字节一致 */
const DOS_TIME = 0;
const DOS_DATE = 0x2821; // 2000-01-01

export function makeZip(entries: ZipEntry[]): Buffer {
	const chunks: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const nameBuf = Buffer.from(entry.name, 'utf8');
		const raw = entry.data;
		const useStore = entry.store === true;
		const body = useStore ? raw : zlib.deflateRawSync(raw, { level: 9 });
		const crc = crc32(raw);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4); // version needed
		local.writeUInt16LE(0x0800, 6); // flag: UTF-8 文件名
		local.writeUInt16LE(useStore ? 0 : 8, 8); // method
		local.writeUInt16LE(DOS_TIME, 10);
		local.writeUInt16LE(DOS_DATE, 12);
		local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(nameBuf.length, 26);
		local.writeUInt16LE(0, 28);

		chunks.push(local, nameBuf, body);

		const dir = Buffer.alloc(46);
		dir.writeUInt32LE(0x02014b50, 0);
		dir.writeUInt16LE(20, 4); // version made by
		dir.writeUInt16LE(20, 6); // version needed
		dir.writeUInt16LE(0x0800, 8);
		dir.writeUInt16LE(useStore ? 0 : 8, 10);
		dir.writeUInt16LE(DOS_TIME, 12);
		dir.writeUInt16LE(DOS_DATE, 14);
		dir.writeUInt32LE(crc, 16);
		dir.writeUInt32LE(body.length, 20);
		dir.writeUInt32LE(raw.length, 24);
		dir.writeUInt16LE(nameBuf.length, 28);
		dir.writeUInt16LE(0, 30); // extra len
		dir.writeUInt16LE(0, 32); // comment len
		dir.writeUInt16LE(0, 34); // disk
		dir.writeUInt16LE(0, 36); // internal attrs
		dir.writeUInt32LE(0, 38); // external attrs
		dir.writeUInt32LE(offset, 42);
		central.push(dir, nameBuf);

		offset += local.length + nameBuf.length + body.length;
	}

	const dirStart = offset;
	const dirBuf = Buffer.concat(central);
	const eocd = Buffer.alloc(22);
	eocd.writeUInt32LE(0x06054b50, 0);
	eocd.writeUInt16LE(0, 4);
	eocd.writeUInt16LE(0, 6);
	eocd.writeUInt16LE(entries.length, 8);
	eocd.writeUInt16LE(entries.length, 10);
	eocd.writeUInt32LE(dirBuf.length, 12);
	eocd.writeUInt32LE(dirStart, 16);
	eocd.writeUInt16LE(0, 20);

	return Buffer.concat([...chunks, dirBuf, eocd]);
}

export function escapeXml(input: string): string {
	return input
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

export interface EpubChapter {
	/** 1 起的目录序号，0 表示不显示序号 */
	index: number;
	title: string;
	/** 已规整的正文，段落用 \n\n 分隔 */
	text: string;
	/** 本章不完整时的提示语，会渲染成灰色小字 */
	note?: string;
}

export interface EpubInput {
	title: string;
	author: string;
	chapters: EpubChapter[];
	language?: string;
	/** dc:identifier，不给就按书名+作者生成一个稳定的 */
	identifier?: string;
	/** dc:source，写清来源，便于自证是个人离线副本 */
	source?: string;
}

const STYLE = `body { margin: 0 1em; line-height: 1.75; }
h1.book { font-size: 1.6em; margin: 2em 0 0.3em; }
p.author { color: #666; margin: 0 0 2em; }
h2 { font-size: 1.25em; margin: 1.6em 0 0.8em; page-break-before: always; }
h2 .num { color: #8a8a8a; font-weight: normal; margin-right: 0.5em; }
p { text-indent: 2em; margin: 0 0 0.55em; }
p.note { text-indent: 0; color: #a33; font-size: 0.85em; border-left: 3px solid #e0b4b4; padding-left: 0.6em; }
nav ol { list-style: none; padding-left: 1em; }
nav a { text-decoration: none; }
`;

function paragraphs(text: string): string {
	return text
		.split(/\n+/)
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => `<p>${escapeXml(line)}</p>`)
		.join('\n');
}

function chapterXhtml(book: EpubInput, chapter: EpubChapter, index: number): string {
	const heading = chapter.index > 0 ? `${chapter.index}. ${chapter.title}` : chapter.title;
	return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${
		book.language ?? 'zh-CN'
	}">
<head>
<meta charset="utf-8"/>
<title>${escapeXml(chapter.title)}</title>
<link rel="stylesheet" type="text/css" href="style.css"/>
</head>
<body>
<section epub:type="chapter" id="c${index}">
<h2><span class="num">${chapter.index > 0 ? chapter.index : ''}</span>${escapeXml(
		chapter.title
	)}</h2>
${chapter.note ? `<p class="note">${escapeXml(chapter.note)}</p>` : ''}
${paragraphs(chapter.text)}
</section>
</body>
</html>`;
}

function navXhtml(book: EpubInput): string {
	// <ol> 自带序号，条目文字里不再拼 index，否则阅读器里会显示「1. 1. 第一章」
	const items = book.chapters
		.map((c, i) => `      <li><a href="chap-${i + 1}.xhtml">${escapeXml(c.title)}</a></li>`)
		.join('\n');
	return `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${
		book.language ?? 'zh-CN'
	}">
<head><meta charset="utf-8"/><title>目录</title><link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
<nav epub:type="toc" id="toc">
  <h1>目录</h1>
  <ol>
${items}
  </ol>
</nav>
</body>
</html>`;
}

function ncx(book: EpubInput, uuid: string): string {
	const points = book.chapters
		.map(
			(c, i) => `    <navPoint id="np${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escapeXml(c.title)}</text></navLabel>
      <content src="chap-${i + 1}.xhtml"/>
    </navPoint>`
		)
		.join('\n');
	return `<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXml(uuid)}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXml(book.title)}</text></docTitle>
  <navMap>
${points}
  </navMap>
</ncx>`;
}

function opf(book: EpubInput, uuid: string, modified: string): string {
	const manifest = book.chapters
		.map(
			(_c, i) =>
				`    <item id="c${i + 1}" href="chap-${i + 1}.xhtml" media-type="application/xhtml+xml"/>`
		)
		.join('\n');
	const spine = book.chapters.map((_c, i) => `    <itemref idref="c${i + 1}"/>`).join('\n');
	return `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid" xml:lang="${
		book.language ?? 'zh-CN'
	}">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXml(uuid)}</dc:identifier>
    <dc:title>${escapeXml(book.title)}</dc:title>
    <dc:language>${book.language ?? 'zh-CN'}</dc:language>
${book.author ? `    <dc:creator>${escapeXml(book.author)}</dc:creator>\n` : ''}${
		book.source ? `    <dc:source>${escapeXml(book.source)}</dc:source>\n` : ''
	}    <meta property="dcterms:modified">${modified}</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="css" href="style.css" media-type="text/css"/>
${manifest}
  </manifest>
  <spine toc="ncx">
${spine}
  </spine>
</package>`;
}

/** 组装出一本可用的 EPUB 3（带 NCX 兼容老阅读器） */
export function buildEpub(book: EpubInput): Buffer {
	const uuid = book.identifier ?? `urn:uuid:${stableUuid(`${book.title}|${book.author}`)}`;
	const modified = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

	const entries: ZipEntry[] = [
		{ name: 'mimetype', data: Buffer.from('application/epub+zip', 'ascii'), store: true },
		{
			name: 'META-INF/container.xml',
			data: Buffer.from(
				`<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`,
				'utf8'
			),
		},
		{ name: 'OEBPS/style.css', data: Buffer.from(STYLE, 'utf8') },
		{ name: 'OEBPS/content.opf', data: Buffer.from(opf(book, uuid, modified), 'utf8') },
		{ name: 'OEBPS/nav.xhtml', data: Buffer.from(navXhtml(book), 'utf8') },
		{ name: 'OEBPS/toc.ncx', data: Buffer.from(ncx(book, uuid), 'utf8') },
	];

	book.chapters.forEach((chapter, i) => {
		entries.push({
			name: `OEBPS/chap-${i + 1}.xhtml`,
			data: Buffer.from(chapterXhtml(book, chapter, i + 1), 'utf8'),
		});
	});

	return makeZip(entries);
}

/** 由字符串生成稳定的伪 UUID（同样输入永远同样输出，便于去重） */
function stableUuid(seed: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x01000193;
	for (let i = 0; i < seed.length; i += 1) {
		const c = seed.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 16777619) >>> 0;
		h2 = Math.imul(h2 + c, 2246822519) >>> 0;
	}
	const hex = (n: number) => n.toString(16).padStart(8, '0');
	const raw = `${hex(h1)}${hex(h2)}${hex(h1 ^ h2)}${hex((h1 + h2) >>> 0)}`;
	return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-8${raw.slice(
		17,
		20
	)}-${raw.slice(20, 32)}`;
}
