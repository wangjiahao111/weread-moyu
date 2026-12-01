import * as vscode from 'vscode';
import type { Chapter, ShelfBook } from '../api/types';
import type { WereadApi } from '../api/weread';
import type { ActiveChapter } from '../reader/reader';
import { isLoginExpired } from '../auth/actions';

/** 章节节点的伪 URI 只用来挂 FileDecoration（上色 + 角标），不对应磁盘文件 */
const CHAPTER_SCHEME = 'weread-chapter';

type Node = BookNode | ChapterNode | LoginNode;

interface BookNode {
	kind: 'book';
	book: ShelfBook;
}

interface ChapterNode {
	kind: 'chapter';
	bookId: string;
	chapter: Chapter;
	index: number;
}

/** 登录态失效时树里唯一的那个入口——点它就能重新登录 */
interface LoginNode {
	kind: 'login';
	expired: boolean;
}

export class ShelfProvider implements vscode.TreeDataProvider<Node> {
	private readonly emitter = new vscode.EventEmitter<Node | undefined>();
	readonly onDidChangeTreeData = this.emitter.event;

	private books: ShelfBook[] = [];
	private readonly chapterCache = new Map<string, Chapter[]>();
	private loading = false;
	/** 登录态失效：整棵树换成一个「点击登录」的入口，而不是空着一片什么都不给 */
	private needsLogin = false;
	private loginExpired = false;
	/** 正在读的位置（内存里的事实） */
	private active?: ActiveChapter;
	/**
	 * 本地进度：插件拦了上报接口，云端进度只会停在「上次用官方客户端读到哪」，
	 * 所以「我在 VS Code 里读到百分之多少」只能自己算、自己记。
	 */
	private readonly localProgress = new Map<string, { percent: number; at: number }>();

	constructor(
		private readonly api: WereadApi,
		private readonly log: (msg: string) => void
	) {}

	/** 启动时把上次退出时的进度先摆上，免得重启后显示 0% */
	seedProgress(bookId: string, percent: number, at = 0): void {
		if (percent > 0) {
			this.localProgress.set(bookId, { percent: Math.min(100, Math.round(percent)), at });
		}
	}

	/**
	 * 这本书该显示多少：
	 * - 正在读 → 就是眼前这一页的进度（本地）
	 * - 没在读 → 本地和云端取「更新时间更新的那个」
	 */
	private displayProgress(bookId: string): { percent: number; from: 'local' | 'cloud'; cloud: number } {
		const book = this.bookOf(bookId);
		const cloud = Math.max(0, Math.min(100, book?.progress ?? 0));
		const local = this.localProgress.get(bookId);
		if (!local) {
			return { percent: cloud, from: 'cloud', cloud };
		}
		const reading = this.active?.bookId === bookId;
		if (reading) {
			return { percent: local.percent, from: 'local', cloud };
		}
		// 云端 updateTime 是秒级
		const cloudAt = (book?.updateTime ?? 0) * 1000;
		return local.at >= cloudAt
			? { percent: local.percent, from: 'local', cloud }
			: { percent: cloud, from: 'cloud', cloud };
	}

	/**
	 * 阅读器翻章/停止时调用。
	 * 只有「章」变了才刷树——单纯翻页也刷会让整棵树重建，闪一下。
	 */
	setActive(next: ActiveChapter | undefined): void {
		// 本地文件不在这棵树里，别为它白刷一次（每换一章都会闪一下）
		const bookId = next?.bookId;
		const active = bookId && !this.books.some((b) => b.bookId === bookId) ? undefined : next;
		// 进度随手记下来：翻页不刷树，但下次刷的时候要用最新值
		if (active && typeof active.percent === 'number') {
			this.localProgress.set(active.bookId, {
				percent: Math.min(100, Math.round(active.percent)),
				at: Date.now(),
			});
		}
		const prev = this.active;
		this.active = active;
		const changed = prev?.bookId !== active?.bookId || prev?.chapterUid !== active?.chapterUid;
		if (changed) {
			this.emitter.fire(undefined);
		}
	}

