import * as auth from "./auth.ts";
import * as db from "./db.ts";
import * as mailer from "./mailer.ts";
import * as parser from "./parser.ts";
import * as readerAuth from "./readerAuth.ts";
import * as turnstile from "./turnstile.ts";
import type {
	ArticleDTO,
	ArticleSummaryDTO,
	ChapterDTO,
	PublicChapterDTO,
} from "./types.ts";

const SAFE_FILENAME_RE = /^[A-Za-z0-9_.-]+$/;
const SAFE_CID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_COVER_UPLOAD_BYTES = 10 * 1024 * 1024;
const CSP_HEADER =
	"default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com;";

function applySecurityHeaders(response: Response, forceNoStore = false): Response {
	const headers = new Headers(response.headers);
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("X-Frame-Options", "DENY");
	headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
	headers.set("Content-Security-Policy", CSP_HEADER);
	if (forceNoStore && !headers.has("Cache-Control")) {
		headers.set("Cache-Control", "no-store");
	}
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

function jsonNoStore(data: unknown, status = 200, extraHeaders?: HeadersInit): Response {
	const headers = new Headers(extraHeaders);
	headers.set("Content-Type", "application/json; charset=utf-8");
	headers.set("Cache-Control", "no-store");
	return applySecurityHeaders(
		new Response(JSON.stringify(data), { status, headers }),
	);
}

function jsonError(detail: string, status: number): Response {
	return jsonNoStore({ detail }, status);
}

async function computeEtag(body: string): Promise<string> {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(body),
	);
	const bytes = new Uint8Array(digest).subarray(0, 8);
	let hex = "";
	for (const b of bytes) hex += b.toString(16).padStart(2, "0");
	return `"${hex}"`;
}

async function jsonCached(
	request: Request,
	payload: unknown,
	maxAge = 60,
	sMaxage = 300,
): Promise<Response> {
	const body = JSON.stringify(payload);
	const etag = await computeEtag(body);
	const cacheControl = auth.hasAuthMaterial(request)
		? "private, no-store"
		: `public, max-age=${maxAge}, s-maxage=${sMaxage}, stale-while-revalidate=86400`;
	const headers = new Headers({
		"Content-Type": "application/json; charset=utf-8",
		ETag: etag,
		"Cache-Control": cacheControl,
		Vary: "Accept-Encoding, Cookie",
	});
	if (request.headers.get("if-none-match") === etag) {
		return applySecurityHeaders(new Response(null, { status: 304, headers }));
	}
	return applySecurityHeaders(new Response(body, { status: 200, headers }));
}

function countWords(text: string): number {
	return text.replace(/\s+/g, "").length;
}

function formatPublicChapter(
	ch: ChapterDTO,
	cleanTags: boolean,
	autoParagraph: boolean,
	comments: PublicChapterDTO["comments"],
	commentCount: number,
): PublicChapterDTO {
	const displayTitle = parser.formatChapterTitle(ch);
	const displayContent = parser.formatChapterText(ch, cleanTags, autoParagraph);
	return {
		chapter_id: ch.chapter_id,
		chapter_order: ch.chapter_order,
		aweme_id: ch.aweme_id,
		title: ch.title,
		display_title: displayTitle,
		display_content: displayContent,
		word_count: countWords(displayContent),
		source_url: ch.source_url,
		cover_path: ch.cover_path,
		images: ch.images || [],
		comment_count: commentCount,
		comments,
		create_time: ch.create_time,
		loaded: true,
	};
}

async function buildArticleSummary(
	database: D1Database,
	article: ArticleDTO,
): Promise<ArticleSummaryDTO> {
	const cleanTags = Boolean(article.clean_tags);
	const autoParagraph = Boolean(article.auto_paragraph);
	const rawChapters = article.chapters || [];
	const commentCounts = await db.getArticleChapterCounts(
		database,
		rawChapters.map((c) => c.aweme_id),
	);

	let totalWords = 0;
	const chapters: ArticleSummaryDTO["chapters"] = rawChapters.map((ch) => {
		const displayTitle = parser.formatChapterTitle(ch);
		const formattedText = parser.formatChapterText(ch, cleanTags, autoParagraph);
		const wordCount = countWords(formattedText);
		totalWords += wordCount;
		const flat = formattedText.replace(/\s+/g, " ").trim();
		const excerpt =
			flat.length > 72
				? `${flat.slice(0, 72).replace(/[，。；：、,. ]+$/, "")}…`
				: flat;
		return {
			chapter_id: ch.chapter_id,
			chapter_order: ch.chapter_order,
			aweme_id: ch.aweme_id,
			title: ch.title,
			display_title: displayTitle,
			excerpt,
			word_count: wordCount,
			comment_count: commentCounts.get(ch.aweme_id) || 0,
			create_time: ch.create_time,
			loaded: false,
		};
	});

	return {
		id: article.id,
		title: article.title,
		subtitle: article.subtitle,
		author_name: article.author_name,
		cover_path: article.cover_path,
		clean_tags: cleanTags,
		include_images: Boolean(article.include_images),
		auto_paragraph: autoParagraph,
		paragraph_indent: Boolean(article.paragraph_indent),
		is_collection: Boolean(article.is_collection),
		created_at: article.created_at,
		updated_at: article.updated_at,
		chapter_count: chapters.length,
		total_words: totalWords,
		chapters,
	};
}

