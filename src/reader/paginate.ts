/**
 * 正文规整与分页。
 *
 * 微信读书的正文是一字一个 span、absolute 定位渲染出来的，innerText 会拆成大量
 * 单字行甚至夹杂零宽字符，直接分词会读起来断断续续，所以先修补行、再去分页。
 */

const ZERO_WIDTH = /[\u200b\u200c\u200d\u2060\ufeff]/g;

export function normalizeText(raw: string): string {
	let text = raw.replace(/\r\n?/g, '\n').replace(ZERO_WIDTH, '');
	const lines = text
		.split('\n')
		.map((line) => line.replace(/\s+$/g, '').replace(/^\s+/g, ''))
		.filter((line) => line.length > 0);

	const merged: string[] = [];
	for (const line of lines) {
		const prev = merged[merged.length - 1];
		// 逐字渲染会产生 1~2 字的碎片行，粘回上一段
		if (prev !== undefined && line.length <= 2) {
			merged[merged.length - 1] = prev + line;
			continue;
		}
		merged.push(line);
	}
	return merged.join('\n');
}

/** 状态栏只能单行显示，段落先摊平成一行 */
export function flatten(text: string): string {
	return text
		.replace(/\n+/g, ' ')
		.replace(/\s{2,}/g, ' ')
		.trim();
}

export function paginate(text: string, pageSize: number): string[] {
	const flat = flatten(text);
	if (!flat) {
		return [];
	}
	const size = Math.max(20, Math.floor(pageSize));
	const strong = '。！？…；!?;';
	const weak = '，、：,';
	const pages: string[] = [];
	let cursor = 0;

	while (cursor < flat.length) {
		let end = Math.min(flat.length, cursor + size);
		if (end < flat.length) {
			const floor = cursor + Math.max(12, Math.floor(size * 0.6));
			const windowText = flat.slice(floor, end);
			let cut = -1;
			for (let i = windowText.length - 1; i >= 0; i--) {
				if (strong.includes(windowText[i])) {
					cut = i;
					break;
				}
			}
			if (cut < 0) {
				for (let i = windowText.length - 1; i >= 0; i--) {
					if (weak.includes(windowText[i])) {
						cut = i;
						break;
					}
				}
			}
			if (cut >= 0) {
				end = floor + cut + 1;
			}
		}
		const page = flat.slice(cursor, end).trim();
		if (page) {
			pages.push(page);
		}
		cursor = end;
	}
	return pages;
}

/** 章节标题里常见的空白与序号噪音，用于目录匹配 */
export function normalizeTitle(title: string): string {
	return title.replace(/\s+/g, '').replace(/^第[0-9一二三四五六七八九十百]+[章节篇]\s*/, (m) => '');
}
