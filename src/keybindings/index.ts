import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface WeReadAction {
	command: string;
	title: string;
	/** 插件默认绑定的组合键，仅用于展示 */
	defaultKey: string;
	hint: string;
}

/** 所有值得绑快捷键的动作。defaultKey 必须和 package.json 里的 keybindings 保持一致 */
export const ACTIONS: WeReadAction[] = [
	{ command: 'weread.nextPage', title: '下一页', defaultKey: 'alt+]', hint: '读到页尾会自动跳下一章' },
	{ command: 'weread.prevPage', title: '上一页', defaultKey: 'alt+[', hint: '页首会自动回上一章' },
	{ command: 'weread.nextChapter', title: '下一章', defaultKey: 'shift+alt+]', hint: '跳过整章' },
	{ command: 'weread.prevChapter', title: '上一章', defaultKey: 'shift+alt+[', hint: '' },
	{ command: 'weread.toggleReading', title: '继续 / 停止阅读', defaultKey: 'shift+alt+r', hint: '一键开关状态栏阅读' },
	{ command: 'weread.openLocal', title: '打开本地文件阅读', defaultKey: 'shift+alt+o', hint: '' },
	{ command: 'weread.exportCachedBook', title: '导出当前书', defaultKey: 'shift+alt+e', hint: '' },
	{ command: 'weread.cacheBook', title: '缓存当前书', defaultKey: '', hint: '整本缓存比较慢，一般不需要绑快捷键' },
	{ command: 'weread.login', title: '登录 / 重新登录', defaultKey: '', hint: '登录态失效时用，一般不需要绑快捷键' },
];

const MODIFIERS = new Set(['ctrl', 'alt', 'shift', 'cmd', 'win', 'meta']);

/**
 * 用户 keybindings.json 的位置。
 * 不同发行版目录名不一样，按 appName 映射；PORTABLE 模式另算。
 */
export function keybindingsPath(): string | undefined {
	const folder = appFolder(vscode.env.appName);
	const home = os.homedir();
	let base: string;
	if (process.platform === 'win32') {
		base = process.env.VSCODE_PORTABLE
			? path.join(process.env.VSCODE_PORTABLE, 'user-data', 'User')
			: path.join(process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), folder, 'User');
	} else if (process.platform === 'darwin') {
		base = process.env.VSCODE_PORTABLE
			? path.join(process.env.VSCODE_PORTABLE, 'user-data', 'User')
			: path.join(home, 'Library', 'Application Support', folder, 'User');
	} else {
		base = process.env.VSCODE_PORTABLE
			? path.join(process.env.VSCODE_PORTABLE, 'user-data', 'User')
			: path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), folder, 'User');
	}
	return path.join(base, 'keybindings.json');
}

function appFolder(appName: string): string {
	const name = appName.toLowerCase();
	if (name.includes('insiders')) {
		return 'Code - Insiders';
	}
	if (name.includes('codium')) {
		return 'VSCodium';
	}
	if (name.includes('cursor')) {
		return 'Cursor';
	}
	if (name.includes('windsurf')) {
		return 'WindSurf';
	}
	if (name.includes('trae')) {
		return 'Trae';
	}
	return 'Code';
}

interface BindingEntry {
	command?: string;
	key?: string;
	when?: string;
	/** 在原文里的区间，改的时候直接替换这一段，注释不会丢 */
	start: number;
	end: number;
}

/**
 * 扫 keybindings.json 里的顶层对象区间。
 * 只为了「精确替换某一条」——整体 JSON.parse 再序列化会把用户的注释全抹掉。
 */