async function hydrateArticle(
	database: D1Database,
	article: ArticleDTO,
): Promise<ArticleDTO> {
	const cleanTags = Boolean(article.clean_tags);
	const autoParagraph = Boolean(article.auto_paragraph);
	const chapters = article.chapters || [];
	const commentsMap = await db.listCommentsForWorks(
		database,
		chapters.map((c) => c.aweme_id),
	);
	for (const ch of chapters) {
		ch.display_title = parser.formatChapterTitle(ch);
		ch.display_content = parser.formatChapterText(ch, cleanTags, autoParagraph);
		const cInfo = commentsMap.get(ch.aweme_id);
		ch.comments = cInfo?.tree || [];
		ch.comment_count = cInfo?.count || 0;
	}
	return article;
}

async function readJsonBody<T>(request: Request): Promise<T | null> {
	try {
		return (await request.json()) as T;
	} catch {
		return null;
	}
}

async function handleMediaCover(
	request: Request,
	env: Env,
	filename: string,
): Promise<Response> {
	if (!SAFE_FILENAME_RE.test(filename) || filename.includes("..")) {
		return jsonError("无效的文件名", 400);
	}
	const key = `covers/${filename}`;
	const obj = await env.MEDIA.get(key);
	if (!obj) {
		return applySecurityHeaders(new Response("Not Found", { status: 404 }));
	}
	const headers = new Headers();
	const lower = filename.toLowerCase();
	const contentType = lower.endsWith(".webp")
		? "image/webp"
		: lower.endsWith(".png")
			? "image/png"
			: lower.endsWith(".jpg") || lower.endsWith(".jpeg")
				? "image/jpeg"
				: obj.httpMetadata?.contentType || "application/octet-stream";
	headers.set("Content-Type", contentType);
	headers.set("Cache-Control", "public, max-age=31536000, immutable");
	headers.set("ETag", obj.httpEtag);
	headers.set("Content-Length", String(obj.size));

	const inm = request.headers.get("if-none-match");
	if (inm && inm === obj.httpEtag) {
		return applySecurityHeaders(new Response(null, { status: 304, headers }));
	}
	return applySecurityHeaders(
		new Response(request.method === "HEAD" ? null : obj.body, {
			status: 200,
			headers,
		}),
	);
}

async function handleSyncWorks(
	request: Request,
	env: Env,
): Promise<Response> {
	const body = await readJsonBody<{ works?: Array<Record<string, unknown>> }>(
		request,
	);
	if (!body || !Array.isArray(body.works)) {
		return jsonError("无效的 works 载荷", 400);
	}
	const works = body.works.slice(0, 50);
	const stmts: D1PreparedStatement[] = [];
	for (const w of works) {
		const awemeId = String(w.aweme_id || "").trim();
		if (!awemeId) continue;
		const imagesJson =
			typeof w.images_json === "string"
				? w.images_json
				: JSON.stringify(Array.isArray(w.images) ? w.images : []);
		stmts.push(
			env.DB.prepare(
				`INSERT INTO works (
					aweme_id, aweme_type, source_url, author_id, author_name, author_avatar,
					raw_desc, title, cover_url, cover_path, images_json, create_time, collected_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(aweme_id) DO UPDATE SET
					aweme_type = excluded.aweme_type,
					source_url = excluded.source_url,
					author_id = excluded.author_id,
					author_name = excluded.author_name,
					author_avatar = excluded.author_avatar,
					raw_desc = excluded.raw_desc,
					title = excluded.title,
					cover_url = excluded.cover_url,
					cover_path = excluded.cover_path,
					images_json = excluded.images_json,
					create_time = excluded.create_time,
					collected_at = excluded.collected_at`,
			).bind(
				awemeId,
				String(w.aweme_type || "video"),
				String(w.source_url || ""),
				String(w.author_id || ""),
				String(w.author_name || ""),
				String(w.author_avatar || ""),
				String(w.raw_desc || ""),
				String(w.title || ""),
				String(w.cover_url || ""),
				String(w.cover_path || ""),
				imagesJson,
				Number(w.create_time || 0),
				String(w.collected_at || new Date().toISOString().slice(0, 19)),
			),
		);
	}
	if (stmts.length) {
		await env.DB.batch(stmts);
	}
	return jsonNoStore({ synced: stmts.length });
}

