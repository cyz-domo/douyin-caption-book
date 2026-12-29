import type {
	ArticleDTO,
	ArticleRow,
	ChapterDTO,
	ChapterJoinedRow,
	ChapterPreviewRow,
	CommentNode,
	CommentRow,
	WorkDTO,
	WorkRow,
} from "./types.ts";

const IN_CHUNK_SIZE = 80; // Keep well below D1's 100 bound-parameter limit

function nowIso(): string {
	return new Date().toISOString().slice(0, 19);
}

function parseJsonArray(raw: string | null | undefined): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter((item): item is string => typeof item === "string")
			: [];
	} catch {
		return [];
	}
}

function rowToWork(row: WorkRow): WorkDTO {
	const out: WorkDTO = {
		aweme_id: row.aweme_id,
		aweme_type: row.aweme_type,
		source_url: row.source_url,
		author_id: row.author_id || "",
		author_name: row.author_name || "",
		author_avatar: row.author_avatar || "",
		raw_desc: row.raw_desc || "",
		title: row.title || "",
		cover_url: row.cover_url || "",
		cover_path: row.cover_path || "",
		images: parseJsonArray(row.images_json),
		create_time: Number(row.create_time || 0),
		collected_at: row.collected_at || "",
	};
	if (row.comment_count !== undefined) {
		out.comment_count = Number(row.comment_count || 0);
	}
	if (row.published_count !== undefined) {
		out.published_count = Number(row.published_count || 0);
	}
	return out;
}

function rowToChapter(row: ChapterJoinedRow): ChapterDTO {
	return {
		...rowToWork(row),
		chapter_id: Number(row.chapter_id),
		chapter_order: Number(row.chapter_order || 0),
		custom_title: row.custom_title || "",
		custom_content: row.custom_content || "",
	};
}

function rowToArticle(row: ArticleRow): ArticleDTO {
	const out: ArticleDTO = {
		id: Number(row.id),
		title: row.title,
		subtitle: row.subtitle || "",
		author_name: row.author_name || "",
		cover_path: row.cover_path || "",
		clean_tags: Boolean(row.clean_tags),
		include_images: Boolean(row.include_images),
		auto_paragraph: row.auto_paragraph !== 0,
		paragraph_indent: Boolean(row.paragraph_indent),
		is_collection: Boolean(row.is_collection),
		created_at: row.created_at,
		updated_at: row.updated_at,
	};
	if (row.chapter_count !== undefined) {
		out.chapter_count = Number(row.chapter_count || 0);
	}
	return out;
}

export async function listWorks(
	db: D1Database,
	authorId?: string | null,
): Promise<WorkDTO[]> {
	const stmt = authorId
		? db
				.prepare(
					`SELECT w.*,
					        COALESCE(cc.comment_count, 0) AS comment_count,
					        COALESCE(pc.published_count, 0) AS published_count
					 FROM works w
					 LEFT JOIN (
					   SELECT aweme_id, COUNT(*) AS comment_count
					   FROM work_comments
					   GROUP BY aweme_id
					 ) cc ON w.aweme_id = cc.aweme_id
					 LEFT JOIN (
					   SELECT aweme_id, COUNT(*) AS published_count
					   FROM article_chapters
					   GROUP BY aweme_id
					 ) pc ON w.aweme_id = pc.aweme_id
					 WHERE w.author_id = ?
					 ORDER BY w.create_time DESC, w.collected_at DESC`,
				)
				.bind(authorId)
		: db.prepare(
				`SELECT w.*,
				        COALESCE(cc.comment_count, 0) AS comment_count,
				        COALESCE(pc.published_count, 0) AS published_count
				 FROM works w
				 LEFT JOIN (
				   SELECT aweme_id, COUNT(*) AS comment_count
				   FROM work_comments
				   GROUP BY aweme_id
				 ) cc ON w.aweme_id = cc.aweme_id
				 LEFT JOIN (
				   SELECT aweme_id, COUNT(*) AS published_count
				   FROM article_chapters
				   GROUP BY aweme_id
				 ) pc ON w.aweme_id = pc.aweme_id
				 ORDER BY w.collected_at DESC, w.create_time DESC`,
			);
	const res = await stmt.all<WorkRow>();
	return (res.results || []).map(rowToWork);
}