function scan(src: string): { objects: BindingEntry[]; arrayStart: number } {
	const objects: BindingEntry[] = [];
	let arrayStart = -1;
	let depth = 0;
	let objStart = -1;
	let i = 0;

	while (i < src.length) {
		const c = src[i];
		if (c === '"') {
			i = skipString(src, i);
			continue;
		}
		if (c === '/' && src[i + 1] === '/') {
			while (i < src.length && src[i] !== '\n') {
				i += 1;
			}
			continue;
		}
		if (c === '/' && src[i + 1] === '*') {
			i += 2;
			while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
				i += 1;
			}
			i += 2;
			continue;
		}
		if (c === '[') {
			if (depth === 0 && arrayStart < 0) {
				arrayStart = i;
			}
			depth += 1;
			i += 1;
			continue;
		}
		if (c === ']') {
			depth -= 1;
			i += 1;
			continue;
		}
		if (c === '{') {
			objStart = i;
			i += 1;
			continue;
		}
		if (c === '}') {
			if (objStart >= 0) {
				const body = src.slice(objStart, i + 1);
				const command = /"command"\s*:\s*"([^"]*)"/.exec(body)?.[1];
				const key = /"key"\s*:\s*"([^"]*)"/.exec(body)?.[1];
				const when = /"when"\s*:\s*"([^"]*)"/.exec(body)?.[1];
				objects.push({ command, key, when, start: objStart, end: i + 1 });
				objStart = -1;
			}
			i += 1;
			continue;
		}
		i += 1;
	}
	return { objects, arrayStart };
}

function skipString(src: string, start: number): number {
	let i = start + 1;
	while (i < src.length) {
		if (src[i] === '\\') {
			i += 2;
			continue;
		}
		if (src[i] === '"') {
			return i + 1;
		}
		i += 1;
	}
	return i;
}

function readText(file: string): string {
	try {
		return fs.readFileSync(file, 'utf-8');
	} catch {
		return '';
	}
}

/** 读出所有 weread 相关的自定义绑定 */
export function readBindings(file = keybindingsPath()): BindingEntry[] {
	if (!file) {
		return [];
	}
	const src = readText(file);
	if (!src.trim()) {
		return [];
	}
	return scan(src).objects.filter((o) => typeof o.command === 'string');
}

export function currentKeyOf(command: string, file = keybindingsPath()): string | undefined {
	return readBindings(file).find((b) => b.command === command)?.key;
}

/**
 * 找到与 arrayStart 处 `[` 配对的 `]` 下标。
 * 中间的字符串和注释要跳过，否则 `when` 里的方括号会算错。
 */
function findArrayEnd(src: string, arrayStart: number): number {
	let depth = 0;
	let i = arrayStart;
	while (i < src.length) {
		const c = src[i];
		if (c === '"') {
			i = skipString(src, i);
			continue;
		}
		if (c === '/' && src[i + 1] === '/') {
			while (i < src.length && src[i] !== '\n') {
				i += 1;
			}
			continue;
		}
		if (c === '/' && src[i + 1] === '*') {
			i += 2;
			while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
				i += 1;
			}
			i += 2;
			continue;
		}
		if (c === '[') {
			depth += 1;
		} else if (c === ']') {
			depth -= 1;
			if (depth === 0) {
				return i;
			}
		}
		i += 1;
	}
	return -1;
}

/**
 * 写入一条绑定。
 * - 已有同 command 的条目 → 只改它的 "key"，其余字段（when、args）原样保留
 * - 没有 → 追加到数组末尾。keybindings.json 里**后面的规则优先级更高**，
 *   追加而不是插到开头，才能让用户刚设的键真的盖住别的绑定。
 */