async function handleSyncArticles(
	request: Request,
	env: Env,
): Promise<Response> {
	const body = await readJsonBody<{
		articles?: Array<Record<string, unknown>>;
	}>(request);
	if (!body || !Array.isArray(body.articles)) {
		return jsonError("无效的 articles 载荷", 400);
	}

	let syncedCount = 0;
	for (const a of body.articles) {
		const id = Number(a.id);
		if (!Number.isInteger(id) || id <= 0) continue;
		const stmts: D1PreparedStatement[] = [
			env.DB.prepare(
				`INSERT INTO articles (
					id, title, subtitle, author_name, cover_path,
					clean_tags, include_images, auto_paragraph, paragraph_indent,
					is_collection, created_at, updated_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET
					title = excluded.title,
					subtitle = excluded.subtitle,
					author_name = excluded.author_name,
					cover_path = excluded.cover_path,
					clean_tags = excluded.clean_tags,
					include_images = excluded.include_images,
					auto_paragraph = excluded.auto_paragraph,
					paragraph_indent = excluded.paragraph_indent,
					is_collection = excluded.is_collection,
					created_at = excluded.created_at,
					updated_at = excluded.updated_at`,
			).bind(
				id,
				String(a.title || ""),
				String(a.subtitle || ""),
				String(a.author_name || ""),
				String(a.cover_path || ""),
				a.clean_tags ? 1 : 0,
				a.include_images ? 1 : 0,
				a.auto_paragraph === false || a.auto_paragraph === 0 ? 0 : 1,
				a.paragraph_indent ? 1 : 0,
				a.is_collection ? 1 : 0,
				String(a.created_at || new Date().toISOString().slice(0, 19)),
				String(a.updated_at || new Date().toISOString().slice(0, 19)),
			),
			env.DB.prepare("DELETE FROM article_chapters WHERE article_id = ?").bind(
				id,
			),
		];

		const chapters = Array.isArray(a.chapters) ? a.chapters : [];
		chapters.forEach((rawCh, idx) => {
			if (!rawCh || typeof rawCh !== "object") return;
			const ch = rawCh as Record<string, unknown>;
			const awemeId = String(ch.aweme_id || "").trim();
			if (!awemeId) return;
			stmts.push(
				env.DB.prepare(
					`INSERT INTO article_chapters (article_id, aweme_id, chapter_order, custom_title, custom_content)
					 VALUES (?, ?, ?, ?, ?)`,
				).bind(
					id,
					awemeId,
					Number.isFinite(Number(ch.chapter_order))
						? Number(ch.chapter_order)
						: idx,
					String(ch.custom_title || ""),
					String(ch.custom_content || ""),
				),
			);
		});

		for (let i = 0; i < stmts.length; i += 50) {
			await env.DB.batch(stmts.slice(i, i + 50));
		}
		syncedCount += 1;
	}

	return jsonNoStore({ synced: syncedCount });
}

