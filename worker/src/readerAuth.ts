import {
	checkBucketQuota,
	checkMultiBucketLockout,
	clearMultiBucketFailures,
	consumeFixedWindowQuota,
	getCookieValue,
	getSecretKey,
	hmacSha256Hex,
	nowIso,
	pbkdf2Hex,
	randomHex,
	recordBucketEvent,
	recordMultiBucketFailure,
	sha256Hex,
	timingSafeEqualStr,
} from "./auth.ts";
import {
	getEmailConfig,
	isEmailConfigured,
	sendVerificationEmail,
} from "./mailer.ts";
import { getSecurityConfig, verifyTurnstile } from "./turnstile.ts";

export const READER_SESSION_COOKIE = "dybook_reader_session";
export const READER_SESSION_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
const CODE_TTL_SECONDS = 600; // 10 minutes
const CODE_COOLDOWN_SECONDS = 60;
const CODE_MAX_PER_HOUR_IP = 10;
const CODE_MAX_ATTEMPTS = 5;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DUMMY_PBKDF2_SALT = "00112233445566778899aabbccddeeff";
const DUMMY_PBKDF2_HASH = "0".repeat(64);
const REGISTER_IP_LIMIT = 10;
const REGISTER_IP_WINDOW = 900;
const RESET_IP_LIMIT = 10;
const RESET_ACCT_LIMIT = 10;
const RESET_WINDOW = 900;
const CHANGE_PWD_USER_LIMIT = 5;
const CHANGE_PWD_IP_LIMIT = 10;
const CHANGE_PWD_WINDOW = 900;

export interface ReaderUserDTO {
	id: number;
	email: string;
	nickname: string;
	email_verified: boolean;
	created_at: string;
	last_login_at: string;
}

export interface ReaderAuthResult {
	user: ReaderUserDTO;
	tokenVersion: number;
}

export interface ReaderProgressItem {
	article_id: number;
	chapter_idx: number;
	chapter_title: string;
	scroll_ratio: number;
	updated_at: number;
	title: string;
	author_name: string;
	cover_path: string;
	chapter_count: number;
}

export interface ReaderHttpError {
	status: number;
	detail: string;
}

export function normalizeEmail(raw: string | undefined | null): string {
	return String(raw || "").trim().toLowerCase();
}

export function isValidEmail(email: string): boolean {
	return email.length <= 160 && EMAIL_RE.test(email);
}

function defaultNickname(email: string): string {
	const prefix = email.split("@")[0] || "读者";
	return prefix.slice(0, 24);
}

function generateSixDigitCode(): string {
	const buf = new Uint32Array(1);
	crypto.getRandomValues(buf);
	return String(buf[0] % 1_000_000).padStart(6, "0");
}

function toReaderDTO(row: {
	id: number;
	email: string;
	nickname: string;
	email_verified: number;
	created_at: string;
	last_login_at: string;
}): ReaderUserDTO {
	return {
		id: Number(row.id),
		email: row.email,
		nickname: row.nickname || defaultNickname(row.email),
		email_verified: Boolean(row.email_verified),
		created_at: row.created_at || "",
		last_login_at: row.last_login_at || "",
	};
}

export async function createReaderSessionToken(
	env: Env,
	user: ReaderUserDTO,
	tokenVersion = 1,
): Promise<string> {
	const exp = Math.floor(Date.now() / 1000) + READER_SESSION_TTL_SECONDS;
	const safeVer =
		Number.isInteger(tokenVersion) && tokenVersion >= 1 ? tokenVersion : 1;
	const payload = `reader|${user.id}|${user.email}|${safeVer}|${exp}`;
	const sig = await hmacSha256Hex(await getSecretKey(env), payload);
	return `${payload}|${sig}`;
}

export function buildReaderCookieHeader(token: string, isHttps: boolean): string {
	return `${READER_SESSION_COOKIE}=${encodeURIComponent(token)}; Max-Age=${READER_SESSION_TTL_SECONDS}; Path=/; HttpOnly; SameSite=Lax${isHttps ? "; Secure" : ""}`;
}