export function setBinding(
	command: string,
	key: string,
	when?: string,
	target?: string
): { file: string; created: boolean } {
	const file = target ?? keybindingsPath();
	if (!file) {
		throw new Error('找不到 keybindings.json 的位置');
	}
	let src = readText(file);
	if (!src.trim()) {
		src = '// 把自定义快捷键放在这里\n[\n]\n';
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });

	const { objects, arrayStart } = scan(src);
	const existing = objects.find((o) => o.command === command);

	if (existing) {
		const body = src.slice(existing.start, existing.end);
		const keyed = /"key"\s*:\s*"[^"]*"/.exec(body);
		if (keyed) {
			const offset = existing.start + keyed.index;
			src = `${src.slice(0, offset)}"key": "${key}"${src.slice(offset + keyed[0].length)}`;
		} else {
			const next = `{ "key": "${key}", "command": "${command}"${when ? `, "when": "${when}"` : ''} }`;
			src = src.slice(0, existing.start) + next + src.slice(existing.end);
		}
		fs.writeFileSync(file, src, 'utf-8');
		return { file, created: false };
	}

	const entry = `{ "key": "${key}", "command": "${command}"${when ? `, "when": "${when}"` : ''} }`;
	const close = arrayStart >= 0 ? findArrayEnd(src, arrayStart) : -1;
	if (close < 0) {
		// 文件里连一个合法的数组都没有（被注释掉之类），重写成最小可用结构
		const rebuilt = `${src.replace(/\s*$/, '\n')}[\n\t${entry}\n]\n`;
		fs.writeFileSync(file, rebuilt, 'utf-8');
		return { file, created: true };
	}

	// 挂在最后一个条目后面：数组里已有尾随注释时也不会把逗号插进注释里
	const lastObj = objects.filter((o) => o.start > arrayStart && o.end < close).pop();
	if (lastObj) {
		let at = lastObj.end;
		let comma = true;
		let i = at;
		while (i < src.length && /\s/.test(src[i])) {
			i += 1;
		}
		if (src[i] === ',') {
			at = i + 1;
			comma = false;
		}
		src = `${src.slice(0, at)}${comma ? ',' : ''}\n\t${entry}${src.slice(at)}`;
	} else {
		src = `${src.slice(0, arrayStart + 1)}\n\t${entry}${src.slice(arrayStart + 1)}`;
	}
	fs.writeFileSync(file, src, 'utf-8');
	return { file, created: true };
}

/** 删掉某条自定义绑定（默认绑定在 package.json 里，删掉就等于恢复默认） */
export function clearBinding(command: string, target?: string): boolean {
	const file = target ?? keybindingsPath();
	if (!file) {
		return false;
	}
	let src = readText(file);
	const targets = scan(src)
		.objects.filter((o) => o.command === command)
		.sort((a, b) => b.start - a.start);
	if (!targets.length) {
		return false;
	}
	for (const target of targets) {
		src = removeRange(src, target.start, target.end);
	}
	fs.writeFileSync(file, src, 'utf-8');
	return true;
}

function removeRange(src: string, start: number, end: number): string {
	let s = start;
	let e = end;
	let i = e;
	while (i < src.length && /\s/.test(src[i])) {
		i += 1;
	}
	if (src[i] === ',') {
		e = i + 1;
	} else {
		let j = s - 1;
		while (j >= 0 && /\s/.test(src[j])) {
			j -= 1;
		}
		if (src[j] === ',') {
			s = j;
		}
	}
	return src.slice(0, s) + src.slice(e);
}

/** 把用户输入规范成 VS Code 的写法：Ctrl+Alt+N → ctrl+alt+n */
export function normalizeKey(input: string): string {
	const parts = input
		.split('+')
		.map((p) => p.trim().toLowerCase())
		.filter(Boolean);
	if (!parts.length) {
		throw new Error('快捷键不能为空');
	}
	const key = parts[parts.length - 1];
	const mods = parts.slice(0, -1);
	for (const mod of mods) {
		if (!MODIFIERS.has(mod)) {
			throw new Error(`「${mod}」不是修饰键，只能是 ctrl / alt / shift / cmd`);
		}
	}
	const normalizedMods = mods.map((m) => (m === 'meta' || m === 'win' ? 'cmd' : m));
	const order = ['ctrl', 'shift', 'alt', 'cmd'];
	const sorted = order.filter((m) => normalizedMods.includes(m));
	if (!sorted.length && !/^(f\d{1,2}|escape|enter|space|tab|backspace|delete|home|end|pageup|pagedown|up|down|left|right)$/.test(key)) {
		throw new Error('普通字符必须搭配至少一个修饰键（例如 alt+]）');
	}
	return [...sorted, key].join('+');
}

export function keyLabel(key: string): string {
	if (!key) {
		return '（未绑定）';
	}
	return key
		.split('+')
		.map((p) => {
			const map: Record<string, string> = { ctrl: 'Ctrl', alt: 'Alt', shift: 'Shift', cmd: 'Cmd' };
			return map[p] ?? p.toUpperCase();
		})
		.join('+');
}