export async function getWork(
	db: D1Database,
	awemeId: string,
): Promise<WorkDTO | null> {
	const row = await db
		.prepare("SELECT * FROM works WHERE aweme_id = ?")
		.bind(awemeId)
		.first<WorkRow>();
	return row ? rowToWork(row) : null;
}

export async function updateWork(
	db: D1Database,
	awemeId: string,
	payload: { title?: string; raw_desc?: string; author_name?: string },
): Promise<WorkDTO | null> {
	const existing = await getWork(db, awemeId);
	if (!existing) return null;
	await db
		.prepare(
			"UPDATE works SET title = ?, raw_desc = ?, author_name = ? WHERE aweme_id = ?",
		)
		.bind(
			payload.title ?? existing.title,
			payload.raw_desc ?? existing.raw_desc,
			payload.author_name ?? existing.author_name,
			awemeId,
		)
		.run();
	return getWork(db, awemeId);
}

export async function deleteWork(
	env: Env,
	awemeId: string,
): Promise<boolean> {
	const existing = await getWork(env.DB, awemeId);
	if (!existing) return false;

	await env.DB.batch([
		env.DB.prepare("DELETE FROM article_chapters WHERE aweme_id = ?").bind(
			awemeId,
		),
		env.DB.prepare("DELETE FROM work_comments WHERE aweme_id = ?").bind(
			awemeId,
		),
		env.DB.prepare("DELETE FROM works WHERE aweme_id = ?").bind(awemeId),
	]);

	if (existing.cover_path && existing.cover_path.startsWith("/media/")) {
		const ref = await env.DB.prepare(
			"SELECT 1 AS found FROM works WHERE cover_path = ? LIMIT 1",
		)
			.bind(existing.cover_path)
			.first<{ found: number }>();
		if (!ref) {
			const r2Key = existing.cover_path.slice("/media/".length);
			if (r2Key && !r2Key.includes("..")) {
				await env.MEDIA.delete(r2Key);
			}
		}
	}
	return true;
}

export async function listArticles(db: D1Database): Promise<ArticleDTO[]> {
	const res = await db
		.prepare(
			`SELECT a.*, COUNT(c.id) AS chapter_count
			 FROM articles a
			 LEFT JOIN article_chapters c ON a.id = c.article_id
			 GROUP BY a.id
			 ORDER BY a.updated_at DESC`,
		)
		.all<ArticleRow>();
	return (res.results || []).map(rowToArticle);
}

export async function listArticleChapterPreviews(
	db: D1Database,
): Promise<Map<number, Array<{ custom_content: string; raw_desc: string; cover_path: string; images: string[] }>>> {
	const res = await db
		.prepare(
			`SELECT c.article_id, c.custom_content, w.raw_desc, w.cover_path, w.images_json
			 FROM article_chapters c
			 JOIN works w ON c.aweme_id = w.aweme_id
			 ORDER BY c.article_id ASC, c.chapter_order ASC, c.id ASC`,
		)
		.all<ChapterPreviewRow>();

	const grouped = new Map<
		number,
		Array<{ custom_content: string; raw_desc: string; cover_path: string; images: string[] }>
	>();
	for (const r of res.results || []) {
		const artId = Number(r.article_id);
		const arr = grouped.get(artId) || [];
		arr.push({
			custom_content: r.custom_content || "",
			raw_desc: r.raw_desc || "",
			cover_path: r.cover_path || "",
			images: parseJsonArray(r.images_json),
		});
		grouped.set(artId, arr);
	}
	return grouped;
}

