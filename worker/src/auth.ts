export const SESSION_COOKIE_NAME = "dybook_admin_session";
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
export const MAX_LOGIN_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_SECONDS = 600; // 10 minutes
export const LOCKOUT_SECONDS = 900; // 15 minutes
const PBKDF2_ITERATIONS = 100_000; // Cloudflare Workers Web Crypto max

const encoder = new TextEncoder();

interface AdminRecord {
	username: string;
	salt: string;
	password_hash: string;
}

interface ApiTokenRecord {
	token_hash: string;
	created_at: number;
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
			return JSON.parse(raw) as AdminRecord;
		} catch {
			// Fall through to re-initialize malformed record
		}
	}
	const username = (env.ADMIN_USERNAME || "admin").trim() || "admin";
	const password = (env.ADMIN_PASSWORD || "admin123456").trim() || "admin123456";
	const salt = randomHex(16);
	const record: AdminRecord = {
		username,
		salt,
		password_hash: await pbkdf2Hex(password, salt),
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
): Promise<void> {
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
	};
	await setSetting(env.DB, "admin_auth", JSON.stringify(next));
}

export async function createSessionToken(
	env: Env,
	username: string,
): Promise<string> {
	const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
	const payload = `${username}|${exp}`;
	const sig = await hmacSha256Hex(await getSecretKey(env), payload);
	return `${payload}|${sig}`;
}

export async function verifySessionToken(
	env: Env,
	token: string | null | undefined,
): Promise<string | null> {
	if (!token) return null;
	const parts = token.split("|");
	if (parts.length !== 3) return null;
	const [username, expStr, sig] = parts;
	const exp = Number.parseInt(expStr, 10);
	if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
		return null;
	}
	const expected = await hmacSha256Hex(
		await getSecretKey(env),
		`${username}|${expStr}`,
	);
	if (!timingSafeEqualStr(sig, expected)) return null;
	return username;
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

export async function authenticateRequest(
	request: Request,
	env: Env,
): Promise<{ username: string | null; status: number; detail: string }> {
	const authHeader = request.headers.get("authorization");
	if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
		const bearer = authHeader.slice(7).trim();
		if (await verifyApiToken(env, bearer)) {
			return { username: "api-token", status: 200, detail: "" };
		}
		return { username: null, status: 401, detail: "API Token 无效或已吊销" };
	}
	const cookieToken = getCookieValue(request, SESSION_COOKIE_NAME);
	const username = await verifySessionToken(env, cookieToken);
	if (!username) {
		return { username: null, status: 401, detail: "请先登录后台管理系统" };
	}
	return { username, status: 200, detail: "" };
}

export function getClientIp(request: Request): string {
	return (
		request.headers.get("cf-connecting-ip") ||
		request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
		"unknown"
	);
}

export async function checkRateLimit(
	env: Env,
	clientIp: string,
): Promise<{ blocked: boolean; remainingSeconds: number }> {
	const now = Math.floor(Date.now() / 1000);
	const row = await env.DB.prepare(
		"SELECT fails_json, locked_until FROM login_rate_limits WHERE ip = ?",
	)
		.bind(clientIp)
		.first<{ fails_json: string; locked_until: number }>();
	if (!row) return { blocked: false, remainingSeconds: 0 };
	if (row.locked_until > now) {
		return { blocked: true, remainingSeconds: row.locked_until - now };
	}
	return { blocked: false, remainingSeconds: 0 };
}

export async function recordLoginFailure(
	env: Env,
	clientIp: string,
): Promise<number> {
	const now = Math.floor(Date.now() / 1000);
	const row = await env.DB.prepare(
		"SELECT fails_json FROM login_rate_limits WHERE ip = ?",
	)
		.bind(clientIp)
		.first<{ fails_json: string }>();
	let fails: number[] = [];
	if (row) {
		try {
			const parsed = JSON.parse(row.fails_json);
			if (Array.isArray(parsed)) {
				fails = parsed.filter(
					(ts): ts is number =>
						typeof ts === "number" && now - ts <= ATTEMPT_WINDOW_SECONDS,
				);
			}
		} catch {
			fails = [];
		}
	}
	fails.push(now);
	const lockedUntil =
		fails.length >= MAX_LOGIN_ATTEMPTS ? now + LOCKOUT_SECONDS : 0;
	await env.DB.prepare(
		`INSERT INTO login_rate_limits (ip, fails_json, locked_until) VALUES (?, ?, ?)
		 ON CONFLICT(ip) DO UPDATE SET fails_json = excluded.fails_json, locked_until = excluded.locked_until`,
	)
		.bind(clientIp, JSON.stringify(fails), lockedUntil)
		.run();
	return Math.max(0, MAX_LOGIN_ATTEMPTS - fails.length);
}

export async function clearLoginFailures(
	env: Env,
	clientIp: string,
): Promise<void> {
	await env.DB.prepare("DELETE FROM login_rate_limits WHERE ip = ?")
		.bind(clientIp)
		.run();
}
