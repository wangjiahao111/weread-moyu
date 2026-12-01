// 快捷键设置：改写用户 keybindings.json 不能弄坏文件（注释要留、别的绑定不能动）
const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
	if (request === 'vscode') {
		return { env: { appName: 'Visual Studio Code' }, commands: {} };
	}
	return originalLoad.apply(this, arguments);
};

const os = require('os');
const path = require('path');
const fs = require('fs');
const { setBinding, clearBinding, readBindings, normalizeKey, keyLabel } = require('../out/keybindings/index.js');

let failed = 0;
function check(name, ok, detail) {
	if (ok) {
		console.log(`PASS  ${name}`);
	} else {
		failed += 1;
		console.log(`FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
	}
}

// ---- 键名规范化 ----
check('Ctrl+Alt+N 规范成小写', normalizeKey('Ctrl+Alt+N') === 'ctrl+alt+n', normalizeKey('Ctrl+Alt+N'));
check('修饰键按固定顺序排', normalizeKey('alt+shift+]') === 'shift+alt+]', normalizeKey('alt+shift+]'));
check('F 键可以单独用', normalizeKey('F6') === 'f6');
let threw = false;
try {
	normalizeKey(']');
} catch {
	threw = true;
}
check('普通字符不给单独绑定', threw);
threw = false;
try {
	normalizeKey('hyper+n');
} catch {
	threw = true;
}
check('非法修饰键报错', threw);
check('显示成人类可读', keyLabel('ctrl+alt+n') === 'Ctrl+Alt+N', keyLabel('ctrl+alt+n'));

// ---- 写入真实结构的 JSONC ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weread-keys-'));
const file = path.join(dir, 'keybindings.json');
fs.writeFileSync(
	file,
	`// 我的快捷键
[
  // 别人的绑定，不能动
  { "key": "ctrl+alt+k", "command": "workbench.action.terminal.new" },
  {
    "key": "alt+w",
    "command": "weread.nextPage",
    "when": "editorTextFocus"
  }
]
`,
	'utf-8'
);

const before = readBindings(file);
check('能读出已有绑定', before.length === 2 && before[1].when === 'editorTextFocus', JSON.stringify(before));

// 改已有条目：只换 key，when 要留着
setBinding('weread.nextPage', 'alt+d', undefined, file);
let text = fs.readFileSync(file, 'utf-8');
check('已有条目被改写', /"key":\s*"alt\+d"/.test(text) && /"command":\s*"weread\.nextPage"/.test(text));
check('when 条件保留', text.includes('"when": "editorTextFocus"'));
check('注释保留', text.includes('// 我的快捷键') && text.includes('// 别人的绑定，不能动'));
check('别的绑定没被改', text.includes('"command": "workbench.action.terminal.new"'));
check('文件仍是合法 JSONC', parseJsonc(text) !== undefined);

// 新条目：插到数组开头，且不影响原数组
setBinding('weread.openLocal', 'alt+shift+o', undefined, file);
text = fs.readFileSync(file, 'utf-8');
const parsed = parseJsonc(text);
check('新条目插入成功', parsed && parsed.some((b) => b.command === 'weread.openLocal' && b.key === 'alt+shift+o'), text);
check('插入后条目总数 = 3', parsed && parsed.length === 3, parsed && parsed.length);

// 清除：恢复默认
check('清除返回 true', clearBinding('weread.nextPage', file) === true);
text = fs.readFileSync(file, 'utf-8');
const afterClear = parseJsonc(text);
check(
	'清除后只剩其他绑定',
	afterClear && afterClear.length === 2 && !afterClear.some((b) => b.command === 'weread.nextPage'),
	JSON.stringify(afterClear)
);
check('清除后仍是合法 JSONC', afterClear !== undefined);
check('清不掉不存在的绑定', clearBinding('weread.nope', file) === false);

// 空文件也要能写（用户可能从没建过 keybindings.json）
const emptyFile = path.join(dir, 'empty.json');
fs.writeFileSync(emptyFile, '', 'utf-8');
setBinding('weread.help', 'alt+shift+h', undefined, emptyFile);
check('空文件能直接写', parseJsonc(fs.readFileSync(emptyFile, 'utf-8'))?.length === 1);

fs.rmSync(dir, { recursive: true, force: true });

function parseJsonc(src) {
	const stripped = src
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/(^|[^:])\/\/[^\n]*/g, '$1')
		.replace(/,\s*([\]}])/g, '$1');
	try {
		return JSON.parse(stripped);
	} catch {
		return undefined;
	}
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exit(failed === 0 ? 0 : 1);