export async function getArticle(
	db: D1Database,
	articleId: number,
): Promise<ArticleDTO | null> {
	const row = await db
		.prepare("SELECT * FROM articles WHERE id = ?")
		.bind(articleId)
		.first<ArticleRow>();
	if (!row) return null;

	const chaps = await db
		.prepare(
			`SELECT c.id AS chapter_id, c.chapter_order, c.custom_title, c.custom_content, w.*
			 FROM article_chapters c
			 JOIN works w ON c.aweme_id = w.aweme_id
			 WHERE c.article_id = ?
			 ORDER BY c.chapter_order ASC, c.id ASC`,
		)
		.bind(articleId)
		.all<ChapterJoinedRow>();

	const article = rowToArticle(row);
	article.chapters = (chaps.results || []).map(rowToChapter);
	article.chapter_count = article.chapters.length;
	return article;
}

export async function getArticleChapterCounts(
	db: D1Database,
	awemeIds: string[],
): Promise<Map<string, number>> {
	const uniqueIds = Array.from(new Set(awemeIds.filter(Boolean)));
	const counts = new Map<string, number>();
	for (let i = 0; i < uniqueIds.length; i += IN_CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + IN_CHUNK_SIZE);
		const placeholders = chunk.map(() => "?").join(",");
		const res = await db
			.prepare(
				`SELECT aweme_id, COUNT(*) AS cnt
				 FROM work_comments
				 WHERE aweme_id IN (${placeholders})
				 GROUP BY aweme_id`,
			)
			.bind(...chunk)
			.all<{ aweme_id: string; cnt: number }>();
		for (const r of res.results || []) {
			counts.set(r.aweme_id, Number(r.cnt || 0));
		}
	}
	return counts;
}

export async function getArticleChapter(
	db: D1Database,
	articleId: number,
	chapterIndex: number,
): Promise<{ article: ArticleDTO; chapter: ChapterDTO; total: number } | null> {
	if (chapterIndex < 0) return null;
	const row = await db
		.prepare("SELECT * FROM articles WHERE id = ?")
		.bind(articleId)
		.first<ArticleRow>();
	if (!row) return null;

	const totalRow = await db
		.prepare("SELECT COUNT(*) AS cnt FROM article_chapters WHERE article_id = ?")
		.bind(articleId)
		.first<{ cnt: number }>();
	const total = Number(totalRow?.cnt || 0);
	if (chapterIndex >= total) return null;

	const chapRow = await db
		.prepare(
			`SELECT c.id AS chapter_id, c.chapter_order, c.custom_title, c.custom_content, w.*
			 FROM article_chapters c
			 JOIN works w ON c.aweme_id = w.aweme_id
			 WHERE c.article_id = ?
			 ORDER BY c.chapter_order ASC, c.id ASC
			 LIMIT 1 OFFSET ?`,
		)
		.bind(articleId, chapterIndex)
		.first<ChapterJoinedRow>();
	if (!chapRow) return null;

	return {
		article: rowToArticle(row),
		chapter: rowToChapter(chapRow),
		total,
	};
}