	/** FileDecorationProvider 回调：给章节节点上色 / 加角标 */
	decorationOf(uriPath: string): vscode.FileDecoration | undefined {
		const matched = /^\/([^/]+)\/(\d+)$/.exec(uriPath);
		if (!matched) {
			return undefined;
		}
		const bookId = matched[1];
		const uid = Number(matched[2]);

		if (this.active && this.active.bookId === bookId && this.active.chapterUid === uid) {
			return {
				color: new vscode.ThemeColor('charts.blue'),
				badge: '读',
				tooltip: `正在读 · 第 ${this.active.pageIndex + 1}/${this.active.pageCount} 页`,
			};
		}
		const book = this.bookOf(bookId);
		if (book?.lastChapterUid === uid) {
			return {
				color: new vscode.ThemeColor('list.highlightForeground'),
				badge: '进',
				tooltip: `微信读书云端进度 ${book.progress}%`,
			};
		}
		return undefined;
	}

	async refresh(silent = false): Promise<void> {
		if (this.loading) {
			return;
		}
		this.loading = true;
		try {
			this.books = await this.api.getShelf();
			this.chapterCache.clear();
			this.setNeedsLogin(false);
			this.log(`[shelf] 共 ${this.books.length} 本:`);
			for (const b of this.books.slice(0, 8)) {
				this.log(
					`[shelf]   ${b.bookId} 「${b.title}」 ${b.author} ${b.progress}% 读到章=${
						b.lastChapterUid ?? '无'
					}`
				);
			}
			this.emitter.fire(undefined);
		} catch (err) {
			if (isLoginExpired(err)) {
				this.log('[shelf] 登录态已失效，侧边栏改为登录入口');
				this.setNeedsLogin(true);
				if (!silent) {
					void vscode.window
						.showWarningMessage('微信读书登录态已失效，书架需要重新登录才能加载。', '重新登录')
						.then((action) => {
							if (action === '重新登录') {
								void vscode.commands.executeCommand('weread.login');
							}
						});
				}
				return;
			}
			if (!silent) {
				void vscode.window.showErrorMessage(
					`书架加载失败: ${err instanceof Error ? err.message : String(err)}`
				);
			}
		} finally {
			this.loading = false;
		}
	}

	/** 树里是否只剩一个「登录」入口 */
	get requiresLogin(): boolean {
		return this.needsLogin;
	}

	setNeedsLogin(value: boolean, expired = true): void {
		if (this.needsLogin === value && this.loginExpired === expired) {
			return;
		}
		this.needsLogin = value;
		this.loginExpired = value && expired;
		if (value) {
			// 书架已经不可信了，别留一堆点开就报错的旧节点
			this.books = [];
			this.chapterCache.clear();
		}
		this.emitter.fire(undefined);
	}

	/** 退出登录：整棵树清空，回到欢迎页 */
	reset(): void {
		this.books = [];
		this.chapterCache.clear();
		this.active = undefined;
		this.localProgress.clear();
		this.needsLogin = false;
		this.loginExpired = false;
		this.emitter.fire(undefined);
	}

	async findBook(bookId: string): Promise<ShelfBook | undefined> {
		if (!this.books.length) {
			await this.refresh();
		}
		return this.bookOf(bookId);
	}

	/** 定位到某本书的某一章，供 treeView.reveal 使用 */
	async findChapterNode(bookId: string, chapterUid: number): Promise<ChapterNode | undefined> {
		let chapters = this.chapterCache.get(bookId);
		if (!chapters) {
			chapters = await this.api.getChapters(bookId).catch(() => []);
			this.chapterCache.set(bookId, chapters);
		}
		const index = chapters.findIndex((c) => c.chapterUid === chapterUid);
		if (index < 0) {
			return undefined;
		}
		return { kind: 'chapter', bookId, chapter: chapters[index], index };
	}

