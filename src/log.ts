import * as vscode from 'vscode';

let channel: vscode.OutputChannel | undefined;

export function createLogger(): vscode.OutputChannel {
	channel = vscode.window.createOutputChannel('微信读书');
	return channel;
}

/**
 * 同时写 Output 面板和扩展宿主控制台（F5 调试时的「调试控制台」），
 * 后者可以直接全选复制发给别人看。
 */
export function log(msg: string): void {
	const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
	channel?.appendLine(line);
	// eslint-disable-next-line no-console
	console.log(`[weread] ${msg}`);
}

export function logBlock(title: string, data: unknown): void {
	log(`—— ${title} ——`);
	const text = typeof data === 'string' ? data : JSON.stringify(data, null, 1);
	for (const line of text.split('\n')) {
		log(`   ${line}`);
	}
}

export function showLog(): void {
	channel?.show(true);
}
