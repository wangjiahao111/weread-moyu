import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { createLogger, log, logBlock, showLog } from './log';
import { WereadHttp } from './api/http';
import { WereadApi } from './api/weread';
import { SessionStore } from './auth/session';
import { ensureLogin, isLoginExpired, loginByPaste, loginByScan } from './auth/actions';
import { ChapterCache } from './content/cache';
import { closeBrowser } from './content/browser';
import { collectCipher, decodeChapter, looksLikeCipher } from './content/decode';
import { isPrefetching, prefetchBook } from './content/prefetch';
import { collectFromCache } from './export/collect';
import { FORMATS, renderExport } from './export/render';
import type { ExportBook, ExportFormatId } from './export/types';
import { manageKeybindings } from './keybindings';
import { Reader } from './reader/reader';
import { ChapterDecorationProvider, ShelfProvider } from './views/shelfProvider';
import type { Chapter, ShelfBook } from './api/types';

let channel: vscode.OutputChannel | undefined;
let browserCleanup: (() => Promise<void>) | undefined;

export function activate(context: vscode.ExtensionContext): void {
	channel = createLogger();
	log('=== 插件已激活 ===');

	const session = new SessionStore(context.secrets);
	const http = new WereadHttp(session, log);
	const api = new WereadApi(http);
	const cache = new ChapterCache(context);
	const reader = new Reader(api, session, cache, context, log);
	const shelf = new ShelfProvider(api, log);

	// 上次退出时读到百分之多少先摆上——云端那份只认官方客户端的上报，插件不参与
	const lastProgress = reader.persistedProgress();
	if (lastProgress) {
		shelf.seedProgress(lastProgress.bookId, lastProgress.percent, lastProgress.savedAt);
	}

	const treeView = vscode.window.createTreeView('weread.shelf', {
		treeDataProvider: shelf,
		showCollapseAll: true,
	});
	context.subscriptions.push(
		treeView,
		channel,
		shelf,
		{ dispose: () => reader.dispose() },
		// 目录高亮：颜色和角标只能靠 FileDecoration 染上去
		vscode.window.registerFileDecorationProvider(new ChapterDecorationProvider(shelf)),
		// 阅读器翻章 → 侧边栏刷新高亮
		reader.onDidChangeChapter((active) => shelf.setActive(active))
	);

	// 登录态失效时，视图顶部留一句说明（树里还有一个可点的登录卡片）
	const syncShelfHeader = (): void => {
		treeView.message = shelf.requiresLogin
			? '登录态已失效。点下面的「登录已失效」重新登录，登录后书架会自动恢复。'
			: undefined;
	};
	context.subscriptions.push(shelf.onDidChangeTreeData(() => syncShelfHeader()));

	/** 从书架挑一本；用于没有上下文的命令 */
	const pickBook = async (title: string): Promise<ShelfBook | undefined> => {
		const books = await api.getShelf();
		if (!books.length) {
			vscode.window.showWarningMessage('书架是空的。');
			return undefined;
		}
		const picked = await vscode.window.showQuickPick(
			books.map((book) => ({
				label: book.title,
				description: book.progress > 0 ? `${book.progress}%` : '未读',
				detail: book.author,
				book,
			})),
			{ title, placeHolder: '输入书名筛选' }
		);
		return picked?.book;
	};

	/**
	 * 引导登录。登录成功后顺手把书架恢复，并把「需要登录」状态清掉。
	 * 同一时刻只允许一个登录流程，避免几个请求同时失效时弹出好几个窗口。
	 */
	let loginInFlight: Promise<boolean> | undefined;
	const requireLogin = (reason?: string): Promise<boolean> => {
		if (!loginInFlight) {
			loginInFlight = ensureLogin({
				session,
				verify: () => api.getShelf(),
				log,
				reason,
			})
				.then(async (ok) => {
					if (ok) {
						shelf.setNeedsLogin(false);
						await shelf.refresh(true);
					}
					return ok;
				})
				.finally(() => {
					loginInFlight = undefined;
				});
		}
		return loginInFlight;
	};

	// 阅读器内部（打开书、翻章）撞上登录过期也走同一套引导，登录成功后它自己重试
	reader.onAuthExpired = (reason) => requireLogin(reason);

	/**
	 * 所有命令统一兜一层：遇到登录过期不是报错，而是引导登录，
	 * 登录成功就把刚才那一步原样重做一遍——用户不需要再点一次。
	 */
	const register = (id: string, fn: (...args: any[]) => unknown) =>
		context.subscriptions.push(
			vscode.commands.registerCommand(id, async (...args: any[]) => {
				try {
					return await fn(...args);
				} catch (err) {
					if (!isLoginExpired(err)) {
						log(`[cmd] ${id} 失败: ${String(err)}`);
						vscode.window.showErrorMessage(errText(err));
						return undefined;
					}
					log(`[cmd] ${id} 撞到登录失效，引导重新登录`);
					const ok = await requireLogin('登录态已失效，重新登录后会自动继续刚才的操作。');
					if (!ok) {
						return undefined;
					}
					try {
						return await fn(...args);
					} catch (retryErr) {
						log(`[cmd] ${id} 重新登录后仍然失败: ${String(retryErr)}`);
						vscode.window.showErrorMessage(errText(retryErr));
						return undefined;
					}
				}
			})
		);

	/** 登录类命令自己不进兜底，否则登录失败会递归弹登录 */
	const registerRaw = (id: string, fn: (...args: any[]) => unknown) =>
		context.subscriptions.push(vscode.commands.registerCommand(id, fn));

	const afterLogin = async (ok: boolean): Promise<void> => {
		if (!ok) {
			return;
		}
		shelf.setNeedsLogin(false);
		await shelf.refresh(true);
	};

	// 命令面板 / 侧边栏登录卡片 / 各处错误提示最终都落到这一个入口
	registerRaw('weread.login', async () => {
		await afterLogin(await requireLogin('登录微信读书'));
	});

	registerRaw('weread.loginQr', async () => {
		try {
			const ok = await loginByScan(session, log);
			if (ok) {
				vscode.window.showInformationMessage('微信读书登录成功。');
			}
			await afterLogin(ok);
		} catch (err) {
			vscode.window.showErrorMessage(`扫码登录失败: ${errText(err)}`);
		}
	});

	registerRaw('weread.loginPaste', async () => {
		try {
			const ok = await loginByPaste(session, () => api.getShelf());
			if (ok) {
				vscode.window.showInformationMessage('Cookie 有效，已保存并重新登录。');
			}
			await afterLogin(ok);
		} catch (err) {
			vscode.window.showErrorMessage(errText(err));
		}
	});

	register('weread.logout', async () => {
		await session.clear();
		await reader.stop();
		cache.clear();
		shelf.reset();
		vscode.window.showInformationMessage('已退出登录并清空缓存。');
	});

	register('weread.refreshShelf', async () => {
		await shelf.refresh();
	});

	register('weread.openChapter', async (bookId: string, chapterIndex: number) => {
		await reader.openBook(bookId, chapterIndex);
	});

	// 从云端阅读进度继续：定章 + 按章内字符偏移定页
	register('weread.openProgress', async (input?: unknown) => {
		let bookId = argBookId(input);
		if (!bookId) {
			let books: ShelfBook[];
			try {
				books = await reader.listRecent();
			} catch (err) {
				vscode.window.showErrorMessage(`取书架失败: ${errText(err)}`);
				return;
			}
			if (!books.length) {
				vscode.window.showInformationMessage('云端还没有阅读记录，先在书架里挑一本。');
				return;
			}
			const picked = await vscode.window.showQuickPick(
				books.map((book) => ({
					label: book.title,
					description: `${book.progress}%`,
					detail: [
						book.author,
						book.updateTime ? `更新于 ${stamp(book.updateTime)}` : '',
						book.lastChapterUid ? `上次读到章 uid=${book.lastChapterUid}` : '',
					]
						.filter(Boolean)
						.join(' · '),
					book,
				})),
				{ title: '从微信读书的进度继续', placeHolder: '按最近阅读时间排序' }
			);
			if (!picked) {
				return;
			}
			bookId = picked.book.bookId;
		}
		await reader.openBook(bookId);
	});

	// 目录里定位到「读到哪一章」：高亮负责好看，这个负责「几百章里不用翻」
	register('weread.revealProgress', async (input?: unknown) => {
		let bookId = argBookId(input) ?? reader.currentBookId;
		if (!bookId) {
			const book = await pickBook('定位到读到的位置');
			if (!book) {
				return;
			}
			bookId = book.bookId;
		}
		const active = reader.activeChapter;
		const uid = active && active.bookId === bookId ? active.chapterUid : shelf.progressOf(bookId).uid;
		if (!uid) {
			vscode.window.showInformationMessage('这本书还没有阅读记录，先读一章再定位。');
			return;
		}
		const node = await shelf.findChapterNode(bookId, uid);
		if (!node) {
			vscode.window.showWarningMessage('目录里找不到这一章，可能目录还没加载出来。');
			return;
		}
		await treeView.reveal(node, { select: true, focus: false, expand: true });
	});

	// 整本缓存：逐章导航 → 落盘，可取消、限速、已缓存自动跳过
	register('weread.cacheBook', async (input?: unknown) => {
		if (isPrefetching()) {
			vscode.window.showWarningMessage('已经有一个整本缓存任务在跑，等它结束或先取消。');
			return;
		}
		let bookId = argBookId(input);
		let bookTitle = '';
		if (bookId) {
			const book = await shelf.findBook(bookId);
			bookTitle = book?.title ?? bookId;
		} else {
			const book = await pickBook('缓存整本到本地');
			if (!book) {
				return;
			}
			bookId = book.bookId;
			bookTitle = book.title;
		}

		let chapters: Chapter[];
		try {
			chapters = await api.getChapters(bookId);
		} catch (err) {
			vscode.window.showErrorMessage(`取目录失败: ${errText(err)}`);
			return;
		}
		const have = cache.cachedUids(bookId);
		const todo = chapters.filter((c) => !have.has(c.chapterUid));
		if (!todo.length) {
			vscode.window.showInformationMessage(`《${bookTitle}》${chapters.length} 章已全部缓存。`);
			return;
		}

		const delay = vscode.workspace.getConfiguration('weread').get<number>('prefetchDelayMs', 1200);
		const minutes = Math.max(1, Math.round((todo.length * (1500 + delay)) / 60000));
		const go = await vscode.window.showWarningMessage(
			`《${bookTitle}》还有 ${todo.length} 章未缓存（已缓存 ${
				chapters.length - todo.length
			} 章），预计 ${minutes} 分钟。每章要打开一次阅读页，缓存期间请别关窗口，可随时取消；已缓存的章会自动跳过。`,
			'开始缓存'
		);
		if (go !== '开始缓存') {
			return;
		}

		await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: `缓存《${bookTitle}》`,
				cancellable: true,
			},
			async (progress, token) => {
				let lastPct = 0;
				try {
					const result = await prefetchBook({
						api,
						session,
						cache,
						bookId: bookId!,
						bookTitle,
						token,
						log,
						onProgress: (done, total, message) => {
							const pct = total ? Math.round((done / total) * 100) : 0;
							progress.report({ message, increment: Math.max(0, pct - lastPct) });
							lastPct = pct;
						},
					});
					const stats = cache.stats();
					const summary = [
						`${result.aborted ? '已取消，' : ''}新增 ${result.cached} 章`,
						result.skipped ? `跳过 ${result.skipped}` : '',
						result.failed.length ? `失败 ${result.failed.length}` : '',
						result.partial.length ? `疑似试读 ${result.partial.length}` : '',
						`用时 ${Math.round(result.ms / 1000)} 秒`,
						`本地共 ${stats.chapters} 章 / ${(stats.bytes / 1024 / 1024).toFixed(1)} MB`,
					]
						.filter(Boolean)
						.join('，');
					if (result.failed.length || result.partial.length) {
						const action = await vscode.window.showWarningMessage(summary, '查看日志');
						if (action === '查看日志') {
							showLog();
						}
					} else {
						vscode.window.showInformationMessage(summary);
					}
				} catch (err) {
					vscode.window.showErrorMessage(`缓存失败: ${errText(err)}`);
					showLog();
				}
			}
		);
	});

	// 导出：格式可选（md / txt / html / epub / json），章节标题前带目录序号
	register('weread.exportCachedBook', async (input?: unknown) => {
		const numbering = vscode.workspace
			.getConfiguration('weread')
			.get<boolean>('exportChapterNumber', true);
		const argId = argBookId(input);
		let bookId = argId ?? reader.currentBookId;
		let exported: ExportBook | undefined;

		// 正在读本地文件 → 直接把本地内容转成别的格式（txt 转 epub 之类）
		const localChapters = reader.localChapters;
		const wantsLocal = localChapters && (!argId || argId === reader.currentBookId);
		if (wantsLocal) {
			exported = {
				title: reader.currentTitle ?? '本地文件',
				author: '',
				chapters: localChapters!.map((c, i) => ({
					index: i + 1,
					title: c.title,
					text: c.text.trim(),
					chars: c.text.length,
				})),
				totalChapters: localChapters!.length,
				missing: [],
				corrupt: [],
				gaps: 0,
				exportedAt: new Date(),
				source: `本地文件 ${reader.localPath ?? ''}`.trim(),
				numbering,
			};
		} else {
			let title = '';
			let author = '';
			if (bookId) {
				const book = await shelf.findBook(bookId);
				title = book?.title ?? bookId;
				author = book?.author ?? '';
			} else {
				const picked = await pickBook('导出为文件');
				if (!picked) {
					return;
				}
				bookId = picked.bookId;
				title = picked.title;
				author = picked.author;
			}
			const chapters = await api.getChapters(bookId).catch(() => [] as Chapter[]);
			exported = collectFromCache({
				title,
				author,
				chapters,
				cache,
				bookId: bookId!,
				numbering,
			});
		}

		const book = exported;
		if (!book.chapters.length) {
			vscode.window.showWarningMessage(
				book.corrupt.length
					? `这本书的缓存全部解码成乱码（${book.corrupt.length} 章已作废），请重跑「缓存整本」。`
					: '这本书还没有缓存任何章节，先执行「缓存整本」；本地文件请用「打开本地文件阅读」。'
			);
			return;
		}

		// 上次用过的格式排在最前面，连按两次回车就能重导
		const lastId =
			context.globalState.get<string>('weread.exportFormat') ??
			vscode.workspace.getConfiguration('weread').get<string>('exportFormat', 'markdown');
		const last = FORMATS.find((f) => f.id === lastId);
		const ordered = last ? [last, ...FORMATS.filter((f) => f !== last)] : FORMATS;
		const picked = await vscode.window.showQuickPick(
			ordered.map((format) => ({
				label: format.label,
				description: `.${format.ext}`,
				detail: format.description,
				format,
			})),
			{
				title: `导出《${book.title}》（${book.chapters.length} 章）`,
				placeHolder: '选择导出格式',
			}
		);
		if (!picked) {
			return;
		}
		const format = picked.format;
		const rendered = renderExport(book, format.id as ExportFormatId);

		const file = await vscode.window.showSaveDialog({
			title: `导出《${book.title}》为 ${format.label}`,
			defaultUri: vscode.Uri.file(
				path.join(exportDir(context), `${safeName(book.title)}.${format.ext}`)
			),
			filters: { [format.filterName]: [format.ext], 所有文件: ['*'] },
		});
		if (!file) {
			return;
		}
		try {
			fs.writeFileSync(file.fsPath, rendered.bytes);
		} catch (err) {
			vscode.window.showErrorMessage(`写入文件失败: ${errText(err)}`);
			return;
		}
		await context.globalState.update('weread.exportFormat', format.id);

		if (rendered.text !== undefined) {
			const doc = await vscode.workspace.openTextDocument(file);
			await vscode.window.showTextDocument(doc, { preview: false });
		} else {
			// epub 是二进制，别往编辑器里塞，直接定位到文件
			await vscode.commands.executeCommand('revealFileInOS', file);
		}

		const notes: string[] = [`已导出 ${book.chapters.length} 章`];
		if (book.missing.length) {
			notes.push(`缺 ${book.missing.length} 章未缓存`);
		}
		if (book.corrupt.length) {
			notes.push(`${book.corrupt.length} 章乱码已跳过`);
		}
		vscode.window.showInformationMessage(
			`${notes.join('，')} · ${format.label}（${(rendered.bytes.length / 1024).toFixed(0)} KB） → ${file.fsPath}`
		);
		if (book.corrupt.length) {
			log(
				`[export] ${book.corrupt.length} 章缓存已损坏被跳过：${book.corrupt.slice(0, 6).join('、')}${
					book.corrupt.length > 6 ? ' 等' : ''
				}`
			);
		}
	});

	// 体检：乱码章 + 字数明显不对的短章，一键清掉后重抓
	register('weread.auditCache', async () => {
		const bad = cache.audit();
		if (!bad.length) {
			vscode.window.showInformationMessage('缓存体检通过：没有乱码章，字数也都对得上。');
			return;
		}
		const garbled = bad.filter((b) => b.kind === 'garbled');
		const short = bad.filter((b) => b.kind === 'short');
		const detail = bad
			.slice(0, 12)
			.map((b) =>
				b.kind === 'garbled'
					? `书 ${b.bookId} 第 ${b.chapterUid} 章 · 乱码 ${(b.ratio * 100).toFixed(1)}%`
					: `书 ${b.bookId} 第 ${b.chapterUid} 章 · 只有 ${b.chars}/${b.expected} 字`
			)
			.join('\n');
		log(`[audit] 发现 ${garbled.length} 章乱码、${short.length} 章字数不符\n${detail}`);
		const action = await vscode.window.showWarningMessage(
			`发现 ${garbled.length} 章乱码、${short.length} 章字数明显少于官方标注。清掉这些章以便重抓？`,
			'清掉这些章',
			'查看日志'
		);
		if (action === '清掉这些章') {
			const byBook = new Map<string, number[]>();
			for (const b of bad) {
				byBook.set(b.bookId, [...(byBook.get(b.bookId) ?? []), b.chapterUid]);
			}
			let removed = 0;
			for (const [bookId, uids] of byBook) {
				removed += cache.drop(bookId, uids);
			}
			shelf.refresh();
			vscode.window.showInformationMessage(
				`已清掉 ${removed} 章缓存，重新打开这些章节时会重抓。`
			);
		} else if (action === '查看日志') {
			showLog();
		}
	});

	register('weread.cacheStats', () => {
		const stats = cache.stats();
		vscode.window.showInformationMessage(
			`本地已缓存 ${stats.books} 本书 / ${stats.chapters} 章，占用 ${(
				stats.bytes /
				1024 /
				1024
			).toFixed(1)} MB。位置：${context.globalStorageUri.fsPath}`
		);
	});

	register('weread.nextPage', () => reader.nextPage());
	register('weread.prevPage', () => reader.prevPage());
	register('weread.nextChapter', () => reader.nextChapter());
	register('weread.prevChapter', () => reader.prevChapter());
	register('weread.stopReading', () => reader.stop());
	register('weread.continueReading', () => reader.continueLast());

	// 本地文件阅读：txt / md，自动识别编码与章节，进度记在本地
	register('weread.openLocal', async (uri?: vscode.Uri | string) => {
		const filePath =
			typeof uri === 'string' ? uri : uri instanceof vscode.Uri ? uri.fsPath : undefined;
		await reader.openLocalFile(filePath);
	});

	// 一个键开关：在读书 → 停；没在读 → 接着上次（本地书也认）
	register('weread.toggleReading', async () => {
		if (reader.activeChapter) {
			await reader.stop();
		} else {
			await reader.continueLast();
		}
	});

	register('weread.manageKeybindings', () => manageKeybindings());

	// 使用说明：直接打开插件自带的 README，离线也能看
	register('weread.help', async () => {
		const readme = path.join(context.extensionPath, 'README.md');
		if (fs.existsSync(readme)) {
			await vscode.commands.executeCommand('markdown.showPreviewToSide', vscode.Uri.file(readme));
			return;
		}
		void vscode.env.openExternal(
			vscode.Uri.parse(`https://marketplace.visualstudio.com/items?itemName=${context.extension.id}`)
		);
	});

	register('weread.dumpPage', () => reader.dumpCurrentPage());
	register('weread.dumpChapter', () => reader.dumpDecodedChapter());

	// 把剪贴板里的章节密文（或含密文的 JSON）解开，用于离线核对解码结果
	register('weread.decodeClipboard', async () => {
		const clip = await vscode.env.clipboard.readText();
		const raw = clip.trim();
		if (!raw) {
			vscode.window.showWarningMessage('剪贴板是空的。');
			return;
		}
		const map = new Map<string, string>();
		try {
			collectCipher(JSON.parse(raw), map);
		} catch {
			if (looksLikeCipher(raw.replace(/\s+/g, ''))) {
				map.set('clipboard', raw);
			}
		}
		if (!map.size) {
			vscode.window.showWarningMessage('剪贴板里没有找到章节密文（应以 32 位十六进制开头）。');
			return;
		}
		const { text, parts, skipped } = decodeChapter(map);
		log(`[decode] ${map.size} 段密文 → ${text.length} 字`);
		for (const p of parts) {
			log(`[decode]   ${p.key} 解出 ${p.chars} 字符`);
		}
		if (skipped.length) {
			log(`[decode]   跳过 ${skipped.join(', ')}`);
		}
		if (!text) {
			vscode.window.showErrorMessage('没能解出正文，详情见日志。');
			showLog();
			return;
		}
		log(`[decode] 开头: ${text.replace(/\s+/g, ' ').slice(0, 100)}`);
		const doc = await vscode.workspace.openTextDocument({ content: text });
		await vscode.window.showTextDocument(doc, { preview: false });
	});

	register('weread.showLog', () => showLog());

	register('weread.debugApi', async () => {
		const endpoints: Array<[string, string, Record<string, string | number>?]> = [
			['书架', '/web/shelf/sync', { synckey: 0, lectureSynckey: 0 }],
			['书籍详情', '/web/book/info'],
			['阅读进度', '/web/book/getProgress'],
			['划线', '/web/book/bookmarklist'],
			['想法', '/web/review/list', { listType: 11, mine: 1, syncKey: 0 }],
		];
		const picked = await vscode.window.showQuickPick(
			endpoints.map(([label]) => label),
			{ title: '选择要诊断的接口' }
		);
		if (!picked) {
			return;
		}
		const target = endpoints.find(([label]) => label === picked)!;
		let bookId = reader.currentBookId;
		if (!bookId) {
			bookId = await vscode.window.showInputBox({ title: 'bookId', prompt: '留空则只测书架' });
		}
		const query = { ...(target[2] ?? {}) } as Record<string, string | number>;
		if (target[1] !== '/web/shelf/sync' && bookId) {
			query.bookId = bookId;
		}
		try {
			log(`[api] GET ${target[1]} ${JSON.stringify(query)}`);
			const raw = await api.rawGet(target[1], query);
			logBlock(`接口返回 ${target[1]}`, raw);
			const text = JSON.stringify(raw, null, 2);
			const doc = await vscode.workspace.openTextDocument({ language: 'json', content: text });
			await vscode.window.showTextDocument(doc, { preview: false });
		} catch (err) {
			showLog();
			vscode.window.showErrorMessage(`请求失败: ${errText(err)}`);
		}
	});

	browserCleanup = async () => {
		await reader.stop();
		await closeBrowser();
	};
	context.subscriptions.push({ dispose: () => void browserCleanup?.() });

	// 已登录就预热书架，让侧边栏一打开就有内容
	void session.get().then((creds) => {
		if (creds) {
			void shelf.refresh();
		}
	});
}

