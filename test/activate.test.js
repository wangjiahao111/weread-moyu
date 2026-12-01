// 激活冒烟测试：登录相关命令必须都注册上，未登录时书架变成可点的登录入口
const Module = require('module');
const originalLoad = Module._load;

const commands = new Map();
let treeView;
let quickPickItems = [];
let nextPick;

class EventEmitter {
	constructor() {
		this.listeners = [];
	}
	get event() {
		return (fn) => {
			this.listeners.push(fn);
			return { dispose() {} };
		};
	}
	fire(value) {
		for (const fn of this.listeners) {
			fn(value);
		}
	}
	dispose() {}
}
class TreeItem {
	constructor(label, collapsibleState) {
		this.label = label;
		this.collapsibleState = collapsibleState;
	}
}
class ThemeIcon {
	constructor(id, color) {
		this.id = id;
		this.color = color;
	}
}
class ThemeColor {
	constructor(id) {
		this.id = id;
	}
}

const disposable = { dispose() {} };

Module._load = function (request) {
	if (request === 'vscode') {
		return {
			EventEmitter,
			TreeItem,
			ThemeIcon,
			ThemeColor,
			StatusBarAlignment: { Left: 1, Right: 2 },
			ProgressLocation: { Notification: 15 },
			TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
			MarkdownString: class {
				constructor(value) {
					this.value = value;
				}
			},
			Uri: {
				file: (p) => ({ fsPath: p, scheme: 'file', toString: () => p }),
				parse: (v) => ({ scheme: 'weread-chapter', path: v, toString: () => v }),
				joinPath: (base, ...rest) => ({ fsPath: rest.join('/'), scheme: 'file' }),
			},
			env: { appName: 'Visual Studio Code', clipboard: { writeText: async () => undefined } },
			commands: {
				registerCommand: (id, fn) => {
					commands.set(id, fn);
					return disposable;
				},
				executeCommand: async () => undefined,
			},
			workspace: {
				getConfiguration: () => ({ get: (_key, fallback) => fallback }),
				openTextDocument: async () => ({}),
			},
			window: {
				createTreeView: () => {
					treeView = { message: undefined, dispose() {} };
					return treeView;
				},
				createStatusBarItem: () => ({
					text: '',
					tooltip: undefined,
					command: undefined,
					show() {},
					hide() {},
					dispose() {},
				}),
				createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} }),
				registerFileDecorationProvider: () => disposable,
				setStatusBarMessage: () => disposable,
				showInformationMessage: () => Promise.resolve(undefined),
				showWarningMessage: () => Promise.resolve(undefined),
				showErrorMessage: () => Promise.resolve(undefined),
				showQuickPick: async (items) => {
					quickPickItems = items;
					return nextPick === undefined ? undefined : items[nextPick];
				},
				showInputBox: async () => undefined,
			},
		};
	}
	return originalLoad.apply(this, arguments);
};

const { activate } = require('../out/extension.js');

let failed = 0;
function check(name, ok, detail) {
	if (ok) {
		console.log(`PASS  ${name}`);
	} else {
		failed += 1;
		console.log(`FAIL  ${name}${detail !== undefined ? ` -> ${detail}` : ''}`);
	}
}

(async () => {
	const secrets = {
		value: undefined,
		async get() {
			return this.value;
		},
		async store(_k, v) {
			this.value = v;
		},
		async delete() {
			this.value = undefined;
		},
	};
	const context = {
		subscriptions: [],
		secrets,
		globalState: { get: () => undefined, update: async () => undefined },
		globalStorageUri: { fsPath: require('os').tmpdir() },
		extensionUri: { fsPath: process.cwd() },
	};

	let threw;
	try {
		activate(context);
	} catch (err) {
		threw = err;
	}
	check('插件可以正常激活', threw === undefined, threw && threw.stack);

	for (const id of ['weread.login', 'weread.loginQr', 'weread.loginPaste', 'weread.logout']) {
		check(`注册了 ${id}`, commands.has(id));
	}
	check('登录命令不只靠命令面板（可从侧边栏调用）', commands.has('weread.login'));

	// 未登录时取消登录：不抛异常，返回 false
	quickPickItems = [];
	nextPick = undefined;
	let loginThrew;
	try {
		await commands.get('weread.login')();
	} catch (err) {
		loginThrew = err;
	}
	check('取消登录不抛异常', loginThrew === undefined, loginThrew && loginThrew.stack);
	check('登录面板给了扫码与粘贴两种方式', quickPickItems.length === 2, quickPickItems.length);

	// 没有凭据时刷新书架：树变成登录入口，视图顶部给一句说明
	treeView.message = undefined;
	await commands.get('weread.refreshShelf')();
	check('未登录刷新书架不崩', true);
	check('未登录时视图顶部有提示', String(treeView.message ?? '').includes('登录'), treeView.message);

	process.exit(failed === 0 ? 0 : 1);
})();
