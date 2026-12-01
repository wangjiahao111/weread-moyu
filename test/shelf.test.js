// 目录高亮回归测试：用最小 vscode 桩，断言章节节点的图标/描述/伪 URI 与 FileDecoration
const Module = require('module');
const originalLoad = Module._load;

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
class EventEmitter {
	constructor() {
		this.event = () => ({ dispose() {} });
	}
	fire() {}
	dispose() {}
}

Module._load = function (request) {
	if (request === 'vscode') {
		return {
			TreeItem,
			ThemeIcon,
			ThemeColor,
			EventEmitter,
			TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
			Uri: {
				parse: (value) => {
					const m = /^([a-z-]+):(\/.*)$/.exec(value);
					return m ? { scheme: m[1], path: m[2], toString: () => value } : { scheme: '', path: value };
				},
			},
			window: {
				showErrorMessage: () => Promise.resolve(undefined),
				showWarningMessage: () => Promise.resolve(undefined),
			},
		};
	}
	return originalLoad.apply(this, arguments);
};

const { ShelfProvider, ChapterDecorationProvider } = require('../out/views/shelfProvider.js');

let failed = 0;
function check(name, ok, detail) {
	if (ok) {
		console.log(`PASS  ${name}`);
	} else {
		failed += 1;
		console.log(`FAIL  ${name}${detail ? ` -> ${detail}` : ''}`);
	}
}

const books = [
	{
		bookId: '1',
		title: '测试书',
		author: '作者',
		progress: 37,
		readingTime: 0,
		lastChapterUid: 11, // 云端读到这里
	},
	{ bookId: '2', title: '另一本', author: '作者', progress: 0, readingTime: 0 },
	// 云端刚更新过（updateTime 用未来时间保证比本地新）
	{
		bookId: '3',
		title: '手机上刚读完',
		author: '某人',
		progress: 88,
		readingTime: 0,
		lastChapterUid: 30,
		updateTime: Math.floor(Date.now() / 1000) - 3600,
	},
];
const chapters = [
	{ chapterUid: 10, chapterIdx: 1, title: '第1章', level: 1, wordCount: 100 },
	{ chapterUid: 11, chapterIdx: 2, title: '第2章', level: 1, wordCount: 100 },
	{ chapterUid: 12, chapterIdx: 3, title: '第3章', level: 1, wordCount: 100 },
];

const api = {
	getShelf: async () => books,
	getChapters: async () => chapters,
};

