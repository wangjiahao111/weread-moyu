// 登录失效判定与登录入口回归：失效时要能被识别，并且永远给得出入口
const Module = require('module');
const originalLoad = Module._load;

let quickPickCalls = [];
let nextPick;

Module._load = function (request) {
	if (request === 'vscode') {
		return {
			window: {
				showQuickPick: async (items) => {
					quickPickCalls.push(items);
					return nextPick === undefined ? undefined : items.find((i) => i.label.includes(nextPick));
				},
				showInputBox: async () => undefined,
				showInformationMessage: () => Promise.resolve(undefined),
				showErrorMessage: () => Promise.resolve(undefined),
			},
		};
	}
	return originalLoad.apply(this, arguments);
};

const { isLoginExpired, ensureLogin } = require('../out/auth/actions.js');
const { WereadError, ERR_LOGIN_EXPIRED } = require('../out/api/http.js');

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
	// ---- 判定：只有 -2012 才算登录过期，普通错误不能被误判 ----
	check('WereadError(-2012) 判为登录过期', isLoginExpired(new WereadError('登录态已失效', ERR_LOGIN_EXPIRED)));
	check('普通 Error 不算登录过期', !isLoginExpired(new Error('网络请求失败')));
	check('WereadError 其它错误码不算', !isLoginExpired(new WereadError('errcode -3', -3)));
	check('undefined 不算', !isLoginExpired(undefined));

	// ---- 没登录过：只给两种登录方式，不出现「清除」 ----
	const empty = { get: async () => undefined, set: async () => {}, clear: async () => {}, normalizeCookieString: () => ({}) };
	quickPickCalls = [];
	nextPick = undefined; // 用户直接 Esc
	const cancelled = await ensureLogin({ session: empty, verify: async () => ({}), log: () => {} });
	check('取消登录返回 false', cancelled === false);
	const emptyItems = quickPickCalls[0] ?? [];
	check('未登录时给扫码 + 粘贴两个入口', emptyItems.length === 2, emptyItems.length);
	check('未登录时不提供「清除登录态」', !emptyItems.some((i) => i.method === 'clear'));

	// ---- 已登录但失效：多一个「清除当前登录态」，并且能真的清掉 ----
	let cleared = false;
	const saved = {
		get: async () => ({ cookie: 'wr_vid=1; wr_skey=2', ua: 'UA', savedAt: Date.now() }),
		set: async () => {},
		clear: async () => {
			cleared = true;
		},
		normalizeCookieString: () => ({}),
	};
	quickPickCalls = [];
	nextPick = '清除当前登录态';
	const afterClear = await ensureLogin({ session: saved, verify: async () => ({}), log: () => {} });
	const savedItems = quickPickCalls[0] ?? [];
	check('已登录时出现三个选项', savedItems.length === 3, savedItems.length);
	check('清除后仍返回 false（需要重新登录）', afterClear === false);
	check('选「清除」会真的删掉凭据', cleared === true);

	console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
	process.exit(failed === 0 ? 0 : 1);
})();
