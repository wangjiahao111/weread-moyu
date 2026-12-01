import type { Creds } from './types';

const BASE = 'https://weread.qq.com';

export const ERR_LOGIN_EXPIRED = -2012;

export class WereadError extends Error {
	constructor(message: string, readonly code?: number) {
		super(message);
		this.name = 'WereadError';
	}
}

export interface CredsStore {
	get(): Promise<Creds | undefined>;
	set(creds: Creds): Promise<void>;
}

export interface RequestOptions {
	method?: 'GET' | 'POST';
	query?: Record<string, string | number | undefined>;
	body?: unknown;
	/** 跳过后台静默续期，用于续期自身 */
	noRenew?: boolean;
}

/**
 * 微信读书网页版同源接口客户端。
 *
 * 两条硬性约束：
 * 1. 只能用 weread.qq.com 的同源路径 /web/**，i.weread.qq.com 不认 web 登录态（wr_skey 只发主域）。
 * 2. cookie 与 UA 绑定，UA 必须和登录时完全一致。
 */
export class WereadHttp {
	private renewing: Promise<boolean> | undefined;

	constructor(
		private readonly store: CredsStore,
		private readonly log: (msg: string) => void
	) {}

	async request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
		const first = await this.send<T>(path, opts);
		if (first.ok) {
			return first.value;
		}
		if (first.expired && !opts.noRenew) {
			const renewed = await this.renew();
			if (renewed) {
				const second = await this.send<T>(path, opts);
				if (second.ok) {
					return second.value;
				}
				if (second.expired) {
					throw new WereadError('登录态已失效，请重新登录微信读书。', ERR_LOGIN_EXPIRED);
				}
				throw new WereadError(second.error, second.code);
			}
			throw new WereadError('登录态已失效，自动续期失败，请重新登录微信读书。', ERR_LOGIN_EXPIRED);
		}
		throw new WereadError(first.error, first.code);
	}

	get<T>(path: string, query?: RequestOptions['query']): Promise<T> {
		return this.request<T>(path, { method: 'GET', query });
	}

	/** 通用续期：成功返回是否真的拿到了新 wr_skey */
	async renew(): Promise<boolean> {
		if (!this.renewing) {
			this.renewing = this.doRenew().finally(() => {
				this.renewing = undefined;
			});
		}
		return this.renewing;
	}

	private async doRenew(): Promise<boolean> {
		const creds = await this.store.get();
		if (!creds) {
			return false;
		}
		try {
			const res = await fetch(`${BASE}/web/login/renewal`, {
				method: 'POST',
				headers: {
					...baseHeaders(creds),
					'content-type': 'application/json',
				},
				body: JSON.stringify({ rq: '%2Fweb%2Fbook%2Fread', ql: false }),
			});
			const setCookies = readSetCookies(res);
			const jar = parseCookie(creds.cookie);
			let touched = false;
			for (const raw of setCookies) {
				const [pair] = raw.split(';');
				const idx = pair.indexOf('=');
				if (idx <= 0) {
					continue;
				}
				const name = pair.slice(0, idx).trim();
				const value = pair.slice(idx + 1).trim();
				if (!value) {
					continue;
				}
				jar[name] = value;
				touched = true;
			}
			if (!touched || !jar['wr_skey']) {
				this.log('[renew] 续期响应里没拿到新 cookie');
				return false;
			}
			const next: Creds = {
				cookie: stringifyCookie(jar),
				ua: creds.ua,
				savedAt: Date.now(),
			};
			await this.store.set(next);
			this.log('[renew] wr_skey 续期成功');
			return true;
		} catch (err) {
			this.log(`[renew] 续期异常: ${String(err)}`);
			return false;
		}
	}

	private async send<T>(
		path: string,
		opts: RequestOptions
	): Promise<
		| { ok: true; value: T }
		| { ok: false; expired: boolean; error: string; code?: number }
	> {
		const creds = await this.store.get();
		if (!creds) {
			return { ok: false, expired: true, error: '未登录' };
		}

		const url = new URL(BASE + path);
		for (const [k, v] of Object.entries(opts.query ?? {})) {
			if (v !== undefined && v !== null && v !== '') {
				url.searchParams.set(k, String(v));
			}
		}

		const init: RequestInit = {
			method: opts.method ?? 'GET',
			headers: baseHeaders(creds),
		};
		if (opts.body !== undefined) {
			init.body = JSON.stringify(opts.body);
			(init.headers as Record<string, string>)['content-type'] = 'application/json;charset=UTF-8';
		}

		let res: Response;
		try {
			res = await fetch(url.toString(), init);
		} catch (err) {
			return { ok: false, expired: false, error: `网络请求失败: ${String(err)}` };
		}

		if (res.status === 401 || res.status === 403) {
			return { ok: false, expired: true, error: `HTTP ${res.status}` };
		}

		const text = await res.text();
		let json: any;
		try {
			json = text ? JSON.parse(text) : {};
		} catch {
			return {
				ok: false,
				expired: false,
				error: `响应不是 JSON（HTTP ${res.status}）: ${text.slice(0, 200)}`,
			};
		}

		const code = pickCode(json);
		if (code === ERR_LOGIN_EXPIRED || code === -2041 || code === -2010) {
			return { ok: false, expired: true, error: json.errMsg ?? json.errmsg ?? `errcode ${code}`, code };
		}
		if (code !== undefined && code !== 0 && code !== 1) {
			return { ok: false, expired: false, error: json.errMsg ?? json.errmsg ?? `errcode ${code}`, code };
		}
		if (!res.ok) {
			return { ok: false, expired: false, error: `HTTP ${res.status}` };
		}
		return { ok: true, value: json as T };
	}
}

function baseHeaders(creds: Creds): Record<string, string> {
	return {
		cookie: creds.cookie,
		'user-agent': creds.ua,
		referer: `${BASE}/`,
		accept: 'application/json, text/plain, */*',
		'accept-language': 'zh-CN,zh;q=0.9',
	};
}

function pickCode(json: any): number | undefined {
	const raw = json?.errcode ?? json?.errCode ?? json?.err_code;
	if (raw === undefined || raw === null) {
		return undefined;
	}
	const n = Number(raw);
	return Number.isFinite(n) ? n : undefined;
}

export function readSetCookies(res: Response): string[] {
	const headers = res.headers as any;
	if (typeof headers.getSetCookie === 'function') {
		return headers.getSetCookie();
	}
	if (typeof headers.raw === 'function') {
		return headers.raw()['set-cookie'] ?? [];
	}
	const single = headers.get?.('set-cookie');
	return single ? [single] : [];
}

export function parseCookie(cookie: string): Record<string, string> {
	const jar: Record<string, string> = {};
	for (const part of cookie.split(';')) {
		const idx = part.indexOf('=');
		if (idx <= 0) {
			continue;
		}
		jar[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
	}
	return jar;
}

export function stringifyCookie(jar: Record<string, string>): string {
	return Object.entries(jar)
		.filter(([, v]) => v !== undefined && v !== null && v !== '')
		.map(([k, v]) => `${k}=${v}`)
		.join('; ');
}