export async function createArticle(
	db: D1Database,
	input: {
		title: string;
		subtitle?: string;
		author_name?: string;
		aweme_ids: string[];
		cover_path?: string;
		clean_tags?: boolean;
		include_images?: boolean;
		auto_paragraph?: boolean;
		paragraph_indent?: boolean;
	},
): Promise<ArticleDTO> {
	const now = nowIso();
	const isCollection = input.aweme_ids.length > 1 ? 1 : 0;
	let coverPath = input.cover_path || "";
	let authorName = input.author_name || "";

	if (!coverPath && input.aweme_ids.length > 0) {
		const first = await db
			.prepare("SELECT cover_path, author_name FROM works WHERE aweme_id = ?")
			.bind(input.aweme_ids[0])
			.first<{ cover_path: string; author_name: string }>();
		if (first) {
			coverPath = first.cover_path || "";
			if (!authorName) authorName = first.author_name || "";
		}
	}

	const insertRes = await db
		.prepare(
			`INSERT INTO articles (
				title, subtitle, author_name, cover_path,
				clean_tags, include_images, auto_paragraph, paragraph_indent,
				is_collection, created_at, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			input.title,
			input.subtitle || "",
			authorName,
			coverPath,
			input.clean_tags === false ? 0 : 1,
			input.include_images ? 1 : 0,
			input.auto_paragraph === false ? 0 : 1,
			input.paragraph_indent ? 1 : 0,
			isCollection,
			now,
			now,
		)
		.run();

	const articleId = Number(insertRes.meta.last_row_id);
	const stmts = input.aweme_ids.map((aid, idx) =>
		db
			.prepare(
				"INSERT INTO article_chapters (article_id, aweme_id, chapter_order) VALUES (?, ?, ?)",
			)
			.bind(articleId, aid, idx),
	);
	for (let i = 0; i < stmts.length; i += 50) {
		await db.batch(stmts.slice(i, i + 50));
	}

	const created = await getArticle(db, articleId);
	if (!created) {
		throw new Error("创建文章失败");
	}
	return created;
}

export async function updateArticle(
	db: D1Database,
	articleId: number,
	payload: {
		title?: string;
		subtitle?: string;
		clean_tags?: boolean;
		include_images?: boolean;
		auto_paragraph?: boolean;
		paragraph_indent?: boolean;
		chapters?: Array<{
			chapter_id?: number;
			custom_title?: string;
			custom_content?: string;
		}>;
	},
): Promise<ArticleDTO | null> {
	const existing = await getArticle(db, articleId);
	if (!existing) return null;

	const stmts: D1PreparedStatement[] = [
		db
			.prepare(
				`UPDATE articles
				 SET title = ?, subtitle = ?, clean_tags = ?, include_images = ?,
				     auto_paragraph = ?, paragraph_indent = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.bind(
				payload.title ?? existing.title,
				payload.subtitle ?? existing.subtitle,
				(payload.clean_tags ?? existing.clean_tags) ? 1 : 0,
				(payload.include_images ?? existing.include_images) ? 1 : 0,
				(payload.auto_paragraph ?? existing.auto_paragraph) ? 1 : 0,
				(payload.paragraph_indent ?? existing.paragraph_indent) ? 1 : 0,
				nowIso(),
				articleId,
			),
	];

	if (Array.isArray(payload.chapters)) {
		payload.chapters.forEach((ch, idx) => {
			if (ch.chapter_id === undefined) return;
			stmts.push(
				db
					.prepare(
						`UPDATE article_chapters
						 SET chapter_order = ?, custom_title = ?, custom_content = ?
						 WHERE id = ? AND article_id = ?`,
					)
					.bind(
						idx,
						ch.custom_title ?? "",
						ch.custom_content ?? "",
						ch.chapter_id,
						articleId,
					),
			);
		});
	}

	for (let i = 0; i < stmts.length; i += 50) {
		await db.batch(stmts.slice(i, i + 50));
	}
	return getArticle(db, articleId);
}

export async function deleteArticle(
	db: D1Database,
	articleId: number,
): Promise<boolean> {
	const existing = await db
		.prepare("SELECT id FROM articles WHERE id = ?")
		.bind(articleId)
		.first<{ id: number }>();
	if (!existing) return false;
	await db.batch([
		db
			.prepare("DELETE FROM article_chapters WHERE article_id = ?")
			.bind(articleId),
		db.prepare("DELETE FROM articles WHERE id = ?").bind(articleId),
	]);
	return true;
}

export async function batchDeleteArticles(
	db: D1Database,
	articleIds: number[],
): Promise<number> {
	const uniqueIds = Array.from(new Set(articleIds.map((id) => Math.trunc(id))));
	let deleted = 0;
	for (let i = 0; i < uniqueIds.length; i += IN_CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + IN_CHUNK_SIZE);
		const placeholders = chunk.map(() => "?").join(",");
		const res = await db.batch([
			db
				.prepare(
					`DELETE FROM article_chapters WHERE article_id IN (${placeholders})`,
				)
				.bind(...chunk),
			db
				.prepare(`DELETE FROM articles WHERE id IN (${placeholders})`)
				.bind(...chunk),
		]);
		deleted += Number(res[1]?.meta?.changes || 0);
	}
	return deleted;
}