	/** 这本书在云端读到哪一章（没读过返回 undefined） */
	progressOf(bookId: string): { uid?: number; percent: number } {
		const book = this.bookOf(bookId);
		return { uid: book?.lastChapterUid, percent: book?.progress ?? 0 };
	}

	/** reveal 需要靠它逐级向上找父节点 */
	getParent(node: Node): Node | undefined {
		if (node.kind === 'chapter') {
			const book = this.bookOf(node.bookId);
			return book ? { kind: 'book', book } : undefined;
		}
		return undefined;
	}

	getTreeItem(node: Node): vscode.TreeItem {
		if (node.kind === 'book') {
			return this.bookItem(node);
		}
		return node.kind === 'chapter' ? this.chapterItem(node) : this.loginItem(node);
	}

	private loginItem(node: LoginNode): vscode.TreeItem {
		const item = new vscode.TreeItem(
			node.expired ? '登录已失效 · 点这里重新登录' : '登录微信读书',
			vscode.TreeItemCollapsibleState.None
		);
		item.id = 'login';
		item.iconPath = new vscode.ThemeIcon('account', new vscode.ThemeColor('charts.blue'));
		item.description = node.expired ? 'cookie 过期了' : '扫码 / 粘贴 Cookie';
		item.tooltip = [
			node.expired ? '保存的登录态已经失效（cookie 过期或被顶掉）' : '还没有登录微信读书',
			'点一下选择扫码登录或粘贴 Cookie，登录完书架会自动刷新',
			'也可以在命令面板执行「微信读书: 登录 / 重新登录」',
			'只想读本地文件：用侧边栏标题栏的文件夹图标，或「微信读书: 打开本地文件阅读」',
		].join('\n');
		item.command = { command: 'weread.login', title: '登录微信读书' };
		item.contextValue = 'wereadLogin';
		return item;
	}

	private bookItem(node: BookNode): vscode.TreeItem {
		const book = node.book;
		const reading = this.active?.bookId === book.bookId;
		const shown = this.displayProgress(book.bookId);
		const local = this.localProgress.get(book.bookId);
		const item = new vscode.TreeItem(book.title, vscode.TreeItemCollapsibleState.Collapsed);
		item.id = `book:${book.bookId}`;
		item.description = reading
			? `${shown.percent}% · 在读`
			: shown.percent > 0
			? `${shown.percent}%`
			: book.author;
		item.tooltip = [
			book.title,
			book.author,
			book.progress > 0 ? `云端进度 ${book.progress}%` : '云端还没有阅读记录',
			local ? `这个窗口读到 ${local.percent}%` : '',
			reading && this.active!.chapterCount
				? `正在读：第 ${this.active!.chapterIndex + 1}/${this.active!.chapterCount} 章「${
						this.active!.chapterTitle
				  }」`
				: reading
				? `正在读：「${this.active!.chapterTitle}」`
				: '',
			book.updateTime ? `云端进度更新于 ${formatTime(book.updateTime)}` : '',
			'显示的百分比取「本地 / 云端」里更新的那个；插件不上报进度，所以云端数字只会被手机、网页端更新',
			'展开后当前章节会高亮；右键可「从云端进度继续」或「缓存整本」',
		]
			.filter(Boolean)
			.join('\n');
		item.iconPath = reading
			? new vscode.ThemeIcon('book', new vscode.ThemeColor('charts.blue'))
			: new vscode.ThemeIcon(book.finishReading ? 'pass-filled' : 'book');
		item.contextValue = 'wereadBook';
		return item;
	}

