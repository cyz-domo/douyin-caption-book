import type { ArticleDTO } from "./types.ts";

const MAX_INLINE_MEDIA_BYTES = 35 * 1024 * 1024;

function escapeHtml(text: string): string {
	return String(text || "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function splitLongParagraph(para: string, maxChars = 160): string[] {
	if (para.length <= maxChars) return [para];
	const sentences = para.split(/(?<=[。！？!?])\s*/);
	const chunks: string[] = [];
	let buf = "";
	for (const s of sentences) {
		if (!s) continue;
		if (buf && buf.length + s.length > maxChars) {
			chunks.push(buf.trim());
			buf = s;
		} else {
			buf += s;
		}
	}
	if (buf.trim()) chunks.push(buf.trim());
	return chunks.length ? chunks : [para];
}

export function cleanDouyinText(
	rawDesc: string,
	cleanTags = true,
	autoParagraph = true,
): string {
	let text = (rawDesc || "").replace(/\r\n/g, "\n").trim();
	if (!text) return "";

	const lines = text.split("\n");
	const cleanedLines: string[] = [];
	for (const line of lines) {
		let s = line.trim();
		if (cleanTags) {
			s = s.replace(/(?:^|\s)[#＃][^\s#＃]+/g, "").trim();
			s = s.replace(/(?:^|\s)@[^\s@]+/g, "").trim();
		}
		if (s) {
			if (autoParagraph) {
				cleanedLines.push(...splitLongParagraph(s));
			} else {
				cleanedLines.push(s);
			}
		}
	}
	text = cleanedLines.join("\n\n");
	text = text.replace(/\n{3,}/g, "\n\n").trim();
	return text;
}

export function extractTitle(rawDesc: string, fallback = "未命名作品"): string {
	const cleaned = cleanDouyinText(rawDesc, true);
	if (!cleaned) return fallback;

	const firstLine = cleaned.split("\n", 1)[0].trim();
	if (firstLine.length <= 36) {
		return firstLine.replace(/[，。；：、]+$/, "");
	}

	const m = /^(.{4,36}?)[。！？!?\n]/.exec(firstLine);
	if (m) return m[1].trim();

	return firstLine.slice(0, 32).replace(/[，。；：、]+$/, "") + "…";
}

export function formatChapterText(
	chapter: { custom_content?: string; raw_desc?: string },
	cleanTags: boolean,
	autoParagraph = true,
): string {
	const custom = (chapter.custom_content || "").trim();
	if (custom) return custom;
	return cleanDouyinText(chapter.raw_desc || "", cleanTags, autoParagraph);
}

export function formatChapterTitle(chapter: {
	custom_title?: string;
	title?: string;
	raw_desc?: string;
}): string {
	const custom = (chapter.custom_title || "").trim();
	if (custom) return custom;
	return chapter.title || extractTitle(chapter.raw_desc || "");
}

export function exportMarkdown(article: ArticleDTO): string {
	const cleanTags = Boolean(article.clean_tags);
	const autoParagraph = Boolean(article.auto_paragraph);
	const chapters = article.chapters || [];

	const parts: string[] = [`# ${article.title}\n`];
	if (article.subtitle) parts.push(`> ${article.subtitle}\n`);
	if (article.author_name) parts.push(`**作者**：${article.author_name}\n`);

	chapters.forEach((ch, index) => {
		const idx = index + 1;
		const chTitle = formatChapterTitle(ch);
		const chBody = formatChapterText(ch, cleanTags, autoParagraph);
		if (chapters.length > 1) {
			parts.push(`\n## ${idx}. ${chTitle}\n`);
		}
		const coverSrc = ch.cover_path || (ch.images && ch.images[0]) || "";
		if (coverSrc) {
			parts.push(`\n![封面](${coverSrc})\n`);
		}
		if (chBody) {
			parts.push(`\n${chBody}\n`);
		}
	});

	return parts.join("\n").trim() + "\n";
}

function bytesToBase64(bytes: Uint8Array): string {
	const chunkSize = 0x8000;
	let binary = "";
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const chunk = bytes.subarray(i, i + chunkSize);
		binary += String.fromCharCode(...chunk);
	}
	return btoa(binary);
}

async function r2CoverToDataUri(
	bucket: R2Bucket,
	relMediaUrl: string,
	budget: { used: number; limit: number },
): Promise<string> {
	if (!relMediaUrl || !relMediaUrl.startsWith("/media/")) return "";
	const key = relMediaUrl.slice("/media/".length);
	if (!key || key.includes("..")) return "";

	const obj = await bucket.get(key);
	if (!obj) return "";
	if (budget.used + obj.size > budget.limit) {
		return "";
	}
	budget.used += obj.size;

	const lower = key.toLowerCase();
	const mime = lower.endsWith(".webp")
		? "image/webp"
		: lower.endsWith(".png")
			? "image/png"
			: lower.endsWith(".jpg") || lower.endsWith(".jpeg")
				? "image/jpeg"
				: obj.httpMetadata?.contentType || "application/octet-stream";
	const buf = new Uint8Array(await obj.arrayBuffer());
	return `data:${mime};base64,${bytesToBase64(buf)}`;
}

export async function exportStandaloneHtml(
	article: ArticleDTO,
	bucket: R2Bucket,
): Promise<string> {
	const cleanTags = Boolean(article.clean_tags);
	const autoParagraph = Boolean(article.auto_paragraph);
	const paragraphIndent = Boolean(article.paragraph_indent);
	const chapters = article.chapters || [];
	const budget = { used: 0, limit: MAX_INLINE_MEDIA_BYTES };

	const chapterBlocks: string[] = [];
	for (let i = 0; i < chapters.length; i += 1) {
		const ch = chapters[i];
		const idx = i + 1;
		const chTitle = escapeHtml(formatChapterTitle(ch));
		const chBody = formatChapterText(ch, cleanTags, autoParagraph);
		const paragraphs = chBody
			.split("\n\n")
			.filter((p) => p.trim())
			.map((p) => `<p>${escapeHtml(p)}</p>`)
			.join("");

		const coverSrc = ch.cover_path || (ch.images && ch.images[0]) || "";
		const coverUri = await r2CoverToDataUri(bucket, coverSrc, budget);
		const coverHtml = coverUri
			? `<img class="cover" src="${coverUri}" alt="封面" />`
			: "";

		const heading = chapters.length > 1 ? `<h2>${idx}. ${chTitle}</h2>` : "";
		chapterBlocks.push(
			`<section class="chapter">${heading}${coverHtml}<div class="prose">${paragraphs}</div></section>`,
		);
	}

	const title = escapeHtml(article.title);
	const author = escapeHtml(article.author_name || "");
	const subtitle = escapeHtml(article.subtitle || "");
	const marginBottom = paragraphIndent ? "0.55em" : "0.85em";
	const indentCss = paragraphIndent ? "text-indent: 2em;" : "";

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${title}</title>
<style>
  body { font-family: -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; background: #faf8f5; color: #2c2825; line-height: 1.85; margin: 0; padding: 32px 16px; }
  main { max-width: 740px; margin: 0 auto; background: #fff; padding: 48px 40px; border-radius: 16px; box-shadow: 0 8px 30px rgba(0,0,0,.06); }
  h1 { font-size: 2rem; margin: 0 0 8px; line-height: 1.35; }
  .meta { color: #7a736c; font-size: 0.95rem; margin-bottom: 28px; }
  .chapter { margin-top: 36px; padding-top: 28px; border-top: 1px solid #eee9e2; }
  .chapter:first-of-type { margin-top: 0; padding-top: 0; border-top: none; }
  .cover { width: 100%; max-height: 420px; object-fit: cover; border-radius: 12px; margin: 16px 0; }
  .prose p { margin: 0 0 ${marginBottom}; font-size: 1.06rem; ${indentCss} }
  .prose p:last-child { margin-bottom: 0; }
</style>
</head>
<body>
<main>
  <h1>${title}</h1>
  <div class="meta">${author ? `作者：${author}` : ""}${subtitle ? ` · ${subtitle}` : ""}</div>
  ${chapterBlocks.join("")}
</main>
</body>
</html>`;
}
