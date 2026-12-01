/** 导出用的统一数据结构：不管来源是微信读书缓存还是本地文件，都先整成这个再渲染 */
export interface ExportChapter {
	/** 目录里的序号，1 起 */
	index: number;
	title: string;
	/** 已规整的正文，段落间用空行 */
	text: string;
	/** 这章不完整（只抓到试读片段 / 缺字） */
	partial?: boolean;
	chars?: number;
	expected?: number;
}

export interface ExportBook {
	title: string;
	author: string;
	chapters: ExportChapter[];
	/** 目录总章数（用于「导出 42/397 章」这种说明） */
	totalChapters: number;
	/** 目录里有、但没缓存到 */
	missing: string[];
	/** 缓存了但解码成乱码、已跳过 */
	corrupt: string[];
	/** 全书缺字处数（□） */
	gaps: number;
	exportedAt: Date;
	/** 来源说明，写进文件头 */
	source: string;
	/** 章节标题前是否带序号 */
	numbering: boolean;
}

export type ExportFormatId = 'markdown' | 'text' | 'html' | 'epub' | 'json';

export interface ExportFormat {
	id: ExportFormatId;
	label: string;
	description: string;
	/** 保存对话框里的扩展名（不带点） */
	ext: string;
	/** 保存对话框里的过滤器名 */
	filterName: string;
	/** 纯二进制（epub），不能当文本打开 */
	binary?: boolean;
}