async function handleSyncComments(
	request: Request,
	env: Env,
): Promise<Response> {
	const body = await readJsonBody<{
		aweme_id?: string;
		comments?: Array<Record<string, unknown>>;
	}>(request);
	if (!body || !body.aweme_id || !Array.isArray(body.comments)) {
		return jsonError("无效的 comments 载荷", 400);
	}
	const awemeId = String(body.aweme_id).trim();
	const deleteStmt = env.DB.prepare(
		"DELETE FROM work_comments WHERE aweme_id = ?",
	).bind(awemeId);

	const insertStmts: D1PreparedStatement[] = [];
	body.comments.forEach((c, idx) => {
		const cid = String(c.cid || "").trim();
		const text = String(c.text || "").trim();
		if (!cid || !text) return;
		insertStmts.push(
			env.DB.prepare(
				`INSERT OR REPLACE INTO work_comments (
					cid, aweme_id, parent_cid, reply_to_nickname,
					user_nickname, user_sec_uid, is_author, is_pinned,
					author_digged, text, digg_count, ip_label,
					create_time, reply_total, sort_order
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			).bind(
				cid,
				awemeId,
				String(c.parent_cid || ""),
				String(c.reply_to_nickname || ""),
				String(c.user_nickname || ""),
				String(c.user_sec_uid || ""),
				c.is_author ? 1 : 0,
				c.is_pinned ? 1 : 0,
				c.author_digged ? 1 : 0,
				text,
				Number(c.digg_count || 0),
				String(c.ip_label || ""),
				Number(c.create_time || 0),
				Number(c.reply_total || 0),
				Number.isFinite(Number(c.sort_order)) ? Number(c.sort_order) : idx,
			),
		);
	});

	await deleteStmt.run();
	for (let i = 0; i < insertStmts.length; i += 50) {
		await env.DB.batch(insertStmts.slice(i, i + 50));
	}
	return jsonNoStore({ aweme_id: awemeId, synced: insertStmts.length });
}

async function handleSyncCoverUpload(
	request: Request,
	env: Env,
	filename: string,
): Promise<Response> {
	if (!SAFE_FILENAME_RE.test(filename) || filename.includes("..")) {
		return jsonError("无效的封面文件名", 400);
	}
	const contentLength = Number(request.headers.get("content-length") || "0");
	if (contentLength > MAX_COVER_UPLOAD_BYTES) {
		return jsonError("封面文件过大", 413);
	}
	if (!request.body) {
		return jsonError("缺少文件体", 400);
	}
	const lower = filename.toLowerCase();
	const defaultType = lower.endsWith(".webp")
		? "image/webp"
		: lower.endsWith(".png")
			? "image/png"
			: "image/jpeg";
	const contentType = request.headers.get("content-type") || defaultType;

	await env.MEDIA.put(`covers/${filename}`, request.body, {
		httpMetadata: {
			contentType,
			cacheControl: "public, max-age=31536000, immutable",
		},
	});
	return jsonNoStore({ uploaded: filename, path: `/media/covers/${filename}` });
}

export default {
	async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;
		const method = request.method.toUpperCase();

		try {
			// ---------- R2 Cover Media ----------
			if (path.startsWith("/media/covers/") && (method === "GET" || method === "HEAD")) {
				const filename = decodeURIComponent(path.slice("/media/covers/".length));
				return await handleMediaCover(request, env, filename);
			}

			// ---------- Public Frontstage API ----------
			if (path === "/api/articles" && method === "GET") {
				const [articles, previews] = await Promise.all([
					db.listArticles(env.DB),
					db.listArticleChapterPreviews(env.DB),
				]);

				for (const a of articles) {
					const chs = previews.get(a.id) || [];
					const cleanTags = Boolean(a.clean_tags);
					const autoParagraph = Boolean(a.auto_paragraph);
					const formattedTexts = chs.map((ch) =>
						parser.formatChapterText(ch, cleanTags, autoParagraph),
					);
					const wordCount = formattedTexts.reduce(
						(sum, t) => sum + countWords(t),
						0,
					);
					const readMinutes =
						wordCount > 0 ? Math.max(1, Math.round(wordCount / 350)) : 1;

					let excerpt = "";
					const firstText = formattedTexts.find((t) => t.trim());
					if (firstText) {
						let candidate = firstText.trim();
						const titleNorm = (a.title || "").trim().replace(/…+$/, "");
						const nlIdx = candidate.indexOf("\n");
						if (nlIdx >= 0) {
							const firstLine = candidate.slice(0, nlIdx).trim();
							const rest = candidate.slice(nlIdx + 1).trim();
							if (titleNorm && firstLine === titleNorm && rest) {
								candidate = rest;
							}
						}
						const flat = candidate.replace(/\s+/g, " ").trim();
						excerpt =
							flat.length > 115
								? `${flat.slice(0, 115).replace(/[，。；：、,. ]+$/, "")}…`
								: flat;
					}

					if (!a.cover_path && chs.length > 0) {
						const firstCh = chs[0];
						const fallbackCover =
							firstCh.cover_path ||
							(firstCh.images.length > 0 ? firstCh.images[0] : "");
						if (fallbackCover) a.cover_path = fallbackCover;
					}

					a.word_count = wordCount;
					a.read_minutes = readMinutes;
					a.excerpt = excerpt;
				}

				return await jsonCached(request, { articles });
			}

			const artChapterMatch = /^\/api\/articles\/(\d+)\/chapters\/(\d+)$/.exec(path);
			if (artChapterMatch && method === "GET") {
				const articleId = Number(artChapterMatch[1]);
				const chapterIndex = Number(artChapterMatch[2]);
				const found = await db.getArticleChapter(env.DB, articleId, chapterIndex);
				if (!found) return jsonError("章节不存在", 404);
				const commentsMap = await db.listCommentsForWorks(env.DB, [
					found.chapter.aweme_id,
				]);
				const cInfo = commentsMap.get(found.chapter.aweme_id);
				const formatted = formatPublicChapter(
					found.chapter,
					Boolean(found.article.clean_tags),
					Boolean(found.article.auto_paragraph),
					cInfo?.tree || [],
					cInfo?.count || 0,
				);
				return await jsonCached(request, {
					article_id: articleId,
					chapter_index: chapterIndex,
					total_chapters: found.total,
					chapter: formatted,
				});
			}

			const artExportMatch = /^\/api\/articles\/(\d+)\/export$/.exec(path);
			if (artExportMatch && method === "GET") {
				const articleId = Number(artExportMatch[1]);
				const format = url.searchParams.get("format") || "html";
				if (format !== "html" && format !== "md") {
					return jsonError("不支持的导出格式", 400);
				}
				const article = await db.getArticle(env.DB, articleId);
				if (!article) return jsonError("文章不存在", 404);
				const safeName = encodeURIComponent(`${article.title}.${format}`);
				if (format === "md") {
					const content = parser.exportMarkdown(article);
					return applySecurityHeaders(
						new Response(content, {
							status: 200,
							headers: {
								"Content-Type": "text/markdown; charset=utf-8",
								"Content-Disposition": `attachment; filename*=UTF-8''${safeName}`,
							},
						}),
					);
				}
				const htmlContent = await parser.exportStandaloneHtml(
					article,
					env.MEDIA,
				);
				return applySecurityHeaders(
					new Response(htmlContent, {
						status: 200,
						headers: {
							"Content-Type": "text/html; charset=utf-8",
							"Content-Disposition": `attachment; filename*=UTF-8''${safeName}`,
						},
					}),
				);
			}

			const artIdMatch = /^\/api\/articles\/(\d+)$/.exec(path);
			if (artIdMatch && method === "GET") {
				const articleId = Number(artIdMatch[1]);
				const article = await db.getArticle(env.DB, articleId);
				if (!article) return jsonError("文章不存在", 404);
				const summaryParam = url.searchParams.get("summary");
				if (summaryParam === "1" || summaryParam === "true") {
					const summary = await buildArticleSummary(env.DB, article);
					return await jsonCached(request, { article: summary });
				}
				return await jsonCached(request, {
					article: await hydrateArticle(env.DB, article),
				});
			}

			// ---------- Public Reader Account & Progress Endpoints ----------
			if (path.startsWith("/api/reader/")) {
				const isHttps = url.protocol === "https:";
				if (path === "/api/reader/session" && method === "GET") {
					const [cfg, user, secInfo] = await Promise.all([
						mailer.getEmailConfig(env.DB),
						readerAuth.getReaderFromRequest(request, env),
						turnstile.getPublicSecurityInfo(env),
					]);
					return jsonNoStore({
						authenticated: Boolean(user),
						registration_enabled: cfg.registration_enabled,
						email_configured: mailer.isEmailConfigured(cfg),
						turnstile_enabled: secInfo.turnstile_enabled,
						turnstile_sitekey: secInfo.turnstile_sitekey,
						user,
					});
				}

				if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
					const csrfPublic = auth.verifyCsrfOrigin(request, {
						requireSameOrigin: false,
					});
					if (!csrfPublic.ok) {
						return jsonError(csrfPublic.detail || "跨站请求已被拒绝", 403);
					}
				}

				if (path === "/api/reader/send-code" && method === "POST") {
					const body = await readJsonBody<{
						email?: string;
						purpose?: string;
						turnstile_token?: string;
					}>(request);
					const purpose =
						body?.purpose === "reset_password" ? "reset_password" : "register";
					try {
						const res = await readerAuth.sendVerificationCode(
							env,
							body?.email || "",
							purpose,
							auth.getClientIp(request),
							body?.turnstile_token,
						);
						return jsonNoStore(res);
					} catch (err) {
						const e = err as { status?: number; detail?: string };
						return jsonError(
							e.detail || "验证码发送失败",
							typeof e.status === "number" ? e.status : 500,
						);
					}
				}

				if (path === "/api/reader/register" && method === "POST") {
					const body = await readJsonBody<{
						email?: string;
						code?: string;
						password?: string;
						nickname?: string;
					}>(request);
					try {
						const res = await readerAuth.registerReader(
							env,
							body || {},
							auth.getClientIp(request),
						);
						const token = await readerAuth.createReaderSessionToken(
							env,
							res.user,
							res.tokenVersion,
						);
						return jsonNoStore(
							{ authenticated: true, user: res.user },
							200,
							{ "Set-Cookie": readerAuth.buildReaderCookieHeader(token, isHttps) },
						);
					} catch (err) {
						const e = err as { status?: number; detail?: string };
						return jsonError(
							e.detail || "注册失败",
							typeof e.status === "number" ? e.status : 400,
						);
					}
				}

				if (path === "/api/reader/login" && method === "POST") {
					const body = await readJsonBody<{
						email?: string;
						password?: string;
						turnstile_token?: string;
					}>(request);
					try {
						const res = await readerAuth.loginReader(
							env,
							body || {},
							auth.getClientIp(request),
						);
						const token = await readerAuth.createReaderSessionToken(
							env,
							res.user,
							res.tokenVersion,
						);
						return jsonNoStore(
							{ authenticated: true, user: res.user },
							200,
							{ "Set-Cookie": readerAuth.buildReaderCookieHeader(token, isHttps) },
						);
					} catch (err) {
						const e = err as { status?: number; detail?: string };
						return jsonError(
							e.detail || "登录失败",
							typeof e.status === "number" ? e.status : 401,
						);
					}
				}

				if (path === "/api/reader/reset-password" && method === "POST") {
					const body = await readJsonBody<{
						email?: string;
						code?: string;
						new_password?: string;
					}>(request);
					try {
						await readerAuth.resetReaderPassword(
							env,
							body || {},
							auth.getClientIp(request),
						);
						return jsonNoStore({ reset: true });
					} catch (err) {
						const e = err as { status?: number; detail?: string };
						return jsonError(
							e.detail || "密码重置失败",
							typeof e.status === "number" ? e.status : 400,
						);
					}
				}

				if (path === "/api/reader/logout" && method === "POST") {
					return jsonNoStore({ authenticated: false }, 200, {
						"Set-Cookie": readerAuth.buildClearReaderCookieHeader(),
					});
				}

				// Protected reader routes (require dybook_reader_session + strict same-origin CSRF on mutations)
				const readerUser = await readerAuth.getReaderFromRequest(request, env);
				if (!readerUser) {
					return jsonError("请先登录阅读账户", 401);
				}

				if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
					const csrfStrict = auth.verifyCsrfOrigin(request, {
						requireSameOrigin: true,
					});
					if (!csrfStrict.ok) {
						return jsonError(csrfStrict.detail || "跨站请求已被拒绝", 403);
					}
				}

				if (path === "/api/reader/change-password" && method === "POST") {
					const body = await readJsonBody<{
						old_password?: string;
						new_password?: string;
					}>(request);
					try {
						const res = await readerAuth.changeReaderPassword(
							env,
							readerUser.id,
							body || {},
							auth.getClientIp(request),
						);
						const freshToken = await readerAuth.createReaderSessionToken(
							env,
							res.user,
							res.tokenVersion,
						);
						return jsonNoStore(
							{ updated: true },
							200,
							{
								"Set-Cookie": readerAuth.buildReaderCookieHeader(
									freshToken,
									isHttps,
								),
							},
						);
					} catch (err) {
						const e = err as { status?: number; detail?: string };
						return jsonError(
							e.detail || "密码修改失败",
							typeof e.status === "number" ? e.status : 400,
						);
					}
				}

				if (path === "/api/reader/progress" && method === "GET") {
					return jsonNoStore({
						items: await readerAuth.listReaderProgress(env.DB, readerUser.id),
					});
				}

				if (path === "/api/reader/progress/sync" && method === "POST") {
					const body = await readJsonBody<{
						items?: Array<{
							article_id?: number;
							chapter_idx?: number;
							chapter_title?: string;
							scroll_ratio?: number;
							updated_at?: number;
						}>;
					}>(request);
					const items = await readerAuth.mergeReaderProgress(
						env.DB,
						readerUser.id,
						Array.isArray(body?.items) ? body.items : [],
					);
					return jsonNoStore({ items });
				}

				const progMatch = /^\/api\/reader\/progress\/(\d+)$/.exec(path);
				if (progMatch) {
					const articleId = Number(progMatch[1]);
					if (method === "PUT" || method === "POST") {
						const body = await readJsonBody<{
							chapter_idx?: number;
							chapter_title?: string;
							scroll_ratio?: number;
							updated_at?: number;
						}>(request);
						if (!body) return jsonError("无效的进度数据", 400);
						const ok = await readerAuth.upsertReaderProgress(
							env.DB,
							readerUser.id,
							articleId,
							body,
						);
						if (!ok) return jsonError("文章不存在", 404);
						return jsonNoStore({ saved: true });
					}
					if (method === "DELETE") {
						const deleted = await readerAuth.deleteReaderProgress(
							env.DB,
							readerUser.id,
							articleId,
						);
						return jsonNoStore({ deleted });
					}
				}

				return jsonError("接口不存在", 404);
			}

			// ---------- Public Admin Auth Endpoints ----------
			if (path === "/api/admin/auth-config" && method === "GET") {
				return jsonNoStore(await turnstile.getPublicSecurityInfo(env));
			}

			if (path === "/api/admin/login" && method === "POST") {
				const csrf = auth.verifyCsrfOrigin(request, {
					requireSameOrigin: false,
				});
				if (!csrf.ok) {
					return jsonError(csrf.detail || "跨站请求已被拒绝", 403);
				}
				const body = await readJsonBody<{
					username?: string;
					password?: string;
					turnstile_token?: string;
				}>(request);
				if (!body?.username || !body?.password) {
					return jsonError("请输入用户名和密码", 400);
				}
				const clientIp = auth.getClientIp(request);
				const ts = await turnstile.verifyTurnstile(
					env,
					body.turnstile_token,
					"admin_login",
					clientIp,
				);
				if (!ts.ok) {
					return jsonError(ts.error || "人机验证失败", 403);
				}
				const cleanUser = body.username.trim();
				const buckets = [`admin_ip:${clientIp}`, `admin_acct:${cleanUser}`];
				const limit = await auth.checkMultiBucketLockout(env, buckets);
				if (limit.blocked) {
					return jsonError(
						`登录失败次数过多，请在 ${limit.remainingSeconds} 秒后再试`,
						429,
					);
				}
				let ok = false;
				try {
					ok = await auth.verifyAdminCredentials(
						env,
						cleanUser,
						body.password,
					);
				} catch (err) {
					if (err instanceof auth.AdminConfigError) {
						return jsonError(err.message, err.status);
					}
					throw err;
				}
				if (!ok) {
					const failRes = await auth.recordMultiBucketFailure(env, buckets);
					if (failRes.locked) {
						return jsonError(
							`登录失败次数过多，账户已被锁定 ${Math.ceil(failRes.lockoutSeconds / 60)} 分钟`,
							429,
						);
					}
					return jsonError("用户名或密码错误", 401);
				}
				await auth.clearMultiBucketFailures(env, buckets);
				const admin = await auth.ensureAdminAccount(env);
				const token = await auth.createSessionToken(
					env,
					admin.username,
					admin.token_version || 1,
				);
				const isHttps = url.protocol === "https:";
				return jsonNoStore(
					{ authenticated: true, username: admin.username },
					200,
					{ "Set-Cookie": auth.buildAdminCookieHeader(token, isHttps) },
				);
			}

			if (path === "/api/admin/logout" && method === "POST") {
				const csrf = auth.verifyCsrfOrigin(request, {
					requireSameOrigin: false,
				});
				if (!csrf.ok) {
					return jsonError(csrf.detail || "跨站请求已被拒绝", 403);
				}
				return jsonNoStore({ authenticated: false }, 200, {
					"Set-Cookie": auth.buildClearAdminCookieHeader(),
				});
			}

			// ---------- Protected Admin & Sync Endpoints ----------
			if (path.startsWith("/api/")) {
				const isProtected =
					path.startsWith("/api/admin/") ||
					path.startsWith("/api/works") ||
					path.startsWith("/api/comments/") ||
					path.startsWith("/api/sync/") ||
					(path.startsWith("/api/articles") && method !== "GET");

				if (isProtected) {
					const authRes = await auth.authenticateRequest(request, env);
					if (!authRes.username) {
						return jsonError(authRes.detail, authRes.status);
					}

					if (path === "/api/admin/session" && method === "GET") {
						return jsonNoStore({
							authenticated: true,
							username: authRes.username,
							scraper_enabled: false,
						});
					}

					if (path === "/api/admin/password" && method === "POST") {
						const clientIp = auth.getClientIp(request);
						const pwdFailBucket = `admin_pwd_ip:${clientIp}`;
						const quota = await auth.checkBucketQuota(
							env,
							pwdFailBucket,
							5,
							900,
						);
						if (!quota.allowed) {
							return jsonError("密码验证失败次数过多，请稍后再试", 429);
						}
						const body = await readJsonBody<{
							old_password?: string;
							new_password?: string;
						}>(request);
						if (!body?.old_password || !body?.new_password) {
							return jsonError("参数不完整", 400);
						}
						try {
							const updatedAdmin = await auth.updateAdminPassword(
								env,
								body.old_password,
								body.new_password,
							);
							await auth.clearMultiBucketFailures(env, [pwdFailBucket]);
							if (authRes.via === "cookie") {
								const freshToken = await auth.createSessionToken(
									env,
									updatedAdmin.username,
									updatedAdmin.token_version,
								);
								return jsonNoStore(
									{ updated: true },
									200,
									{
										"Set-Cookie": auth.buildAdminCookieHeader(
											freshToken,
											url.protocol === "https:",
										),
									},
								);
							}
							return jsonNoStore({ updated: true });
						} catch (err) {
							const msg = err instanceof Error ? err.message : "密码修改失败";
							if (msg === "原密码错误") {
								await auth.recordBucketEvent(env, pwdFailBucket);
							}
							return jsonError(msg, 400);
						}
					}

					if (path === "/api/admin/security-config") {
						if (method === "GET") {
							const secCfg = await turnstile.getSecurityConfig(env.DB);
							return jsonNoStore({
								...secCfg,
								turnstile_secret_configured: Boolean(
									(env.TURNSTILE_SECRET || "").trim(),
								),
							});
						}
						if (method === "POST") {
							const body = await readJsonBody<{
								turnstile_enabled?: boolean;
								turnstile_sitekey?: string;
								email_daily_limit_per_email?: number;
								email_daily_limit_global?: number;
							}>(request);
							if (!body) return jsonError("无效的请求体", 400);
							const updated = await turnstile.saveSecurityConfig(env.DB, body);
							return jsonNoStore({
								...updated,
								turnstile_secret_configured: Boolean(
									(env.TURNSTILE_SECRET || "").trim(),
								),
							});
						}
					}

					if (path === "/api/admin/token") {
						if (method === "GET") {
							return jsonNoStore({ configured: await auth.hasApiToken(env) });
						}
						if (method === "POST") {
							return jsonNoStore({ token: await auth.generateApiToken(env) });
						}
						if (method === "DELETE") {
							await auth.revokeApiToken(env);
							return jsonNoStore({ configured: false });
						}
					}

					if (path === "/api/admin/email-config") {
						if (method === "GET") {
							return jsonNoStore(
								await mailer.getPublicEmailConfigSummary(env.DB),
							);
						}
						if (method === "POST") {
							const body = await readJsonBody<{
								provider?: string;
								api_key?: string;
								clear_api_key?: boolean;
								from_email?: string;
								from_name?: string;
								webhook_url?: string;
								smtp_host?: string;
								smtp_port?: number | string;
								smtp_security?: string;
								smtp_user?: string;
								smtp_pass?: string;
								clear_smtp_pass?: boolean;
								smtp_accounts?: mailer.SmtpAccountInput[];
								registration_enabled?: boolean;
							}>(request);
							if (!body) return jsonError("无效的请求体", 400);
							try {
								return jsonNoStore(await mailer.saveEmailConfig(env.DB, body));
							} catch (err) {
								return jsonError(
									err instanceof Error ? err.message : "保存发信配置失败",
									400,
								);
							}
						}
					}

					if (path === "/api/admin/email-config/test" && method === "POST") {
						const body = await readJsonBody<{
							to?: string;
							smtp_account_id?: string;
						}>(request);
						const to = readerAuth.normalizeEmail(body?.to);
						if (!readerAuth.isValidEmail(to)) {
							return jsonError("请输入有效的测试收件邮箱", 400);
						}
						const cfg = await mailer.getEmailConfig(env.DB);
						try {
							const res = await mailer.sendTestEmail(
								env.DB,
								cfg,
								to,
								body?.smtp_account_id,
							);
							return jsonNoStore({ sent: true, to, via: res.via });
						} catch (err) {
							return jsonError(
								err instanceof Error ? err.message : "测试邮件发送失败",
								502,
							);
						}
					}

					if (path === "/api/admin/readers" && method === "GET") {
						return jsonNoStore({
							readers: await readerAuth.listAdminReaders(env.DB),
						});
					}

					const adminReaderMatch = /^\/api\/admin\/readers\/(\d+)$/.exec(path);
					if (adminReaderMatch && method === "DELETE") {
						const userId = Number(adminReaderMatch[1]);
						const deleted = await readerAuth.deleteAdminReader(env.DB, userId);
						if (!deleted) return jsonError("读者账户不存在", 404);
						return jsonNoStore({ deleted: true });
					}

					// Works management
					if (path === "/api/works" && method === "GET") {
						const authorId = url.searchParams.get("author_id");
						return jsonNoStore({
							works: await db.listWorks(env.DB, authorId),
						});
					}

					const workCommentsMatch = /^\/api\/works\/([^/]+)\/comments$/.exec(
						path,
					);
					if (workCommentsMatch && method === "GET") {
						const awemeId = decodeURIComponent(workCommentsMatch[1]);
						if (!(await db.getWork(env.DB, awemeId))) {
							return jsonError("作品不存在", 404);
						}
						const res = await db.listWorkComments(env.DB, awemeId);
						return jsonNoStore({
							aweme_id: awemeId,
							count: res.count,
							top_count: res.tree.length,
							comments: res.tree,
						});
					}

					const workIdMatch = /^\/api\/works\/([^/]+)$/.exec(path);
					if (workIdMatch) {
						const awemeId = decodeURIComponent(workIdMatch[1]);
						if (method === "PATCH") {
							const body = await readJsonBody<{
								title?: string;
								raw_desc?: string;
								author_name?: string;
							}>(request);
							if (!body) return jsonError("无效的请求体", 400);
							const updated = await db.updateWork(env.DB, awemeId, body);
							if (!updated) return jsonError("作品不存在", 404);
							return jsonNoStore({ work: updated });
						}
						if (method === "DELETE") {
							const deleted = await db.deleteWork(env, awemeId);
							if (!deleted) return jsonError("作品不存在", 404);
							return jsonNoStore({ deleted: true });
						}
					}

					const commentMatch = /^\/api\/comments\/([^/]+)$/.exec(path);
					if (commentMatch && method === "DELETE") {
						const cid = decodeURIComponent(commentMatch[1]);
						if (!SAFE_CID_RE.test(cid)) return jsonError("无效的评论 ID", 400);
						const deleted = await db.deleteComment(env.DB, cid);
						if (!deleted) return jsonError("评论不存在", 404);
						return jsonNoStore({ deleted: true });
					}

					// Articles management
					if (path === "/api/articles" && method === "POST") {
						const body = await readJsonBody<{
							title?: string;
							subtitle?: string;
							author_name?: string;
							aweme_ids?: string[];
							clean_tags?: boolean;
							auto_paragraph?: boolean;
							paragraph_indent?: boolean;
						}>(request);
						if (!body?.title || !Array.isArray(body.aweme_ids) || !body.aweme_ids.length) {
							return jsonError("请提供标题和至少一个作品 ID", 400);
						}
						for (const aid of body.aweme_ids) {
							if (!(await db.getWork(env.DB, aid))) {
								return jsonError(`作品 ${aid} 不存在`, 404);
							}
						}
						const article = await db.createArticle(env.DB, {
							title: body.title,
							subtitle: body.subtitle,
							author_name: body.author_name,
							aweme_ids: body.aweme_ids,
							clean_tags: body.clean_tags,
							include_images: false,
							auto_paragraph: body.auto_paragraph,
							paragraph_indent: body.paragraph_indent,
						});
						return jsonNoStore({ article });
					}

					if (path === "/api/articles/batch-delete" && method === "POST") {
						const body = await readJsonBody<{ article_ids?: number[] }>(
							request,
						);
						if (!body || !Array.isArray(body.article_ids) || !body.article_ids.length) {
							return jsonError("请提供要删除的文章 ID 列表", 400);
						}
						const deleted = await db.batchDeleteArticles(
							env.DB,
							body.article_ids,
						);
						return jsonNoStore({ deleted_count: deleted });
					}

					const chapActionMatch =
						/^\/api\/articles\/(\d+)\/chapters\/(add|remove|sort)$/.exec(path);
					if (chapActionMatch && method === "POST") {
						const articleId = Number(chapActionMatch[1]);
						const action = chapActionMatch[2];
						let updated: ArticleDTO | null = null;
						if (action === "add") {
							const body = await readJsonBody<{ aweme_ids?: string[] }>(
								request,
							);
							if (!body?.aweme_ids?.length) {
								return jsonError("请提供要追加的作品 ID 列表", 400);
							}
							updated = await db.addArticleChapters(
								env.DB,
								articleId,
								body.aweme_ids,
							);
						} else if (action === "remove") {
							const body = await readJsonBody<{ chapter_ids?: number[] }>(
								request,
							);
							if (!body?.chapter_ids?.length) {
								return jsonError("请提供要移出的章节 ID 列表", 400);
							}
							updated = await db.removeArticleChapters(
								env.DB,
								articleId,
								body.chapter_ids,
							);
						} else if (action === "sort") {
							const body = await readJsonBody<{ mode?: string }>(request);
							if (body?.mode !== "time_asc" && body?.mode !== "time_desc") {
								return jsonError("无效的排序模式", 400);
							}
							updated = await db.sortArticleChapters(
								env.DB,
								articleId,
								body.mode,
							);
						}
						if (!updated) return jsonError("文章不存在", 404);
						return jsonNoStore({
							article: await hydrateArticle(env.DB, updated),
						});
					}

					if (artIdMatch) {
						const articleId = Number(artIdMatch[1]);
						if (method === "PATCH") {
							const body = await readJsonBody<{
								title?: string;
								subtitle?: string;
								clean_tags?: boolean;
								auto_paragraph?: boolean;
								paragraph_indent?: boolean;
								chapters?: Array<{
									chapter_id?: number;
									custom_title?: string;
									custom_content?: string;
								}>;
							}>(request);
							if (!body) return jsonError("无效的请求体", 400);
							const updated = await db.updateArticle(env.DB, articleId, body);
							if (!updated) return jsonError("文章不存在", 404);
							return jsonNoStore({
								article: await hydrateArticle(env.DB, updated),
							});
						}
						if (method === "DELETE") {
							const deleted = await db.deleteArticle(env.DB, articleId);
							if (!deleted) return jsonError("文章不存在", 404);
							return jsonNoStore({ deleted: true });
						}
					}

					// Incremental Sync API
					if (path === "/api/sync/manifest" && method === "GET") {
						return jsonNoStore(await db.getSyncManifest(env));
					}
					if (path === "/api/sync/works" && method === "POST") {
						return await handleSyncWorks(request, env);
					}
					if (path === "/api/sync/articles" && method === "POST") {
						return await handleSyncArticles(request, env);
					}
					if (path === "/api/sync/comments" && method === "POST") {
						return await handleSyncComments(request, env);
					}
					const syncCoverMatch = /^\/api\/sync\/media\/covers\/([^/]+)$/.exec(
						path,
					);
					if (syncCoverMatch && method === "PUT") {
						const filename = decodeURIComponent(syncCoverMatch[1]);
						return await handleSyncCoverUpload(request, env, filename);
					}
				}

				return jsonError("接口不存在", 404);
			}

			// ---------- Static Assets Fallback ----------
			return applySecurityHeaders(await env.ASSETS.fetch(request));
		} catch (err) {
			console.error(
				JSON.stringify({
					event: "unhandled_error",
					method,
					path,
					error: err instanceof Error ? err.message : String(err),
				}),
			);
			return jsonError("服务器内部错误", 500);
		}
	},
} satisfies ExportedHandler<Env>;