async function refreshArticleSummary(
	db: D1Database,
	articleId: number,
): Promise<void> {
	const row = await db
		.prepare("SELECT subtitle, cover_path FROM articles WHERE id = ?")
		.bind(articleId)
		.first<{ subtitle: string; cover_path: string }>();
	if (!row) return;

	const chaps = await db
		.prepare(
			`SELECT c.id, w.cover_path
			 FROM article_chapters c
			 JOIN works w ON c.aweme_id = w.aweme_id
			 WHERE c.article_id = ?
			 ORDER BY c.chapter_order ASC, c.id ASC`,
		)
		.bind(articleId)
		.all<{ id: number; cover_path: string }>();

	const chapRows = chaps.results || [];
	const total = chapRows.length;
	const reorderStmts = chapRows.map((cr, idx) =>
		db
			.prepare("UPDATE article_chapters SET chapter_order = ? WHERE id = ?")
			.bind(idx, cr.id),
	);

	let subtitle = row.subtitle || "";
	if (!subtitle || /^共\s*\d+\s*[篇章]$/.test(subtitle.trim())) {
		subtitle = total > 1 ? `共 ${total} 篇` : "";
	}
	let coverPath = row.cover_path || "";
	if (!coverPath && chapRows.length > 0) {
		coverPath = chapRows[0].cover_path || "";
	}

	reorderStmts.push(
		db
			.prepare(
				`UPDATE articles
				 SET is_collection = ?, subtitle = ?, cover_path = ?, updated_at = ?
				 WHERE id = ?`,
			)
			.bind(total > 1 ? 1 : 0, subtitle, coverPath, nowIso(), articleId),
	);

	for (let i = 0; i < reorderStmts.length; i += 50) {
		await db.batch(reorderStmts.slice(i, i + 50));
	}
}

export async function addArticleChapters(
	db: D1Database,
	articleId: number,
	awemeIds: string[],
): Promise<ArticleDTO | null> {
	if (!(await getArticle(db, articleId))) return null;

	const existingRes = await db
		.prepare(
			"SELECT aweme_id, chapter_order FROM article_chapters WHERE article_id = ?",
		)
		.bind(articleId)
		.all<{ aweme_id: string; chapter_order: number }>();

	const existingIds = new Set<string>();
	let maxOrder = -1;
	for (const r of existingRes.results || []) {
		existingIds.add(r.aweme_id);
		if (r.chapter_order > maxOrder) maxOrder = r.chapter_order;
	}

	const uniqueToCheck = Array.from(new Set(awemeIds)).filter(
		(aid) => !existingIds.has(aid),
	);
	const validIds = new Set<string>();
	for (let i = 0; i < uniqueToCheck.length; i += IN_CHUNK_SIZE) {
		const chunk = uniqueToCheck.slice(i, i + IN_CHUNK_SIZE);
		const placeholders = chunk.map(() => "?").join(",");
		const found = await db
			.prepare(`SELECT aweme_id FROM works WHERE aweme_id IN (${placeholders})`)
			.bind(...chunk)
			.all<{ aweme_id: string }>();
		for (const r of found.results || []) validIds.add(r.aweme_id);
	}

	let nextOrder = maxOrder + 1;
	const stmts: D1PreparedStatement[] = [];
	for (const aid of uniqueToCheck) {
		if (!validIds.has(aid)) continue;
		stmts.push(
			db
				.prepare(
					"INSERT INTO article_chapters (article_id, aweme_id, chapter_order) VALUES (?, ?, ?)",
				)
				.bind(articleId, aid, nextOrder),
		);
		nextOrder += 1;
	}
	for (let i = 0; i < stmts.length; i += 50) {
		await db.batch(stmts.slice(i, i + 50));
	}

	await refreshArticleSummary(db, articleId);
	return getArticle(db, articleId);
}