/** 交互式管理：选择动作 → 输入新键 / 清除 / 跳去官方编辑器 */
export async function manageKeybindings(): Promise<void> {
	const file = keybindingsPath();
	const bindings = readBindings(file);
	const keyOf = (command: string) =>
		bindings.find((b) => b.command === command)?.key ??
		ACTIONS.find((a) => a.command === command)?.defaultKey ??
		'';

	const picked = await vscode.window.showQuickPick(
		ACTIONS.map((action) => {
			const isCustom = bindings.some((b) => b.command === action.command);
			const key = keyOf(action.command);
			return {
				label: action.title,
				description: keyLabel(key) + (isCustom ? '（自定义）' : ''),
				detail: action.hint || action.command,
				action,
			};
		}),
		{ title: '微信读书 · 快捷键设置', placeHolder: '选一个动作来改快捷键' }
	);
	if (!picked) {
		return;
	}
	const action = picked.action;

	const choice = await vscode.window.showQuickPick(
		[
			{
				label: '$(keyboard) 设置快捷键',
				description: `当前 ${keyLabel(keyOf(action.command))}`,
				value: 'set',
			},
			{
				label: '$(circle-slash) 清除自定义绑定',
				description: '清除后回到插件默认值',
				value: 'clear',
			},
			{
				label: '$(json) 打开 keybindings.json',
				description: '手动编辑，支持 when 等高级写法',
				value: 'file',
			},
			{
				label: '$(settings-gear) 打开 VS Code 快捷键编辑器',
				description: '按命令名搜索，可视化改键',
				value: 'ui',
			},
		],
		{ title: action.title, placeHolder: '要做什么？' }
	);
	if (!choice) {
		return;
	}

	if (choice.value === 'set') {
		const input = await vscode.window.showInputBox({
			title: `给「${action.title}」设置快捷键`,
			prompt: '直接输入组合键，例如 alt+]、ctrl+alt+n、shift+f6；Esc 取消',
			value: action.defaultKey,
			ignoreFocusOut: true,
			validateInput: (value) => {
				try {
					normalizeKey(value);
					return undefined;
				} catch (err) {
					return err instanceof Error ? err.message : String(err);
				}
			},
		});
		if (!input) {
			return;
		}
		const key = normalizeKey(input);
		const conflict = ACTIONS.find(
			(a) => a.command !== action.command && keyOf(a.command) === key
		);
		if (conflict) {
			const go = await vscode.window.showWarningMessage(
				`${keyLabel(key)} 已经绑给「${conflict.title}」了，还要继续吗？（后设置的那条生效）`,
				'继续',
				'取消'
			);
			if (go !== '继续') {
				return;
			}
		}
		try {
			const result = setBinding(action.command, key);
			const open = await vscode.window.showInformationMessage(
				`「${action.title}」已绑定 ${keyLabel(key)}，立即生效。`,
				'查看文件'
			);
			if (open === '查看文件') {
				await vscode.window.showTextDocument(vscode.Uri.file(result.file));
			}
		} catch (err) {
			vscode.window.showErrorMessage(
				`写入快捷键失败：${err instanceof Error ? err.message : String(err)}`
			);
		}
		return;
	}

	if (choice.value === 'clear') {
		if (clearBinding(action.command)) {
			vscode.window.showInformationMessage(
				`已清除「${action.title}」的自定义绑定，恢复为 ${keyLabel(action.defaultKey)}。`
			);
		} else {
			vscode.window.showInformationMessage(
				`「${action.title}」没有自定义绑定，当前用插件默认值 ${keyLabel(action.defaultKey)}。`
			);
		}
		return;
	}

	if (choice.value === 'file') {
		if (file && fs.existsSync(file)) {
			await vscode.window.showTextDocument(vscode.Uri.file(file));
		} else {
			await vscode.commands.executeCommand('workbench.action.openGlobalKeybindingsFile');
		}
		return;
	}

	await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', action.command);
}