(async () => {
	const shelf = new ShelfProvider(api, () => {});
	await shelf.refresh();

	// 未开始读：云端进度章应该带「进」标记
	const bookNode = { kind: 'book', book: books[0] };
	const nodes = await shelf.getChildren(bookNode);
	const cloudItem = shelf.getTreeItem(nodes[1]); // uid=11
	check('云端进度章带「读到这」描述', String(cloudItem.description).includes('读到这'), cloudItem.description);
	check('云端进度章用 history 图标', cloudItem.iconPath.id === 'history');
	check('云端进度章挂上伪 URI', cloudItem.resourceUri?.scheme === 'weread-chapter', cloudItem.resourceUri?.toString());

	// 云端其它章不带标记
	const plainItem = shelf.getTreeItem(nodes[0]);
	check('普通章不带进度描述', plainItem.description === undefined, plainItem.description);

	// 开始读第 3 章（uid=12）：它变成「正在读」，云端那章退回「进」
	shelf.setActive({
		bookId: '1',
		chapterUid: 12,
		chapterIndex: 2,
		chapterTitle: '第3章',
		pageIndex: 3,
		pageCount: 10,
	});
	const nodes2 = await shelf.getChildren(bookNode);
	const activeItem = shelf.getTreeItem(nodes2[2]);
	check('正在读的章带页码', String(activeItem.description).includes('读到这里 · 4/10 页'), activeItem.description);
	check('正在读的章用 bookmark 图标', activeItem.iconPath.id === 'bookmark');
	check('正在读的章图标是主题色', activeItem.iconPath.color?.id === 'charts.blue', activeItem.iconPath.color?.id);

	const cloudItem2 = shelf.getTreeItem(nodes2[1]);
	check('正在读时云端章仍单独标记', String(cloudItem2.description).includes('读到这'), cloudItem2.description);

	// FileDecoration：颜色和角标
	const provider = new ChapterDecorationProvider(shelf);
	const activeDeco = provider.provideFileDecoration({ scheme: 'weread-chapter', path: '/1/12' });
	const cloudDeco = provider.provideFileDecoration({ scheme: 'weread-chapter', path: '/1/11' });
	const noneDeco = provider.provideFileDecoration({ scheme: 'weread-chapter', path: '/1/10' });
	const otherScheme = provider.provideFileDecoration({ scheme: 'file', path: '/1/12' });
	check('装饰：正在读 = 读角标', activeDeco?.badge === '读' && activeDeco?.color?.id === 'charts.blue', activeDeco?.badge);
	check('装饰：云端章 = 进角标', cloudDeco?.badge === '进', cloudDeco?.badge);
	check('装饰：普通章不染色', noneDeco === undefined);
	check('装饰：其它 scheme 直接忽略', otherScheme === undefined);

	// 书节点：在读时描述带「在读」
	const bookItem = shelf.getTreeItem(bookNode);
	check('在读的书节点标「在读」', String(bookItem.description).includes('在读'), bookItem.description);

	// ---- 进度不再拿云端那 0% 顶替 ----
	// 插件拦了上报接口，云端进度永远停在 0，书架必须显示自己算的本地进度
	shelf.setActive({
		bookId: '1',
		chapterUid: 12,
		chapterIndex: 2,
		chapterTitle: '第3章',
		pageIndex: 3,
		pageCount: 10,
		percent: 42,
		chapterCount: 3,
	});
	const localItem = shelf.getTreeItem(bookNode);
	check('本地进度盖过云端进度', String(localItem.description).startsWith('42%'), localItem.description);
	check('tooltip 同时给云端与本地', String(localItem.tooltip).includes('这个窗口读到 42%'), localItem.tooltip);

	// 从没读过的书：显示作者，不显示 0%
	const freshBook = { kind: 'book', book: books[1] };
	check('没读过的书显示作者而不是 0%', shelf.getTreeItem(freshBook).description === '作者', shelf.getTreeItem(freshBook).description);

	// 重启后靠 globalState 里记的百分比恢复
	shelf.seedProgress('2', 55);
	check('重启后恢复本地进度', shelf.getTreeItem(freshBook).description === '55%', shelf.getTreeItem(freshBook).description);
	check('seedProgress 不接受 0', (shelf.seedProgress('2', 0), shelf.getTreeItem(freshBook).description === '55%'));

	// 本地和云端谁更新就用谁
	const cloudBook = { kind: 'book', book: books[2] };
	shelf.seedProgress('3', 12, Date.now() - 86400000);
	check('云端更新更晚 → 显示云端', shelf.getTreeItem(cloudBook).description === '88%', shelf.getTreeItem(cloudBook).description);
	shelf.seedProgress('3', 12, Date.now());
	check('本地更新更晚 → 显示本地', shelf.getTreeItem(cloudBook).description === '12%', shelf.getTreeItem(cloudBook).description);
	check('云端没进度时也显示本地', (() => {
		shelf.seedProgress('2', 7, Date.now());
		return shelf.getTreeItem(freshBook).description === '7%';
	})(), shelf.getTreeItem(freshBook).description);

	// getParent 让 reveal 能从章节找到书
	const parent = shelf.getParent(nodes2[2]);
	check('getParent 回到书节点', parent?.kind === 'book' && parent.book.bookId === '1');

	// 停止阅读后高亮清除
	shelf.setActive(undefined);
	const afterStop = shelf.getTreeItem(nodes2[2]);
	check('停止阅读后恢复普通图标', afterStop.iconPath.id === 'circle-outline', afterStop.iconPath.id);

	// ---- 登录态失效：整棵树换成一个可点的登录入口，而不是空着一片 ----
	const { WereadError, ERR_LOGIN_EXPIRED } = require('../out/api/http.js');
	let alive = false;
	const flipApi = {
		getShelf: async () => {
			if (!alive) {
				throw new WereadError('登录态已失效，自动续期失败，请重新登录微信读书。', ERR_LOGIN_EXPIRED);
			}
			return books;
		},
		getChapters: async () => chapters,
	};
	const flip = new ShelfProvider(flipApi, () => {});
	check('初始状态不要求登录', flip.requiresLogin === false);
	await flip.refresh(true);
	check('登录失效后 requiresLogin = true', flip.requiresLogin === true);
	const loginRoot = await flip.getChildren();
	check('登录失效后根节点只剩登录入口', loginRoot.length === 1 && loginRoot[0].kind === 'login', loginRoot.length);
	const loginItem = flip.getTreeItem(loginRoot[0]);
	check('登录入口可点击', loginItem.command?.command === 'weread.login', loginItem.command?.command);
	check('登录入口文案点明失效', String(loginItem.label).includes('登录已失效'), loginItem.label);
	check('登录入口用 account 图标', loginItem.iconPath.id === 'account', loginItem.iconPath.id);

	// 登录成功后书架要自己回来
	alive = true;
	flip.setNeedsLogin(false);
	await flip.refresh(true);
	const back = await flip.getChildren();
	check('重新登录后书架恢复', back.length === 3 && back[0].kind === 'book', back.length);
	check('重新登录后不再要求登录', flip.requiresLogin === false);

	console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
	process.exit(failed === 0 ? 0 : 1);
})();
