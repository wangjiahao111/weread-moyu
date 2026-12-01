import * as crypto from 'crypto';

/**
 * 把 bookId / chapterUid 编码成网页阅读器使用的 ID。
 *
 * 规则（已用公开的两个测试向量验证）：
 *   encode(573976) === 'b2632d7058c218b269e80c0'
 *   encode(13)     === 'c51323901dc51ce410c121b'
 *
 * 结构：md5 前 3 位 + kind + '2' + md5 后 2 位 + 载荷 + （不足 20 位用 md5 前段补齐）+ md5 前 3 位校验
 * 载荷：纯数字每 9 位一组转十六进制，每组前加 2 位长度；非纯数字按码点转十六进制整体作一块。
 */
export function encodeWeReadId(value: string | number): string {
	const raw = String(value);
	const digest = md5(raw);
	const kind = /^[0-9]+$/.test(raw) ? '3' : '4';

	let block = '';
	if (kind === '3') {
		for (let i = 0; i < raw.length; i += 9) {
			const chunk = raw.slice(i, i + 9);
			const hex = parseInt(chunk, 10).toString(16);
			block += hexLength(hex.length) + hex;
		}
	} else {
		let hex = '';
		for (const ch of raw) {
			hex += ch.codePointAt(0)!.toString(16);
		}
		block += hexLength(hex.length) + hex;
	}

	let body = digest.slice(0, 3) + kind + '2' + digest.slice(-2) + block;
	if (body.length < 20) {
		body += digest.slice(0, 20 - body.length);
	}
	return body + md5(body).slice(0, 3);
}

/** 网页阅读器地址：/web/reader/{book}k{chapter}，不带章即从上次进度开始 */
export function readerUrl(bookId: string, chapterUid?: number): string {
	const book = encodeWeReadId(bookId);
	const suffix = chapterUid ? `k${encodeWeReadId(chapterUid)}` : '';
	return `https://weread.qq.com/web/reader/${book}${suffix}`;
}

function md5(input: string): string {
	return crypto.createHash('md5').update(input, 'utf8').digest('hex');
}

function hexLength(n: number): string {
	return n.toString(16).padStart(2, '0');
}
