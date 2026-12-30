export const SESSION_COOKIE_NAME = "dybook_admin_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const TIER1_MAX_FAILS = 5;
export const TIER1_WINDOW_SECONDS = 600; // 10 minutes
export const TIER1_LOCKOUT_SECONDS = 900; // 15 minutes
export const TIER2_MAX_FAILS = 10;
export const TIER2_WINDOW_SECONDS = 3600; // 1 hour
export const TIER2_LOCKOUT_SECONDS = 3600; // 1 hour
export const LOCKOUT_SECONDS = TIER1_LOCKOUT_SECONDS;
const PBKDF2_ITERATIONS = 100_000; // Cloudflare Workers Web Crypto max
const BEARER_FAIL_LIMIT = 10;
const BEARER_FAIL_WINDOW = 900;

const encoder = new TextEncoder();

export interface AdminRecord {
	username: string;
	salt: string;
	password_hash: string;
	token_version: number;
}

interface ApiTokenRecord {
	token_hash: string;
	created_at: number;
}

export class AdminConfigError extends Error {
	status: number;
	constructor(message: string, status = 503) {
		super(message);
		this.status = status;
	}
}

export function nowIso(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function toHex(bytes: Uint8Array): string {
	let out = "";
	for (let i = 0; i < bytes.length; i += 1) {
		out += bytes[i].toString(16).padStart(2, "0");
	}
	return out;
}

export function randomHex(byteLength: number): string {
	const buf = new Uint8Array(byteLength);
	crypto.getRandomValues(buf);
	return toHex(buf);
}

export function timingSafeEqualStr(a: string, b: string): boolean {
	const aBytes = encoder.encode(a);
	const bBytes = encoder.encode(b);
	if (aBytes.length !== bBytes.length) return false;
	let diff = 0;
	for (let i = 0; i < aBytes.length; i += 1) {
		diff |= aBytes[i] ^ bBytes[i];
	}
	return diff === 0;
}

export async function sha256Hex(input: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
	return toHex(new Uint8Array(digest));
}

export async function pbkdf2Hex(password: string, salt: string): Promise<string> {
	const baseKey = await crypto.subtle.importKey(
		"raw",
		encoder.encode(password),
		{ name: "PBKDF2" },
		false,
		["deriveBits"],
	);
	const derived = await crypto.subtle.deriveBits(
		{
			name: "PBKDF2",
			hash: "SHA-256",
			salt: encoder.encode(salt),
			iterations: PBKDF2_ITERATIONS,
		},
		baseKey,
		256,
	);
	return toHex(new Uint8Array(derived));
}

export async function hmacSha256Hex(
	secret: string,
	message: string,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		encoder.encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
	return toHex(new Uint8Array(sig));
}

export async function getSetting(
	db: D1Database,
	key: string,
): Promise<string | null> {
	const row = await db
		.prepare("SELECT value FROM app_settings WHERE key = ?")
		.bind(key)
		.first<{ value: string }>();
	return row ? row.value : null;
}

export async function setSetting(
	db: D1Database,
	key: string,
	value: string,
): Promise<void> {
	await db
		.prepare(
			`INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
		)
		.bind(key, value, nowIso())
		.run();
}

export async function getSecretKey(env: Env): Promise<string> {
	const envKey = (env.APP_SECRET_KEY || "").trim();
	if (envKey) return envKey;
	const existing = await getSetting(env.DB, "secret_key");
	if (existing) return existing;
	const generated = randomHex(32);
	await setSetting(env.DB, "secret_key", generated);
	return generated;
}

export async function ensureAdminAccount(env: Env): Promise<AdminRecord> {
	const raw = await getSetting(env.DB, "admin_auth");
	if (raw) {
		try {
			const parsed = JSON.parse(raw) as Partial<AdminRecord>;
			if (parsed.username && parsed.salt && parsed.password_hash) {
				const ver = Number(parsed.token_version);
				return {
					username: parsed.username,
					salt: parsed.salt,
					password_hash: parsed.password_hash,
					token_version: Number.isInteger(ver) && ver >= 1 ? ver : 1,
				};
			}
		} catch {
			// Fall through to re-initialize malformed record from secret
		}
	}
	const username = (env.ADMIN_USERNAME || "admin").trim() || "admin";
	const password = (env.ADMIN_PASSWORD || "").trim();
	if (!password) {
		throw new AdminConfigError(
			"未配置管理员初始密码（ADMIN_PASSWORD Secret）",
			503,
		);
	}
	const salt = randomHex(16);
	const record: AdminRecord = {
		username,
		salt,
		password_hash: await pbkdf2Hex(password, salt),
		token_version: 1,
	};
	await setSetting(env.DB, "admin_auth", JSON.stringify(record));
	return record;
}

export async function verifyAdminCredentials(
	env: Env,
	username: string,
	password: string,
): Promise<boolean> {
	const admin = await ensureAdminAccount(env);
	const userOk = timingSafeEqualStr(username.trim(), admin.username);
	const candidate = await pbkdf2Hex(password, admin.salt);
	const passOk = timingSafeEqualStr(candidate, admin.password_hash);
	return userOk && passOk;
}

export async function updateAdminPassword(
	env: Env,
	oldPassword: string,
	newPassword: string,
): Promise<AdminRecord> {
	const admin = await ensureAdminAccount(env);
	const ok = await verifyAdminCredentials(env, admin.username, oldPassword);
	if (!ok) {
		throw new Error("原密码错误");
	}
	if (newPassword.length < 8) {
		throw new Error("新密码长度不能少于 8 位");
	}
	const salt = randomHex(16);
	const next: AdminRecord = {
		username: admin.username,
		salt,
		password_hash: await pbkdf2Hex(newPassword, salt),
		token_version: (admin.token_version || 1) + 1,
	};
	await setSetting(env.DB, "admin_auth", JSON.stringify(next));
	return next;
}

export async function createSessionToken(
	env: Env,
	username: string,
	tokenVersion = 1,
): Promise<string> {
	const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
	const safeVer =
		Number.isInteger(tokenVersion) && tokenVersion >= 1 ? tokenVersion : 1;
	const payload = `${username}|${safeVer}|${exp}`;
	const sig = await hmacSha256Hex(await getSecretKey(env), payload);
	return `${payload}|${sig}`;
}

export function buildAdminCookieHeader(token: string, isHttps: boolean): string {
	return `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; Max-Age=${SESSION_TTL_SECONDS}; Path=/; HttpOnly; SameSite=Lax${isHttps ? "; Secure" : ""}`;
}

export function buildClearAdminCookieHeader(): string {
	return `${SESSION_COOKIE_NAME}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax`;
}

export async function verifySessionToken(
	env: Env,
	token: string | null | undefined,
): Promise<string | null> {
	if (!token) return null;
	const parts = token.split("|");
	if (parts.length !== 4) return null;
	const [username, verStr, expStr, sig] = parts;
	const ver = Number.parseInt(verStr, 10);
	const exp = Number.parseInt(expStr, 10);
	if (
		!Number.isInteger(ver) ||
		ver < 1 ||
		!Number.isFinite(exp) ||
		exp < Math.floor(Date.now() / 1000)
	) {
		return null;
	}
	const expected = await hmacSha256Hex(
		await getSecretKey(env),
		`${username}|${verStr}|${expStr}`,
	);
	if (!timingSafeEqualStr(sig, expected)) return null;

	try {
		const admin = await ensureAdminAccount(env);
		if (!timingSafeEqualStr(username, admin.username)) return null;
		if (ver !== (admin.token_version || 1)) return null;
		return admin.username;
	} catch {
		return null;
	}
}

export async function generateApiToken(env: Env): Promise<string> {
	const token = `dybook_${randomHex(24)}`;
	const record: ApiTokenRecord = {
		token_hash: await sha256Hex(token),
		created_at: Math.floor(Date.now() / 1000),
	};
	await setSetting(env.DB, "api_token", JSON.stringify(record));
	return token;
}

export async function hasApiToken(env: Env): Promise<boolean> {
	return (await getSetting(env.DB, "api_token")) !== null;
}

export async function revokeApiToken(env: Env): Promise<void> {
	await env.DB.prepare("DELETE FROM app_settings WHERE key = 'api_token'").run();
}

export async function verifyApiToken(
	env: Env,
	token: string | null | undefined,
): Promise<boolean> {
	if (!token) return false;
	const raw = await getSetting(env.DB, "api_token");
	if (!raw) return false;
	try {
		const record = JSON.parse(raw) as ApiTokenRecord;
		if (!record.token_hash) return false;
		const candidate = await sha256Hex(token.trim());
		return timingSafeEqualStr(candidate, record.token_hash);
	} catch {
		return false;
	}
}

export function getCookieValue(
	request: Request,
	name: string,
): string | null {
	const cookieHeader = request.headers.get("cookie") || "";
	if (!cookieHeader) return null;
	for (const part of cookieHeader.split(";")) {
		const eqIdx = part.indexOf("=");
		if (eqIdx < 0) continue;
		const k = part.slice(0, eqIdx).trim();
		if (k === name) {
			return decodeURIComponent(part.slice(eqIdx + 1).trim());
		}
	}
	return null;
}

export function hasAuthMaterial(request: Request): boolean {
	return Boolean(
		getCookieValue(request, SESSION_COOKIE_NAME) ||
			request.headers.get("authorization"),
	);
}

export function verifyCsrfOrigin(
	request: Request,
	options?: { requireSameOrigin?: boolean },
): { ok: boolean; detail?: string } {
	const method = request.method.toUpperCase();
	if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
		return { ok: true };
	}

	const authHeader = request.headers.get("authorization") || "";
	const hasAnyCookie = Boolean(
		getCookieValue(request, SESSION_COOKIE_NAME) ||
			getCookieValue(request, "dybook_reader_session"),
	);
	if (authHeader.toLowerCase().startsWith("bearer ") && !hasAnyCookie) {
		return { ok: true };
	}

	const reqOrigin = new URL(request.url).origin.toLowerCase();
	const secFetchSite = (request.headers.get("sec-fetch-site") || "")
		.trim()
		.toLowerCase();
	if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
		return { ok: false, detail: "跨站请求已被拒绝" };
	}

	const origin = (request.headers.get("origin") || "").trim().toLowerCase();
	if (origin) {
		if (origin !== reqOrigin) {
			return { ok: false, detail: "请求来源不合法" };
		}
		return { ok: true };
	}

	if (options?.requireSameOrigin && !secFetchSite) {
		const referer = (request.headers.get("referer") || "").trim().toLowerCase();
		if (!referer || !referer.startsWith(`${reqOrigin}/`)) {
			return { ok: false, detail: "缺少同源校验信息" };
		}
	}

	return { ok: true };
}

export async function authenticateRequest(
	request: Request,
	env: Env,
): Promise<{
	username: string | null;
	via: "bearer" | "cookie" | null;
	status: number;
	detail: string;
}> {
	const authHeader = request.headers.get("authorization");
	if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
		const clientIp = getClientIp(request);
		const failBucket = `bearer_fail_ip:${clientIp}`;
		const quota = await checkBucketQuota(
			env,
			failBucket,
			BEARER_FAIL_LIMIT,
			BEARER_FAIL_WINDOW,
		);
		if (!quota.allowed) {
			return {
				username: null,
				via: null,
				status: 429,
				detail: "API Token 验证失败次数过多，请稍后再试",
			};
		}
		const bearer = authHeader.slice(7).trim();
		if (await verifyApiToken(env, bearer)) {
			return { username: "api-token", via: "bearer", status: 200, detail: "" };
		}
		await recordBucketEvent(env, failBucket);
		return {
			username: null,
			via: null,
			status: 401,
			detail: "API Token 无效或已吊销",
		};
	}

	const cookieToken = getCookieValue(request, SESSION_COOKIE_NAME);
	const username = await verifySessionToken(env, cookieToken);
	if (!username) {
		return {
			username: null,
			via: null,
			status: 401,
			detail: "请先登录后台管理系统",
		};
	}

	const csrf = verifyCsrfOrigin(request, { requireSameOrigin: true });
	if (!csrf.ok) {
		return {
			username: null,
			via: null,
			status: 403,
			detail: csrf.detail || "跨站请求已被拒绝",
		};
	}

	return { username, via: "cookie", status: 200, detail: "" };
}

export function getClientIp(request: Request): string {
	return (
		request.headers.get("cf-connecting-ip") ||
		request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
		"unknown"
	);
}

export async function checkMultiBucketLockout(
	env: Env,
	buckets: string[],
): Promise<{ blocked: boolean; remainingSeconds: number }> {
	const clean = Array.from(new Set(buckets.filter(Boolean)));
	if (!clean.length) return { blocked: false, remainingSeconds: 0 };
	const now = Math.floor(Date.now() / 1000);
	const placeholders = clean.map(() => "?").join(",");
	const res = await env.DB.prepare(
		`SELECT locked_until FROM auth_lockouts WHERE bucket IN (${placeholders}) AND locked_until > ?`,
	)
		.bind(...clean, now)
		.all<{ locked_until: number }>();

	let maxUntil = 0;
	for (const row of res.results || []) {
		if (row.locked_until > maxUntil) maxUntil = row.locked_until;
	}
	if (maxUntil > now) {
		return { blocked: true, remainingSeconds: maxUntil - now };
	}
	return { blocked: false, remainingSeconds: 0 };
}

export async function recordMultiBucketFailure(
	env: Env,
	buckets: string[],
): Promise<{ locked: boolean; lockoutSeconds: number }> {
	const clean = Array.from(new Set(buckets.filter(Boolean)));
	if (!clean.length) return { locked: false, lockoutSeconds: 0 };
	const now = Math.floor(Date.now() / 1000);

	await env.DB.batch(
		clean.map((bucket) =>
			env.DB.prepare(
				"INSERT INTO auth_rate_events (bucket, created_at) VALUES (?, ?)",
			).bind(bucket, now),
		),
	);

	let maxLockout = 0;
	for (const bucket of clean) {
		const counts = await env.DB.prepare(
			`SELECT
				SUM(CASE WHEN created_at > ? THEN 1 ELSE 0 END) AS cnt_10m,
				COUNT(*) AS cnt_1h
			 FROM auth_rate_events
			 WHERE bucket = ? AND created_at > ?`,
		)
			.bind(now - TIER1_WINDOW_SECONDS, bucket, now - TIER2_WINDOW_SECONDS)
			.first<{ cnt_10m: number; cnt_1h: number }>();

		const cnt10m = Number(counts?.cnt_10m || 0);
		const cnt1h = Number(counts?.cnt_1h || 0);
		let lockSec = 0;
		let strikeLevel = 0;
		if (cnt1h >= TIER2_MAX_FAILS) {
			lockSec = TIER2_LOCKOUT_SECONDS;
			strikeLevel = 2;
		} else if (cnt10m >= TIER1_MAX_FAILS) {
			lockSec = TIER1_LOCKOUT_SECONDS;
			strikeLevel = 1;
		}
		if (lockSec > 0) {
			if (lockSec > maxLockout) maxLockout = lockSec;
			const targetUntil = now + lockSec;
			await env.DB.prepare(
				`INSERT INTO auth_lockouts (bucket, locked_until, strike_level, updated_at)
				 VALUES (?, ?, ?, ?)
				 ON CONFLICT(bucket) DO UPDATE SET
				   locked_until = MAX(auth_lockouts.locked_until, excluded.locked_until),
				   strike_level = MAX(auth_lockouts.strike_level, excluded.strike_level),
				   updated_at = excluded.updated_at`,
			)
				.bind(bucket, targetUntil, strikeLevel, now)
				.run();
		}
	}

	// Opportunistic cleanup of expired events and lockouts
	await env.DB.batch([
		env.DB.prepare("DELETE FROM auth_rate_events WHERE created_at < ?").bind(
			now - 7200,
		),
		env.DB.prepare("DELETE FROM auth_lockouts WHERE locked_until < ?").bind(
			now - 3600,
		),
	]);

	return { locked: maxLockout > 0, lockoutSeconds: maxLockout };
}

export async function clearMultiBucketFailures(
	env: Env,
	buckets: string[],
): Promise<void> {
	const clean = Array.from(new Set(buckets.filter(Boolean)));
	if (!clean.length) return;
	const placeholders = clean.map(() => "?").join(",");
	await env.DB.batch([
		env.DB.prepare(
			`DELETE FROM auth_rate_events WHERE bucket IN (${placeholders})`,
		).bind(...clean),
		env.DB.prepare(
			`DELETE FROM auth_lockouts WHERE bucket IN (${placeholders})`,
		).bind(...clean),
	]);
}

export async function checkBucketQuota(
	env: Env,
	bucket: string,
	maxRequests: number,
	windowSeconds: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
	const now = Math.floor(Date.now() / 1000);
	const row = await env.DB.prepare(
		"SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM auth_rate_events WHERE bucket = ? AND created_at > ?",
	)
		.bind(bucket, now - windowSeconds)
		.first<{ cnt: number; oldest: number | null }>();
	const cnt = Number(row?.cnt || 0);
	if (cnt >= maxRequests) {
		const retryAfter =
			row?.oldest && row.oldest > 0
				? Math.max(1, row.oldest + windowSeconds - now)
				: windowSeconds;
		return { allowed: false, retryAfter };
	}
	return { allowed: true, retryAfter: 0 };
}

export async function recordBucketEvent(
	env: Env,
	bucket: string,
): Promise<void> {
	const now = Math.floor(Date.now() / 1000);
	await env.DB.prepare(
		"INSERT INTO auth_rate_events (bucket, created_at) VALUES (?, ?)",
	)
		.bind(bucket, now)
		.run();
}

export async function consumeFixedWindowQuota(
	env: Env,
	bucket: string,
	maxRequests: number,
	windowSeconds: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
	const quota = await checkBucketQuota(env, bucket, maxRequests, windowSeconds);
	if (!quota.allowed) return quota;
	await recordBucketEvent(env, bucket);
	return { allowed: true, retryAfter: 0 };
}