export function buildClearReaderCookieHeader(): string {
	return `${READER_SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;
}

export async function getReaderFromRequest(
	request: Request,
	env: Env,
): Promise<ReaderUserDTO | null> {
	const token = getCookieValue(request, READER_SESSION_COOKIE);
	if (!token) return null;
	const parts = token.split("|");
	if (parts.length !== 6 || parts[0] !== "reader") return null;
	const [, userIdStr, email, verStr, expStr, sig] = parts;
	const userId = Number.parseInt(userIdStr, 10);
	const ver = Number.parseInt(verStr, 10);
	const exp = Number.parseInt(expStr, 10);
	if (
		!Number.isInteger(userId) ||
		userId <= 0 ||
		!Number.isInteger(ver) ||
		ver < 1 ||
		!Number.isFinite(exp) ||
		exp < Math.floor(Date.now() / 1000)
	) {
		return null;
	}
	const payload = `reader|${userIdStr}|${email}|${verStr}|${expStr}`;
	const expected = await hmacSha256Hex(await getSecretKey(env), payload);
	if (!timingSafeEqualStr(sig, expected)) return null;

	const row = await env.DB.prepare(
		"SELECT id, email, nickname, email_verified, token_version, created_at, last_login_at FROM reader_users WHERE id = ? AND email = ?",
	)
		.bind(userId, email)
		.first<{
			id: number;
			email: string;
			nickname: string;
			email_verified: number;
			token_version: number;
			created_at: string;
			last_login_at: string;
		}>();
	if (!row) return null;
	if (Number(row.token_version || 1) !== ver) return null;
	return toReaderDTO(row);
}

export async function sendVerificationCode(
	env: Env,
	rawEmail: string,
	purpose: "register" | "reset_password",
	clientIp: string,
	turnstileToken?: string,
): Promise<{ sent: boolean; expires_in: number; message: string }> {
	const email = normalizeEmail(rawEmail);
	if (!isValidEmail(email)) {
		throw { status: 400, detail: "请输入有效的邮箱地址" } satisfies ReaderHttpError;
	}

	const ts = await verifyTurnstile(env, turnstileToken, "send_code", clientIp);
	if (!ts.ok) {
		throw {
			status: 403,
			detail: ts.error || "人机验证失败",
		} satisfies ReaderHttpError;
	}

	const [cfg, secCfg] = await Promise.all([
		getEmailConfig(env.DB),
		getSecurityConfig(env.DB),
	]);
	if (purpose === "register" && !cfg.registration_enabled) {
		throw { status: 403, detail: "当前站点暂未开放读者自注册" } satisfies ReaderHttpError;
	}
	if (!isEmailConfigured(cfg)) {
		throw {
			status: 503,
			detail: "站点尚未配置邮件发送服务，暂时无法发送验证码",
		} satisfies ReaderHttpError;
	}

	const now = Math.floor(Date.now() / 1000);

	// Opportunistically prune expired verification rows older than 24h
	await env.DB.prepare("DELETE FROM email_verifications WHERE expires_at < ?")
		.bind(now - 86400)
		.run();

	// Per-IP hourly limit (also counts reset attempts for unregistered emails via auth_rate_events)
	const ipBucket = `send_code_ip:${clientIp}`;
	const ipQuota = await consumeFixedWindowQuota(
		env,
		ipBucket,
		CODE_MAX_PER_HOUR_IP,
		3600,
	);
	if (!ipQuota.allowed) {
		throw {
			status: 429,
			detail: "当前网络请求验证码次数过多，请 1 小时后再试",
		} satisfies ReaderHttpError;
	}

	const ipCount = await env.DB.prepare(
		"SELECT COUNT(*) AS cnt FROM email_verifications WHERE client_ip = ? AND created_at > ?",
	)
		.bind(clientIp, now - 3600)
		.first<{ cnt: number }>();
	if (Number(ipCount?.cnt || 0) >= CODE_MAX_PER_HOUR_IP) {
		throw {
			status: 429,
			detail: "当前网络请求验证码次数过多，请 1 小时后再试",
		} satisfies ReaderHttpError;
	}

	// Global daily circuit breaker
	const globalDaily = await env.DB.prepare(
		"SELECT COUNT(*) AS cnt FROM email_verifications WHERE created_at > ?",
	)
		.bind(now - 86400)
		.first<{ cnt: number }>();
	if (Number(globalDaily?.cnt || 0) >= secCfg.email_daily_limit_global) {
		throw {
			status: 429,
			detail: "站点今日验证码发送配额已达上限，请明日再试",
		} satisfies ReaderHttpError;
	}

	// Per-email daily limit
	const emailDaily = await env.DB.prepare(
		"SELECT COUNT(*) AS cnt FROM email_verifications WHERE email = ? AND created_at > ?",
	)
		.bind(email, now - 86400)
		.first<{ cnt: number }>();
	if (Number(emailDaily?.cnt || 0) >= secCfg.email_daily_limit_per_email) {
		throw {
			status: 429,
			detail: "该邮箱今日验证码请求次数已达上限，请明日再试",
		} satisfies ReaderHttpError;
	}

	// Per-(email, purpose) 60s cooldown
	const recentForEmail = await env.DB.prepare(
		"SELECT created_at FROM email_verifications WHERE email = ? AND purpose = ? ORDER BY created_at DESC LIMIT 1",
	)
		.bind(email, purpose)
		.first<{ created_at: number }>();
	if (recentForEmail && now - recentForEmail.created_at < CODE_COOLDOWN_SECONDS) {
		const wait = CODE_COOLDOWN_SECONDS - (now - recentForEmail.created_at);
		throw {
			status: 429,
			detail: `发送过于频繁，请在 ${wait} 秒后再试`,
		} satisfies ReaderHttpError;
	}

	const existingUser = await env.DB.prepare(
		"SELECT id FROM reader_users WHERE email = ?",
	)
		.bind(email)
		.first<{ id: number }>();

	if (purpose === "register" && existingUser) {
		throw {
			status: 409,
			detail: "该邮箱已注册，请直接登录或使用找回密码",
		} satisfies ReaderHttpError;
	}

	const resetMsg =
		"如果该邮箱已注册，验证码已发送至邮箱，10 分钟内有效。若未收到，请检查「垃圾箱 / 垃圾邮件」文件夹。";
	if (purpose === "reset_password" && !existingUser) {
		return {
			sent: true,
			expires_in: CODE_TTL_SECONDS,
			message: resetMsg,
		};
	}

	const code = generateSixDigitCode();
	const codeHash = await sha256Hex(`${email}:${purpose}:${code}`);
	const insertRes = await env.DB.prepare(
		`INSERT INTO email_verifications (email, purpose, code_hash, expires_at, attempts, used, client_ip, created_at)
		 VALUES (?, ?, ?, ?, 0, 0, ?, ?)`,
	)
		.bind(email, purpose, codeHash, now + CODE_TTL_SECONDS, clientIp, now)
		.run();
	const rowId = Number(insertRes.meta.last_row_id);

	try {
		await sendVerificationEmail(env.DB, cfg, email, code, purpose);
	} catch (err) {
		await env.DB.prepare("DELETE FROM email_verifications WHERE id = ?")
			.bind(rowId)
			.run();
		throw {
			status: 502,
			detail: err instanceof Error ? err.message : "验证码邮件发送失败",
		} satisfies ReaderHttpError;
	}

	return {
		sent: true,
		expires_in: CODE_TTL_SECONDS,
		message:
			purpose === "reset_password"
				? resetMsg
				: "验证码已发送至邮箱，10 分钟内有效。若未收到，请检查「垃圾箱 / 垃圾邮件」文件夹。",
	};
}

async function consumeVerificationCode(
	db: D1Database,
	email: string,
	purpose: "register" | "reset_password",
	rawCode: string,
): Promise<void> {
	const code = String(rawCode || "").trim();
	if (!/^\d{6}$/.test(code)) {
		throw { status: 400, detail: "请输入 6 位数字验证码" } satisfies ReaderHttpError;
	}
	const now = Math.floor(Date.now() / 1000);
	const row = await db
		.prepare(
			`SELECT id, code_hash, attempts, expires_at
			 FROM email_verifications
			 WHERE email = ? AND purpose = ? AND used = 0
			 ORDER BY created_at DESC LIMIT 1`,
		)
		.bind(email, purpose)
		.first<{
			id: number;
			code_hash: string;
			attempts: number;
			expires_at: number;
		}>();

	if (!row || row.expires_at < now) {
		throw {
			status: 400,
			detail: "验证码已过期或不存在，请重新获取",
		} satisfies ReaderHttpError;
	}
	if (row.attempts >= CODE_MAX_ATTEMPTS) {
		throw {
			status: 400,
			detail: "验证码错误次数过多，请重新获取",
		} satisfies ReaderHttpError;
	}

	const expectedHash = await sha256Hex(`${email}:${purpose}:${code}`);
	if (!timingSafeEqualStr(expectedHash, row.code_hash)) {
		const nextAttempts = row.attempts + 1;
		await db
			.prepare(
				"UPDATE email_verifications SET attempts = ?, used = ? WHERE id = ?",
			)
			.bind(nextAttempts, nextAttempts >= CODE_MAX_ATTEMPTS ? 1 : 0, row.id)
			.run();
		throw { status: 400, detail: "验证码不正确" } satisfies ReaderHttpError;
	}

	await db
		.prepare("UPDATE email_verifications SET used = 1 WHERE id = ?")
		.bind(row.id)
		.run();
}

export async function registerReader(
	env: Env,
	input: { email?: string; code?: string; password?: string; nickname?: string },
	clientIp: string,
): Promise<ReaderAuthResult> {
	const ipQuota = await consumeFixedWindowQuota(
		env,
		`reader_reg_ip:${clientIp}`,
		REGISTER_IP_LIMIT,
		REGISTER_IP_WINDOW,
	);
	if (!ipQuota.allowed) {
		throw {
			status: 429,
			detail: "注册请求过于频繁，请稍后再试",
		} satisfies ReaderHttpError;
	}

	const cfg = await getEmailConfig(env.DB);
	if (!cfg.registration_enabled) {
		throw { status: 403, detail: "当前站点暂未开放读者自注册" } satisfies ReaderHttpError;
	}
	const email = normalizeEmail(input.email);
	if (!isValidEmail(email)) {
		throw { status: 400, detail: "请输入有效的邮箱地址" } satisfies ReaderHttpError;
	}
	const password = String(input.password || "");
	if (password.length < 6 || password.length > 128) {
		throw { status: 400, detail: "密码长度需在 6 到 128 位之间" } satisfies ReaderHttpError;
	}

	const existing = await env.DB.prepare(
		"SELECT id FROM reader_users WHERE email = ?",
	)
		.bind(email)
		.first<{ id: number }>();
	if (existing) {
		throw { status: 409, detail: "该邮箱已注册，请直接登录" } satisfies ReaderHttpError;
	}

	await consumeVerificationCode(env.DB, email, "register", input.code || "");

	const nickname =
		String(input.nickname || "").trim().slice(0, 32) || defaultNickname(email);
	const salt = randomHex(16);
	const passwordHash = await pbkdf2Hex(password, salt);
	const now = nowIso();

	const res = await env.DB.prepare(
		`INSERT INTO reader_users (email, nickname, salt, password_hash, email_verified, token_version, created_at, updated_at, last_login_at)
		 VALUES (?, ?, ?, ?, 1, 1, ?, ?, ?)`,
	)
		.bind(email, nickname, salt, passwordHash, now, now, now)
		.run();

	return {
		user: {
			id: Number(res.meta.last_row_id),
			email,
			nickname,
			email_verified: true,
			created_at: now,
			last_login_at: now,
		},
		tokenVersion: 1,
	};
}

export async function loginReader(
	env: Env,
	input: { email?: string; password?: string; turnstile_token?: string },
	clientIp: string,
): Promise<ReaderAuthResult> {
	const email = normalizeEmail(input.email);
	const password = String(input.password || "");
	if (!isValidEmail(email) || !password) {
		throw { status: 400, detail: "请输入邮箱和密码" } satisfies ReaderHttpError;
	}

	const ts = await verifyTurnstile(
		env,
		input.turnstile_token,
		"reader_login",
		clientIp,
	);
	if (!ts.ok) {
		throw {
			status: 403,
			detail: ts.error || "人机验证失败",
		} satisfies ReaderHttpError;
	}

	const buckets = [`reader_ip:${clientIp}`, `reader_acct:${email}`];
	const limit = await checkMultiBucketLockout(env, buckets);
	if (limit.blocked) {
		throw {
			status: 429,
			detail: `登录失败次数过多，请在 ${limit.remainingSeconds} 秒后再试`,
		} satisfies ReaderHttpError;
	}

	const row = await env.DB.prepare(
		"SELECT id, email, nickname, salt, password_hash, email_verified, token_version, created_at, last_login_at FROM reader_users WHERE email = ?",
	)
		.bind(email)
		.first<{
			id: number;
			email: string;
			nickname: string;
			salt: string;
			password_hash: string;
			email_verified: number;
			token_version: number;
			created_at: string;
			last_login_at: string;
		}>();

	// Always perform PBKDF2 to eliminate timing oracle for non-existent emails
	const derived = await pbkdf2Hex(password, row ? row.salt : DUMMY_PBKDF2_SALT);
	const match = timingSafeEqualStr(
		derived,
		row ? row.password_hash : DUMMY_PBKDF2_HASH,
	);

	if (!row || !match) {
		const res = await recordMultiBucketFailure(env, buckets);
		if (res.locked) {
			throw {
				status: 429,
				detail: `登录失败次数过多，请 ${Math.ceil(res.lockoutSeconds / 60)} 分钟后再试`,
			} satisfies ReaderHttpError;
		}
		throw {
			status: 401,
			detail: "邮箱或密码错误",
		} satisfies ReaderHttpError;
	}

	await clearMultiBucketFailures(env, buckets);
	const now = nowIso();
	await env.DB.prepare("UPDATE reader_users SET last_login_at = ? WHERE id = ?")
		.bind(now, row.id)
		.run();
	return {
		user: toReaderDTO({ ...row, last_login_at: now }),
		tokenVersion: Number(row.token_version || 1),
	};
}

export async function resetReaderPassword(
	env: Env,
	input: { email?: string; code?: string; new_password?: string },
	clientIp: string,
): Promise<void> {
	const email = normalizeEmail(input.email);
	if (!isValidEmail(email)) {
		throw { status: 400, detail: "请输入有效的邮箱地址" } satisfies ReaderHttpError;
	}
	const [ipQuota, acctQuota] = await Promise.all([
		consumeFixedWindowQuota(
			env,
			`reader_reset_ip:${clientIp}`,
			RESET_IP_LIMIT,
			RESET_WINDOW,
		),
		consumeFixedWindowQuota(
			env,
			`reader_reset_acct:${email}`,
			RESET_ACCT_LIMIT,
			RESET_WINDOW,
		),
	]);
	if (!ipQuota.allowed || !acctQuota.allowed) {
		throw {
			status: 429,
			detail: "密码重置请求过于频繁，请稍后再试",
		} satisfies ReaderHttpError;
	}

	const newPassword = String(input.new_password || "");
	if (newPassword.length < 6 || newPassword.length > 128) {
		throw { status: 400, detail: "新密码长度需在 6 到 128 位之间" } satisfies ReaderHttpError;
	}
	const row = await env.DB.prepare(
		"SELECT id, token_version FROM reader_users WHERE email = ?",
	)
		.bind(email)
		.first<{ id: number; token_version: number }>();
	if (!row) {
		throw {
			status: 400,
			detail: "验证码不正确或已过期，请重新获取",
		} satisfies ReaderHttpError;
	}

	await consumeVerificationCode(env.DB, email, "reset_password", input.code || "");

	const salt = randomHex(16);
	const passwordHash = await pbkdf2Hex(newPassword, salt);
	const nextVersion = Number(row.token_version || 1) + 1;
	await env.DB.prepare(
		"UPDATE reader_users SET salt = ?, password_hash = ?, token_version = ?, updated_at = ? WHERE id = ?",
	)
		.bind(salt, passwordHash, nextVersion, nowIso(), row.id)
		.run();
	await clearMultiBucketFailures(env, [`reader_acct:${email}`]);
}

export async function listReaderProgress(
	db: D1Database,
	userId: number,
): Promise<ReaderProgressItem[]> {
	const res = await db
		.prepare(
			`SELECT
				p.article_id,
				p.chapter_idx,
				p.chapter_title,
				p.scroll_ratio,
				p.updated_at,
				a.title,
				a.author_name,
				a.cover_path,
				(SELECT COUNT(*) FROM article_chapters ac WHERE ac.article_id = a.id) AS chapter_count
			 FROM reader_progress p
			 JOIN articles a ON a.id = p.article_id
			 WHERE p.user_id = ?
			 ORDER BY p.updated_at DESC
			 LIMIT 200`,
		)
		.bind(userId)
		.all<ReaderProgressItem>();

	return (res.results || []).map((r) => ({
		article_id: Number(r.article_id),
		chapter_idx: Math.max(0, Number(r.chapter_idx || 0)),
		chapter_title: r.chapter_title || "",
		scroll_ratio: Math.min(1, Math.max(0, Number(r.scroll_ratio || 0))),
		updated_at: Number(r.updated_at || 0),
		title: r.title || "",
		author_name: r.author_name || "",
		cover_path: r.cover_path || "",
		chapter_count: Number(r.chapter_count || 0),
	}));
}

export async function upsertReaderProgress(
	db: D1Database,
	userId: number,
	articleId: number,
	input: {
		chapter_idx?: number;
		chapter_title?: string;
		scroll_ratio?: number;
		updated_at?: number;
	},
): Promise<boolean> {
	const exists = await db
		.prepare("SELECT id FROM articles WHERE id = ?")
		.bind(articleId)
		.first<{ id: number }>();
	if (!exists) return false;

	const chapterIdx = Math.max(0, Math.trunc(Number(input.chapter_idx || 0)));
	const chapterTitle = String(input.chapter_title || "").trim().slice(0, 120);
	const rawRatio = Number(input.scroll_ratio || 0);
	const scrollRatio = Number.isFinite(rawRatio)
		? Math.min(1, Math.max(0, rawRatio))
		: 0;
	const nowMs = Date.now();
	const ts = Number(input.updated_at);
	const updatedAt =
		Number.isFinite(ts) && ts > 0 && ts <= nowMs + 60_000
			? Math.trunc(ts)
			: nowMs;

	await db
		.prepare(
			`INSERT INTO reader_progress (user_id, article_id, chapter_idx, chapter_title, scroll_ratio, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT(user_id, article_id) DO UPDATE SET
			   chapter_idx = excluded.chapter_idx,
			   chapter_title = excluded.chapter_title,
			   scroll_ratio = excluded.scroll_ratio,
			   updated_at = excluded.updated_at`,
		)
		.bind(userId, articleId, chapterIdx, chapterTitle, scrollRatio, updatedAt)
		.run();
	return true;
}

export async function mergeReaderProgress(
	db: D1Database,
	userId: number,
	items: Array<{
		article_id?: number;
		chapter_idx?: number;
		chapter_title?: string;
		scroll_ratio?: number;
		updated_at?: number;
	}>,
): Promise<ReaderProgressItem[]> {
	const existingRes = await db
		.prepare("SELECT article_id, updated_at FROM reader_progress WHERE user_id = ?")
		.bind(userId)
		.all<{ article_id: number; updated_at: number }>();
	const existingMap = new Map<number, number>();
	for (const r of existingRes.results || []) {
		existingMap.set(Number(r.article_id), Number(r.updated_at || 0));
	}

	const validArticlesRes = await db.prepare("SELECT id FROM articles").all<{
		id: number;
	}>();
	const validIds = new Set(
		(validArticlesRes.results || []).map((r) => Number(r.id)),
	);

	const stmts: D1PreparedStatement[] = [];
	const nowMs = Date.now();
	for (const it of items.slice(0, 100)) {
		const articleId = Math.trunc(Number(it.article_id || 0));
		if (!validIds.has(articleId)) continue;
		const incomingTs = Number(it.updated_at || nowMs);
		const safeTs =
			Number.isFinite(incomingTs) && incomingTs > 0 && incomingTs <= nowMs + 60_000
				? Math.trunc(incomingTs)
				: nowMs;
		const existingTs = existingMap.get(articleId) || 0;
		if (safeTs <= existingTs) continue;
		existingMap.set(articleId, safeTs);

		const chapterIdx = Math.max(0, Math.trunc(Number(it.chapter_idx || 0)));
		const chapterTitle = String(it.chapter_title || "").trim().slice(0, 120);
		const rawRatio = Number(it.scroll_ratio || 0);
		const scrollRatio = Number.isFinite(rawRatio)
			? Math.min(1, Math.max(0, rawRatio))
			: 0;

		stmts.push(
			db
				.prepare(
					`INSERT INTO reader_progress (user_id, article_id, chapter_idx, chapter_title, scroll_ratio, updated_at)
					 VALUES (?, ?, ?, ?, ?, ?)
					 ON CONFLICT(user_id, article_id) DO UPDATE SET
					   chapter_idx = excluded.chapter_idx,
					   chapter_title = excluded.chapter_title,
					   scroll_ratio = excluded.scroll_ratio,
					   updated_at = excluded.updated_at`,
				)
				.bind(userId, articleId, chapterIdx, chapterTitle, scrollRatio, safeTs),
		);
	}

	for (let i = 0; i < stmts.length; i += 50) {
		await db.batch(stmts.slice(i, i + 50));
	}
	return listReaderProgress(db, userId);
}

export async function deleteReaderProgress(
	db: D1Database,
	userId: number,
	articleId: number,
): Promise<boolean> {
	const res = await db
		.prepare("DELETE FROM reader_progress WHERE user_id = ? AND article_id = ?")
		.bind(userId, articleId)
		.run();
	return Number(res.meta.changes || 0) > 0;
}

export async function listAdminReaders(
	db: D1Database,
): Promise<Array<ReaderUserDTO & { article_count: number }>> {
	const res = await db
		.prepare(
			`SELECT
				u.id, u.email, u.nickname, u.email_verified, u.created_at, u.last_login_at,
				COALESCE(pc.cnt, 0) AS article_count
			 FROM reader_users u
			 LEFT JOIN (
			   SELECT user_id, COUNT(*) AS cnt FROM reader_progress GROUP BY user_id
			 ) pc ON pc.user_id = u.id
			 ORDER BY u.created_at DESC
			 LIMIT 500`,
		)
		.all<{
			id: number;
			email: string;
			nickname: string;
			email_verified: number;
			created_at: string;
			last_login_at: string;
			article_count: number;
		}>();
	return (res.results || []).map((r) => ({
		...toReaderDTO(r),
		article_count: Number(r.article_count || 0),
	}));
}

export async function deleteAdminReader(
	db: D1Database,
	userId: number,
): Promise<boolean> {
	const exists = await db
		.prepare("SELECT id FROM reader_users WHERE id = ?")
		.bind(userId)
		.first<{ id: number }>();
	if (!exists) return false;
	await db.batch([
		db.prepare("DELETE FROM reader_progress WHERE user_id = ?").bind(userId),
		db.prepare("DELETE FROM reader_users WHERE id = ?").bind(userId),
	]);
	return true;
}

export async function changeReaderPassword(
	env: Env,
	userId: number,
	input: { old_password?: string; new_password?: string },
	clientIp: string,
): Promise<ReaderAuthResult> {
	const userBucket = `reader_pwd_user:${userId}`;
	const ipBucket = `reader_pwd_ip:${clientIp}`;
	const [uQuota, iQuota] = await Promise.all([
		checkBucketQuota(env, userBucket, CHANGE_PWD_USER_LIMIT, CHANGE_PWD_WINDOW),
		checkBucketQuota(env, ipBucket, CHANGE_PWD_IP_LIMIT, CHANGE_PWD_WINDOW),
	]);
	if (!uQuota.allowed || !iQuota.allowed) {
		throw {
			status: 429,
			detail: "密码验证失败次数过多，请稍后再试",
		} satisfies ReaderHttpError;
	}

	const oldPassword = String(input.old_password || "");
	const newPassword = String(input.new_password || "");
	if (!oldPassword) {
		throw { status: 400, detail: "请输入原密码" } satisfies ReaderHttpError;
	}
	if (newPassword.length < 6 || newPassword.length > 128) {
		throw {
			status: 400,
			detail: "新密码长度需在 6 到 128 位之间",
		} satisfies ReaderHttpError;
	}

	const row = await env.DB.prepare(
		"SELECT id, email, nickname, salt, password_hash, email_verified, token_version, created_at, last_login_at FROM reader_users WHERE id = ?",
	)
		.bind(userId)
		.first<{
			id: number;
			email: string;
			nickname: string;
			salt: string;
			password_hash: string;
			email_verified: number;
			token_version: number;
			created_at: string;
			last_login_at: string;
		}>();
	if (!row) {
		throw { status: 404, detail: "账户不存在" } satisfies ReaderHttpError;
	}

	const ok = timingSafeEqualStr(
		await pbkdf2Hex(oldPassword, row.salt),
		row.password_hash,
	);
	if (!ok) {
		await Promise.all([
			recordBucketEvent(env, userBucket),
			recordBucketEvent(env, ipBucket),
		]);
		throw { status: 400, detail: "原密码错误" } satisfies ReaderHttpError;
	}

	const salt = randomHex(16);
	const passwordHash = await pbkdf2Hex(newPassword, salt);
	const nextVersion = Number(row.token_version || 1) + 1;
	await env.DB.prepare(
		"UPDATE reader_users SET salt = ?, password_hash = ?, token_version = ?, updated_at = ? WHERE id = ?",
	)
		.bind(salt, passwordHash, nextVersion, nowIso(), row.id)
		.run();
	await clearMultiBucketFailures(env, [userBucket, ipBucket]);
	return {
		user: toReaderDTO(row),
		tokenVersion: nextVersion,
	};
}