export async function removeArticleChapters(
	db: D1Database,
	articleId: number,
	chapterIds: number[],
): Promise<ArticleDTO | null> {
	if (!(await getArticle(db, articleId))) return null;
	const uniqueIds = Array.from(new Set(chapterIds.map((id) => Math.trunc(id))));
	for (let i = 0; i < uniqueIds.length; i += IN_CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + IN_CHUNK_SIZE);
		const placeholders = chunk.map(() => "?").join(",");
		await db
			.prepare(
				`DELETE FROM article_chapters WHERE article_id = ? AND id IN (${placeholders})`,
			)
			.bind(articleId, ...chunk)
			.run();
	}
	await refreshArticleSummary(db, articleId);
	return getArticle(db, articleId);
}

export async function sortArticleChapters(
	db: D1Database,
	articleId: number,
	mode: "time_asc" | "time_desc",
): Promise<ArticleDTO | null> {
	if (!(await getArticle(db, articleId))) return null;
	const orderSql = mode === "time_desc" ? "DESC" : "ASC";
	const res = await db
		.prepare(
			`SELECT c.id
			 FROM article_chapters c
			 JOIN works w ON c.aweme_id = w.aweme_id
			 WHERE c.article_id = ?
			 ORDER BY w.create_time ${orderSql}, c.id ASC`,
		)
		.bind(articleId)
		.all<{ id: number }>();

	const stmts = (res.results || []).map((r, idx) =>
		db
			.prepare("UPDATE article_chapters SET chapter_order = ? WHERE id = ?")
			.bind(idx, r.id),
	);
	stmts.push(
		db
			.prepare("UPDATE articles SET updated_at = ? WHERE id = ?")
			.bind(nowIso(), articleId),
	);
	for (let i = 0; i < stmts.length; i += 50) {
		await db.batch(stmts.slice(i, i + 50));
	}
	return getArticle(db, articleId);
}

function buildCommentTrees(
	rows: CommentRow[],
	awemeIds: string[],
): Map<string, { tree: CommentNode[]; count: number }> {
	const topByWork = new Map<string, CommentNode[]>();
	const mapByWork = new Map<string, Map<string, CommentNode>>();
	const childrenByWork = new Map<string, CommentNode[]>();
	const counts = new Map<string, number>();

	for (const aid of awemeIds) {
		topByWork.set(aid, []);
		mapByWork.set(aid, new Map());
		childrenByWork.set(aid, []);
		counts.set(aid, 0);
	}

	for (const r of rows) {
		const aid = r.aweme_id;
		counts.set(aid, (counts.get(aid) || 0) + 1);
		const node: CommentNode = {
			cid: r.cid,
			aweme_id: aid,
			parent_cid: r.parent_cid || "",
			reply_to_nickname: r.reply_to_nickname || "",
			user_nickname: r.user_nickname || "",
			user_sec_uid: r.user_sec_uid || "",
			is_author: Boolean(r.is_author),
			is_pinned: Boolean(r.is_pinned),
			author_digged: Boolean(r.author_digged),
			text: r.text || "",
			digg_count: Number(r.digg_count || 0),
			ip_label: r.ip_label || "",
			create_time: Number(r.create_time || 0),
			reply_total: Number(r.reply_total || 0),
			sort_order: Number(r.sort_order || 0),
		};
		if (!node.parent_cid) {
			node.replies = [];
			topByWork.get(aid)?.push(node);
			mapByWork.get(aid)?.set(node.cid, node);
		} else {
			childrenByWork.get(aid)?.push(node);
		}
	}

	const result = new Map<string, { tree: CommentNode[]; count: number }>();
	for (const aid of awemeIds) {
		const children = childrenByWork.get(aid) || [];
		children.sort(
			(a, b) => a.create_time - b.create_time || a.sort_order - b.sort_order,
		);
		const byCid = mapByWork.get(aid) || new Map<string, CommentNode>();
		for (const ch of children) {
			const parent = byCid.get(ch.parent_cid);
			if (parent && parent.replies) {
				parent.replies.push(ch);
			}
		}
		result.set(aid, {
			tree: topByWork.get(aid) || [],
			count: counts.get(aid) || 0,
		});
	}
	return result;
}