	private chapterItem(node: ChapterNode): vscode.TreeItem {
		const item = new vscode.TreeItem(
			`${String(node.index + 1).padStart(2, '0')}  ${node.chapter.title}`,
			vscode.TreeItemCollapsibleState.None
		);
		item.id = `chapter:${node.bookId}:${node.chapter.chapterUid}`;
		// 伪 URI：让 FileDecoration 能给这一行上色、加角标
		item.resourceUri = vscode.Uri.parse(
			`${CHAPTER_SCHEME}:/${node.bookId}/${node.chapter.chapterUid}`
		);

		const isActive =
			this.active?.bookId === node.bookId && this.active.chapterUid === node.chapter.chapterUid;
		const progress = this.progressOf(node.bookId);
		const isProgress = !isActive && progress.uid === node.chapter.chapterUid;

		if (isActive) {
			item.iconPath = new vscode.ThemeIcon('bookmark', new vscode.ThemeColor('charts.blue'));
			item.description = `读到这里 · ${this.active!.pageIndex + 1}/${this.active!.pageCount} 页`;
		} else if (isProgress) {
			item.iconPath = new vscode.ThemeIcon('history', new vscode.ThemeColor('list.highlightForeground'));
			// 云端进度常常就是 0%（插件不上报），别硬写一个 0% 让人以为出错
			item.description = progress.percent > 0 ? `读到这 · ${progress.percent}%` : '读到这';
		} else {
			item.iconPath = new vscode.ThemeIcon(
				node.chapter.level > 1 ? 'circle-small-filled' : 'circle-outline'
			);
		}

		item.command = {
			command: 'weread.openChapter',
			title: '开始阅读',
			arguments: [node.bookId, node.index],
		};
		item.contextValue = 'wereadChapter';
		if (isProgress || isActive) {
			item.tooltip = [
				node.chapter.title,
				isActive
					? '正在读这一章'
					: progress.percent > 0
					? `云端读到这一章（${progress.percent}%）`
					: '云端读到这一章',
				`${node.chapter.wordCount ?? 0} 字`,
			].join('\n');
		}
		return item;
	}

	async getChildren(node?: Node): Promise<Node[]> {
		if (!node) {
			if (this.needsLogin) {
				return [{ kind: 'login', expired: this.loginExpired } as LoginNode];
			}
			if (!this.books.length) {
				await this.refresh(true);
			}
			if (this.needsLogin) {
				return [{ kind: 'login', expired: this.loginExpired } as LoginNode];
			}
			return this.books.map((book) => ({ kind: 'book', book }) as BookNode);
		}
		if (node.kind === 'chapter') {
			return [];
		}
		if (node.kind === 'login') {
			// 登录卡片就是叶子节点
			return [];
		}

		const bookId = node.book.bookId;
		let chapters = this.chapterCache.get(bookId);
		if (!chapters) {
			try {
				chapters = await this.api.getChapters(bookId);
			} catch (err) {
				this.log(`[shelf] 目录失败 ${bookId}: ${String(err)}`);
				chapters = [];
			}
			this.chapterCache.set(bookId, chapters);
			this.log(`[shelf] 书 ${bookId} 展开出 ${chapters.length} 个章节节点:`);
			for (const c of chapters.slice(0, 5)) {
				this.log(`[shelf]   uid=${c.chapterUid} idx=${c.chapterIdx} lv=${c.level} 「${c.title}」`);
			}
		}
		return chapters.map(
			(chapter, index) =>
				({
					kind: 'chapter',
					bookId,
					chapter,
					index,
				}) as ChapterNode
		);
	}

	private bookOf(bookId: string): ShelfBook | undefined {
		return this.books.find((b) => b.bookId === bookId);
	}

	dispose(): void {
		this.emitter.dispose();
	}
}

/**
 * 章节高亮的配色与角标。
 * TreeItem 本身只能改 description/图标，颜色得靠 FileDecoration 才染得上。
 */
export class ChapterDecorationProvider implements vscode.FileDecorationProvider {
	constructor(private readonly shelf: ShelfProvider) {}

	provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
		if (uri.scheme !== CHAPTER_SCHEME) {
			return undefined;
		}
		return this.shelf.decorationOf(uri.path);
	}
}

function formatTime(seconds: number): string {
	const d = new Date(seconds * 1000);
	if (Number.isNaN(d.getTime())) {
		return '未知时间';
	}
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
		d.getMinutes()
	)}`;
}
