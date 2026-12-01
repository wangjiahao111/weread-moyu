export interface Creds {
	cookie: string;
	/** 与 cookie 绑定的 UA 指纹，请求时必须一致，否则服务端判定未登录 */
	ua: string;
	savedAt: number;
}

export interface ShelfBook {
	bookId: string;
	title: string;
	author: string;
	cover: string;
	/** 阅读进度 0-100 */
	progress: number;
	/** 单位秒 */
	readingTime: number;
	finishReading?: boolean;
	/** 网页阅读器使用的 encodeId，部分接口会直接给出 */
	encodeId?: string;
	/** 云端记录的「上次读到哪一章」 */
	lastChapterUid?: number;
	/** 该章内的字符偏移，用来定位到具体那几页 */
	lastOffset?: number;
	/** 进度更新时间（秒级时间戳），用来排「最近在读」 */
	updateTime?: number;
}

export interface Chapter {
	chapterUid: number;
	chapterIdx: number;
	title: string;
	level: number;
	wordCount?: number;
}

export interface BookInfo {
	bookId: string;
	title: string;
	author: string;
	cover: string;
	/** 例如 weread://reader?bookId=xxx&v=<encodeId> */
	deepLink?: string;
	encodeId?: string;
	publishTime?: string;
	isbn?: string;
	/** 0-1000 */
	newRating?: number;
}

export interface Bookmark {
	bookId: string;
	chapterUid: number;
	chapterName?: string;
	markText: string;
	range: string;
	colorStyle?: number;
	createTime?: number;
}

export interface Review {
	reviewId: string;
	abstract?: string;
	content: string;
	chapterName?: string;
	chapterUid?: number;
	createTime?: number;
}

export interface ReadingProgress {
	chapterUid: number;
	/** 章节内字符偏移，配合章节正文即可定位到具体段落 */
	chapterOffset: number;
	/** 章节序号（部分版本返回，1-based） */
	chapterIdx?: number;
	chapterTitle?: string;
	/** 0-100 */
	progress: number;
	updateTime?: number;
	/** 累计阅读时长（秒） */
	readingTime?: number;
}
