import * as vscode from 'vscode';
import { DEFAULT_UA } from './session';
import type { Creds } from '../api/types';

/**
 * 扫码登录：用本地 Chrome/Edge 打开微信读书网页版，用户扫码后直接把 cookie 收下来。
 *
 * 合规上和你自己在浏览器里登录完全一样（登录的是自己的账号，读的是自己有权限的内容），
 * 区别只是插件自动帮你把 cookie 存进 SecretStorage，省掉手抄。
 */
export async function loginByQr(log: (msg: string) => void): Promise<Creds | undefined> {
	let playwright: any;
	try {
		playwright = require('playwright-core');
	} catch {
		throw new Error('缺少 playwright-core，请先 npm install。可以先用手动粘贴 Cookie 登录。');
	}

	const channels = ['chrome', 'msedge', undefined];
	let browser: any;
	const errors: string[] = [];
	for (const channel of channels) {
		try {
			browser = await playwright.chromium.launch({ channel, headless: false });
			log(`[login] 使用 ${channel ?? 'bundled'} 打开登录页`);
			break;
		} catch (err) {
			errors.push(`${channel ?? 'bundled'}: ${String(err).split('\n')[0]}`);
		}
	}
	if (!browser) {
		throw new Error(`没有可用的浏览器内核：\n${errors.join('\n')}`);
	}

	const ctx = await browser.newContext({ userAgent: DEFAULT_UA, locale: 'zh-CN' });
	const page = await ctx.newPage();
	await page.goto('https://weread.qq.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });

	void vscode.window.showInformationMessage(
		'已打开浏览器窗口，请用微信扫码登录微信读书。登录成功后窗口会自动关闭。'
	);

	try {
		const deadline = Date.now() + 180_000;
		while (Date.now() < deadline) {
			await page.waitForTimeout(2000);
			const cookies: any[] = await ctx.cookies('https://weread.qq.com');
			const jar = new Map(cookies.map((c) => [c.name, c.value]));
			if (jar.get('wr_vid') && jar.get('wr_skey')) {
				// 会话初始化会再下发一批 cookie，等一拍再收
				await page.waitForTimeout(3000);
				const settled: any[] = await ctx.cookies('https://weread.qq.com');
				const finalJar = new Map(settled.map((c) => [c.name, c.value]));
				const cookie = [...finalJar.entries()]
					.filter(([, v]) => v)
					.map(([k, v]) => `${k}=${v}`)
					.join('; ');
				log('[login] 扫码成功，已取得 wr_skey');
				return { cookie, ua: DEFAULT_UA, savedAt: Date.now() };
			}
			if (page.isClosed()) {
				throw new Error('登录窗口被关闭，已取消。');
			}
		}
		throw new Error('等待扫码超时（180 秒）。');
	} finally {
		await browser.close().catch(() => undefined);
	}
}