export async function listCommentsForWorks(
	db: D1Database,
	awemeIds: string[],
): Promise<Map<string, { tree: CommentNode[]; count: number }>> {
	const uniqueIds = Array.from(new Set(awemeIds.filter(Boolean)));
	if (!uniqueIds.length) return new Map();

	const rows: CommentRow[] = [];
	for (let i = 0; i < uniqueIds.length; i += IN_CHUNK_SIZE) {
		const chunk = uniqueIds.slice(i, i + IN_CHUNK_SIZE);
		const placeholders = chunk.map(() => "?").join(",");
		const res = await db
			.prepare(
				`SELECT * FROM work_comments
				 WHERE aweme_id IN (${placeholders})
				 ORDER BY aweme_id ASC, is_pinned DESC, sort_order ASC, digg_count DESC`,
			)
			.bind(...chunk)
			.all<CommentRow>();
		rows.push(...(res.results || []));
	}
	return buildCommentTrees(rows, uniqueIds);
}

export async function listWorkComments(
	db: D1Database,
	awemeId: string,
): Promise<{ tree: CommentNode[]; count: number }> {
	const map = await listCommentsForWorks(db, [awemeId]);
	return map.get(awemeId) || { tree: [], count: 0 };
}

export async function deleteComment(
	db: D1Database,
	cid: string,
): Promise<boolean> {
	const res = await db
		.prepare("DELETE FROM work_comments WHERE cid = ? OR parent_cid = ?")
		.bind(cid, cid)
		.run();
	return Number(res.meta.changes || 0) > 0;
}

export async function getSyncManifest(
	env: Env,
): Promise<{
	works: Record<string, { collected_at: string; cover_path: string }>;
	articles: Record<string, { updated_at: string }>;
	comment_counts: Record<string, number>;
	covers: string[];
}> {
	const [worksRes, articlesRes, commentsRes] = await Promise.all([
		env.DB.prepare(
			"SELECT aweme_id, collected_at, cover_path FROM works",
		).all<{ aweme_id: string; collected_at: string; cover_path: string }>(),
		env.DB.prepare("SELECT id, updated_at FROM articles").all<{
			id: number;
			updated_at: string;
		}>(),
		env.DB.prepare(
			"SELECT aweme_id, COUNT(*) AS cnt FROM work_comments GROUP BY aweme_id",
		).all<{ aweme_id: string; cnt: number }>(),
	]);

	const works: Record<string, { collected_at: string; cover_path: string }> = {};
	for (const r of worksRes.results || []) {
		works[r.aweme_id] = {
			collected_at: r.collected_at || "",
			cover_path: r.cover_path || "",
		};
	}

	const articles: Record<string, { updated_at: string }> = {};
	for (const r of articlesRes.results || []) {
		articles[String(r.id)] = { updated_at: r.updated_at || "" };
	}

	const comment_counts: Record<string, number> = {};
	for (const r of commentsRes.results || []) {
		comment_counts[r.aweme_id] = Number(r.cnt || 0);
	}

	const covers: string[] = [];
	let cursor: string | undefined;
	do {
		const listed = await env.MEDIA.list({
			prefix: "covers/",
			cursor,
			limit: 1000,
		});
		for (const obj of listed.objects) {
			if (obj.key.startsWith("covers/")) {
				covers.push(obj.key.slice("covers/".length));
			}
		}
		cursor = listed.truncated ? listed.cursor : undefined;
	} while (cursor);

	return { works, articles, comment_counts, covers };
}