export async function deactivate(): Promise<void> {
	// 扩展宿主关闭时强制收掉浏览器，别留 chromium 子进程
	await browserCleanup?.().catch(() => undefined);
	await closeBrowser(true).catch(() => undefined);
}

/** 命令可能从命令面板（无参）、视图标题（无参）或树节点右键（BookNode）触发 */
function argBookId(input: unknown): string | undefined {
	if (typeof input === 'string' && input) {
		return input;
	}
	if (input && typeof input === 'object') {
		const node = input as { bookId?: unknown; book?: { bookId?: unknown } };
		if (typeof node.bookId === 'string') {
			return node.bookId;
		}
		if (node.book && typeof node.book.bookId === 'string') {
			return node.book.bookId;
		}
	}
	return undefined;
}

/** 秒级时间戳 → 「11-30 13:56」 */
function stamp(seconds: number): string {
	const d = new Date(seconds * 1000);
	if (Number.isNaN(d.getTime())) {
		return '未知时间';
	}
	const pad = (n: number) => String(n).padStart(2, '0');
	return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 导出目录：globalStorage/export，避免污染工作区 */
function exportDir(context: vscode.ExtensionContext): string {
	const dir = path.join(context.globalStorageUri.fsPath, 'export');
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function safeName(input: string): string {
	return (
		input
			.replace(/[\\/:*?"<>|\r\n]/g, '_')
			.replace(/\s+/g, ' ')
			.trim()
			.slice(0, 80) || 'weread'
	);
}

function errText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}
