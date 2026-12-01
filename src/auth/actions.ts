import * as vscode from 'vscode';
import { ERR_LOGIN_EXPIRED, WereadError } from '../api/http';
import { loginByQr } from './login';
import { DEFAULT_UA, SessionStore } from './session';

/** 登录态过期（cookie 失效、自动续期也失败）的唯一判据 */
export function isLoginExpired(err: unknown): boolean {
	return err instanceof WereadError && err.code === ERR_LOGIN_EXPIRED;
}

export type LoginMethod = 'qr' | 'paste' | 'clear';

export interface LoginOptions {
	session: SessionStore;
	/** 验证凭据是否真的能用（一般是 getShelf） */
	verify: () => Promise<unknown>;
	log: (msg: string) => void;
	/** 显示在 QuickPick 标题上，说明「为什么现在要你登录」 */
	reason?: string;
}

/** 扫码登录：开一个浏览器窗口，用户扫码后把 cookie 收进 SecretStorage */
export async function loginByScan(session: SessionStore, log: (msg: string) => void): Promise<boolean> {
	const creds = await loginByQr(log);
	if (!creds) {
		return false;
	}
	await session.set(creds);
	return true;
}

/** 粘贴 cookie 登录：存进去之前先验一次，坏 cookie 不留在库里 */
export async function loginByPaste(
	session: SessionStore,
	verify: () => Promise<unknown>
): Promise<boolean> {
	const input = await vscode.window.showInputBox({
		title: '粘贴微信读书 Cookie',
		prompt: 'F12 → Application → Cookies → weread.qq.com，整行复制（需包含 wr_vid 与 wr_skey）',
		ignoreFocusOut: true,
		placeHolder: 'wr_vid=...; wr_skey=...; wr_rt=...',
		validateInput: (value) => {
			if (!value.trim()) {
				return undefined;
			}
			try {
				session.normalizeCookieString(value);
				return undefined;
			} catch (err) {
				return err instanceof Error ? err.message : String(err);
			}
		},
	});
	if (!input) {
		return false;
	}
	const normalized = session.normalizeCookieString(input);
	await session.set({ cookie: normalized.cookie, ua: DEFAULT_UA, savedAt: Date.now() });
	try {
		await verify();
	} catch (err) {
		// 存进去的是一套坏 cookie，留着只会让后面每一步都再失败一次
		await session.clear();
		throw new Error(`Cookie 验证失败：${err instanceof Error ? err.message : String(err)}`);
	}
	return true;
}

/**
 * 统一的登录入口：让用户选登录方式，成功后直接返回 true。
 * 侧边栏的登录卡片、命令面板、「登录失效」弹窗都走这里，行为一致。
 */
export async function ensureLogin(opts: LoginOptions): Promise<boolean> {
	const { session, verify, log, reason } = opts;
	const saved = await session.get();
	const items: Array<vscode.QuickPickItem & { method: LoginMethod }> = [
		{
			label: '$(device-camera) 扫码登录',
			description: '打开浏览器用微信扫码，登录后自动保存',
			method: 'qr',
		},
		{
			label: '$(clippy) 粘贴 Cookie',
			description: '已经在浏览器里登录着，直接复制那一行 cookie',
			method: 'paste',
		},
	];
	if (saved) {
		items.push({
			label: '$(trash) 清除当前登录态',
			description: saved.savedAt ? `保存于 ${stamp(saved.savedAt)}` : '删掉已保存的 cookie',
			method: 'clear',
		});
	}

	const picked = await vscode.window.showQuickPick(items, {
		title: reason ?? '登录微信读书',
		placeHolder: saved ? '当前登录态不可用，换一种方式登录' : '选择登录方式',
		ignoreFocusOut: true,
	});
	if (!picked) {
		return false;
	}

	try {
		if (picked.method === 'clear') {
			await session.clear();
			log('[login] 已清除本地登录态');
			vscode.window.showInformationMessage('已清除本地登录态，请重新登录。');
			return false;
		}
		if (picked.method === 'paste') {
			const ok = await loginByPaste(session, verify);
			if (ok) {
				vscode.window.showInformationMessage('Cookie 有效，已保存并重新登录。');
			}
			return ok;
		}
		const ok = await loginByScan(session, log);
		if (!ok) {
			return false;
		}
		// 扫码拿到的 cookie 也要验一次，避免「看起来登录成功、其实还是过期」
		try {
			await verify();
		} catch (err) {
			log(`[login] 扫码后验证失败: ${String(err)}`);
			throw new Error(`登录后仍然拿不到书架：${err instanceof Error ? err.message : String(err)}`);
		}
		vscode.window.showInformationMessage('微信读书登录成功。');
		return true;
	} catch (err) {
		vscode.window.showErrorMessage(`登录失败：${err instanceof Error ? err.message : String(err)}`);
		log(`[login] 失败: ${String(err)}`);
		return false;
	}
}

function stamp(ms: number): string {
	const d = new Date(ms);
	if (Number.isNaN(d.getTime())) {
		return '未知时间';
	}
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
		d.getMinutes()
	)}`;
}
