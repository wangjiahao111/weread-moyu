import * as vscode from 'vscode';
import { parseCookie, stringifyCookie } from '../api/http';
import type { Creds } from '../api/types';

const SECRET_KEY = 'weread.creds';

export const DEFAULT_UA =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * 凭据存储。cookie 等价于账号密码，只进 SecretStorage。
 * cookie 与 UA 绑定，因此 ua 一起存，登录时用什么 UA 后续就一直用什么。
 */
export class SessionStore {
	constructor(private readonly secrets: vscode.SecretStorage) {}

	async get(): Promise<Creds | undefined> {
		const raw = await this.secrets.get(SECRET_KEY);
		if (!raw) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(raw) as Creds;
			if (!parsed?.cookie) {
				return undefined;
			}
			return { cookie: parsed.cookie, ua: parsed.ua || DEFAULT_UA, savedAt: parsed.savedAt ?? 0 };
		} catch {
			return undefined;
		}
	}

	async set(creds: Creds): Promise<void> {
		await this.secrets.store(SECRET_KEY, JSON.stringify(creds));
	}

	async clear(): Promise<void> {
		await this.secrets.delete(SECRET_KEY);
	}

	/** 从浏览器复制来的 Cookie 串里补齐必要项 */
	normalizeCookieString(input: string): { cookie: string; vid: string } {
		const cleaned = input
			.replace(/^cookie:\s*/i, '')
			.replace(/\r?\n/g, ' ')
			.trim();
		const jar = parseCookie(cleaned);
		const vid = jar['wr_vid'];
		const skey = jar['wr_skey'];
		if (!vid || !skey) {
			throw new Error(
				'Cookie 不完整：至少需要 wr_vid 和 wr_skey。请在 F12 → Application → Cookies → weread.qq.com 里复制整行（注意 wr_skey 是 httpOnly，document.cookie 拿不到）。'
			);
		}
		return { cookie: stringifyCookie(jar), vid };
	}
}
