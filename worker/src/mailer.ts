import { getSetting, randomHex, setSetting } from "./auth.ts";
import {
	sendSmtpEmail,
	validateSmtpHost,
	validateSmtpPort,
	type SmtpSecurity,
} from "./smtp.ts";

export type EmailProvider = "none" | "resend" | "brevo" | "smtp" | "webhook";

export interface SmtpAccount {
	id: string;
	label: string;
	enabled: boolean;
	host: string;
	port: number;
	security: SmtpSecurity;
	user: string;
	pass: string;
	from_email: string;
	from_name: string;
	daily_limit: number; // 0 = unlimited
}

export interface SmtpAccountInput extends Partial<SmtpAccount> {
	clear_pass?: boolean;
}

export interface SmtpAccountSummary {
	id: string;
	label: string;
	enabled: boolean;
	host: string;
	port: number;
	security: SmtpSecurity;
	user: string;
	has_pass: boolean;
	pass_preview: string;
	from_email: string;
	from_name: string;
	daily_limit: number;
	sent_today: number;
	last_error: string;
	ready: boolean;
}

interface SmtpPoolState {
	cursor: number;
	day: string;
	counts: Record<string, number>;
	last_used_id: string;
	last_errors: Record<string, string>;
}

export interface EmailConfig {
	provider: EmailProvider;
	api_key: string;
	from_email: string;
	from_name: string;
	webhook_url: string;
	smtp_host: string;
	smtp_port: number;
	smtp_security: SmtpSecurity;
	smtp_user: string;
	smtp_pass: string;
	smtp_accounts: SmtpAccount[];
	registration_enabled: boolean;
}

export interface EmailConfigSummary {
	provider: EmailProvider;
	has_api_key: boolean;
	api_key_preview: string;
	from_email: string;
	from_name: string;
	webhook_url: string;
	smtp_host: string;
	smtp_port: number;
	smtp_security: SmtpSecurity;
	smtp_user: string;
	has_smtp_pass: boolean;
	smtp_pass_preview: string;
	smtp_accounts: SmtpAccountSummary[];
	smtp_enabled_count: number;
	smtp_total_count: number;
	registration_enabled: boolean;
	configured: boolean;
}

const EMAIL_CONFIG_KEY = "email_config";
const SMTP_POOL_STATE_KEY = "smtp_pool_state";
const MAX_SMTP_ACCOUNTS = 30;
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;

const DEFAULT_EMAIL_CONFIG: EmailConfig = {
	provider: "none",
	api_key: "",
	from_email: "",
	from_name: "抖音简介书",
	webhook_url: "",
	smtp_host: "",
	smtp_port: 587,
	smtp_security: "starttls",
	smtp_user: "",
	smtp_pass: "",
	smtp_accounts: [],
	registration_enabled: true,
};

function todayUtcKey(): string {
	return new Date().toISOString().slice(0, 10);
}

function maskSecret(val: string): string {
	const s = (val || "").trim();
	if (!s) return "";
	if (s.length <= 8) return `${s.slice(0, 2)}***`;
	return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function escapeHtml(text: string): string {
	return String(text || "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function normalizeProvider(raw: unknown): EmailProvider {
	if (
		raw === "resend" ||
		raw === "brevo" ||
		raw === "smtp" ||
		raw === "webhook"
	) {
		return raw;
	}
	return "none";
}

function normalizeSmtpSecurity(raw: unknown): SmtpSecurity {
	return raw === "tls" ? "tls" : "starttls";
}

function clampDailyLimit(raw: unknown): number {
	const n = Number(raw);
	if (!Number.isFinite(n)) return 0;
	return Math.min(100_000, Math.max(0, Math.trunc(n)));
}

function normalizeSmtpAccount(raw: Partial<SmtpAccount>, fallbackIdx = 0): SmtpAccount {
	const rawId = String(raw.id || "").trim();
	const id = SAFE_ID_RE.test(rawId) ? rawId : `smtp_${randomHex(4)}`;
	const host = String(raw.host || "").trim();
	const parsedPort = Number(raw.port);
	const port =
		Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
			? parsedPort
			: 587;
	const label =
		String(raw.label || "").trim().slice(0, 60) ||
		host ||
		`SMTP 通道 ${fallbackIdx + 1}`;
	return {
		id,
		label,
		enabled: raw.enabled !== false,
		host,
		port,
		security: normalizeSmtpSecurity(raw.security),
		user: String(raw.user || "").trim(),
		pass: typeof raw.pass === "string" ? raw.pass : "",
		from_email: String(raw.from_email || "").trim(),
		from_name: String(raw.from_name || "").trim().slice(0, 60),
		daily_limit: clampDailyLimit(raw.daily_limit),
	};
}

export function isSmtpAccountReady(
	acc: SmtpAccount,
	globalFromEmail: string,
): boolean {
	const sender = (acc.from_email || globalFromEmail || "").trim();
	return Boolean(
		acc.host &&
			acc.port &&
			acc.port !== 25 &&
			acc.user &&
			acc.pass &&
			sender,
	);
}

async function getSmtpPoolState(db: D1Database): Promise<SmtpPoolState> {
	const today = todayUtcKey();
	const raw = await getSetting(db, SMTP_POOL_STATE_KEY);
	if (!raw) {
		return { cursor: 0, day: today, counts: {}, last_used_id: "", last_errors: {} };
	}
	try {
		const parsed = JSON.parse(raw) as Partial<SmtpPoolState>;
		const sameDay = parsed.day === today;
		return {
			cursor: Number.isFinite(Number(parsed.cursor))
				? Math.max(0, Math.trunc(Number(parsed.cursor)))
				: 0,
			day: today,
			counts:
				sameDay && parsed.counts && typeof parsed.counts === "object"
					? parsed.counts
					: {},
			last_used_id: typeof parsed.last_used_id === "string" ? parsed.last_used_id : "",
			last_errors:
				parsed.last_errors && typeof parsed.last_errors === "object"
					? parsed.last_errors
					: {},
		};
	} catch {
		return { cursor: 0, day: today, counts: {}, last_used_id: "", last_errors: {} };
	}
}

async function saveSmtpPoolState(
	db: D1Database,
	state: SmtpPoolState,
): Promise<void> {
	await setSetting(db, SMTP_POOL_STATE_KEY, JSON.stringify(state));
}

export async function getEmailConfig(db: D1Database): Promise<EmailConfig> {
	const raw = await getSetting(db, EMAIL_CONFIG_KEY);
	if (!raw) return { ...DEFAULT_EMAIL_CONFIG, smtp_accounts: [] };
	try {
		const parsed = JSON.parse(raw) as Partial<EmailConfig>;
		const parsedPort = Number(parsed.smtp_port);
		const legacyHost =
			typeof parsed.smtp_host === "string" ? parsed.smtp_host.trim() : "";
		const legacyPort =
			Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
				? parsedPort
				: DEFAULT_EMAIL_CONFIG.smtp_port;
		const legacySecurity = normalizeSmtpSecurity(parsed.smtp_security);
		const legacyUser =
			typeof parsed.smtp_user === "string" ? parsed.smtp_user.trim() : "";
		const legacyPass =
			typeof parsed.smtp_pass === "string" ? parsed.smtp_pass : "";
		const fromEmail =
			typeof parsed.from_email === "string" ? parsed.from_email.trim() : "";
		const fromName =
			typeof parsed.from_name === "string" && parsed.from_name.trim()
				? parsed.from_name.trim()
				: DEFAULT_EMAIL_CONFIG.from_name;

		let smtpAccounts: SmtpAccount[] = [];
		if (Array.isArray(parsed.smtp_accounts)) {
			smtpAccounts = parsed.smtp_accounts
				.slice(0, MAX_SMTP_ACCOUNTS)
				.map((a, idx) => normalizeSmtpAccount(a || {}, idx));
		} else if (legacyHost && legacyUser) {
			// Auto-migrate legacy single SMTP config transparently into list entry 0
			smtpAccounts = [
				{
					id: "smtp_legacy",
					label: legacyHost,
					enabled: true,
					host: legacyHost,
					port: legacyPort,
					security: legacySecurity,
					user: legacyUser,
					pass: legacyPass,
					from_email: fromEmail,
					from_name: fromName,
					daily_limit: 0,
				},
			];
		}

		return {
			provider: normalizeProvider(parsed.provider),
			api_key: typeof parsed.api_key === "string" ? parsed.api_key.trim() : "",
			from_email: fromEmail,
			from_name: fromName,
			webhook_url:
				typeof parsed.webhook_url === "string" ? parsed.webhook_url.trim() : "",
			smtp_host: legacyHost,
			smtp_port: legacyPort,
			smtp_security: legacySecurity,
			smtp_user: legacyUser,
			smtp_pass: legacyPass,
			smtp_accounts: smtpAccounts,
			registration_enabled: parsed.registration_enabled !== false,
		};
	} catch {
		return { ...DEFAULT_EMAIL_CONFIG, smtp_accounts: [] };
	}
}

export function isEmailConfigured(cfg: EmailConfig): boolean {
	if (cfg.provider === "resend" || cfg.provider === "brevo") {
		return Boolean(cfg.api_key && cfg.from_email);
	}
	if (cfg.provider === "smtp") {
		return cfg.smtp_accounts.some(
			(acc) => acc.enabled && isSmtpAccountReady(acc, cfg.from_email),
		);
	}
	if (cfg.provider === "webhook") {
		return Boolean(cfg.webhook_url && /^https?:\/\//i.test(cfg.webhook_url));
	}
	return false;
}

export async function getPublicEmailConfigSummary(
	db: D1Database,
): Promise<EmailConfigSummary> {
	const [cfg, poolState] = await Promise.all([
		getEmailConfig(db),
		getSmtpPoolState(db),
	]);
	const summaries: SmtpAccountSummary[] = cfg.smtp_accounts.map((acc) => ({
		id: acc.id,
		label: acc.label,
		enabled: acc.enabled,
		host: acc.host,
		port: acc.port,
		security: acc.security,
		user: acc.user,
		has_pass: Boolean(acc.pass),
		pass_preview: maskSecret(acc.pass),
		from_email: acc.from_email,
		from_name: acc.from_name,
		daily_limit: acc.daily_limit,
		sent_today: Number(poolState.counts[acc.id] || 0),
		last_error: String(poolState.last_errors[acc.id] || ""),
		ready: isSmtpAccountReady(acc, cfg.from_email),
	}));
	const enabledCount = summaries.filter((a) => a.enabled && a.ready).length;

	return {
		provider: cfg.provider,
		has_api_key: Boolean(cfg.api_key),
		api_key_preview: maskSecret(cfg.api_key),
		from_email: cfg.from_email,
		from_name: cfg.from_name,
		webhook_url: cfg.webhook_url,
		smtp_host: cfg.smtp_host,
		smtp_port: cfg.smtp_port,
		smtp_security: cfg.smtp_security,
		smtp_user: cfg.smtp_user,
		has_smtp_pass: Boolean(cfg.smtp_pass),
		smtp_pass_preview: maskSecret(cfg.smtp_pass),
		smtp_accounts: summaries,
		smtp_enabled_count: enabledCount,
		smtp_total_count: summaries.length,
		registration_enabled: cfg.registration_enabled,
		configured: isEmailConfigured(cfg),
	};
}

export async function saveEmailConfig(
	db: D1Database,
	input: {
		provider?: unknown;
		api_key?: string;
		clear_api_key?: boolean;
		from_email?: string;
		from_name?: string;
		webhook_url?: string;
		smtp_host?: string;
		smtp_port?: number | string;
		smtp_security?: unknown;
		smtp_user?: string;
		smtp_pass?: string;
		clear_smtp_pass?: boolean;
		smtp_accounts?: SmtpAccountInput[];
		registration_enabled?: boolean;
	},
): Promise<EmailConfigSummary> {
	const current = await getEmailConfig(db);
	const nextApiKey = input.clear_api_key
		? ""
		: typeof input.api_key === "string" && input.api_key.trim()
			? input.api_key.trim()
			: current.api_key;
	const nextSmtpPass = input.clear_smtp_pass
		? ""
		: typeof input.smtp_pass === "string" && input.smtp_pass.trim()
			? input.smtp_pass.trim()
			: current.smtp_pass;

	const nextFromEmail =
		typeof input.from_email === "string"
			? input.from_email.trim()
			: current.from_email;
	const nextFromName =
		typeof input.from_name === "string" && input.from_name.trim()
			? input.from_name.trim()
			: current.from_name;

	let nextAccounts: SmtpAccount[] = current.smtp_accounts;
	if (Array.isArray(input.smtp_accounts)) {
		const prevById = new Map(current.smtp_accounts.map((a) => [a.id, a]));
		const seenIds = new Set<string>();
		nextAccounts = input.smtp_accounts
			.slice(0, MAX_SMTP_ACCOUNTS)
			.map((raw, idx) => {
				const rawId = String(raw?.id || "").trim();
				const prev = rawId ? prevById.get(rawId) : undefined;
				let id =
					rawId && SAFE_ID_RE.test(rawId) ? rawId : `smtp_${randomHex(4)}`;
				while (seenIds.has(id)) {
					id = `smtp_${randomHex(4)}`;
				}
				seenIds.add(id);

				const host =
					typeof raw?.host === "string"
						? raw.host.trim()
						: prev?.host || "";
				const validatedHost = host ? validateSmtpHost(host) : "";
				const portInput =
					raw?.port !== undefined && String(raw.port).trim() !== ""
						? raw.port
						: (prev?.port ?? 587);
				const validatedPort = validateSmtpPort(portInput);
				const pass = raw?.clear_pass
					? ""
					: typeof raw?.pass === "string" && raw.pass.trim()
						? raw.pass.trim()
						: prev?.pass || "";

				return {
					id,
					label:
						String(raw?.label || prev?.label || validatedHost || `SMTP 通道 ${idx + 1}`)
							.trim()
							.slice(0, 60),
					enabled:
						typeof raw?.enabled === "boolean"
							? raw.enabled
							: (prev?.enabled ?? true),
					host: validatedHost,
					port: validatedPort,
					security:
						raw?.security !== undefined
							? normalizeSmtpSecurity(raw.security)
							: (prev?.security ?? "starttls"),
					user:
						typeof raw?.user === "string"
							? raw.user.trim()
							: prev?.user || "",
					pass,
					from_email:
						typeof raw?.from_email === "string"
							? raw.from_email.trim()
							: prev?.from_email || "",
					from_name:
						typeof raw?.from_name === "string"
							? raw.from_name.trim().slice(0, 60)
							: prev?.from_name || "",
					daily_limit:
						raw?.daily_limit !== undefined
							? clampDailyLimit(raw.daily_limit)
							: (prev?.daily_limit ?? 0),
				};
			});

		// Prune stale errors for removed accounts
		const poolState = await getSmtpPoolState(db);
		const validIds = new Set(nextAccounts.map((a) => a.id));
		let pruned = false;
		for (const key of Object.keys(poolState.last_errors)) {
			if (!validIds.has(key)) {
				delete poolState.last_errors[key];
				pruned = true;
			}
		}
		if (pruned) {
			await saveSmtpPoolState(db, poolState);
		}
	}

	const nextLegacyHost =
		typeof input.smtp_host === "string"
			? input.smtp_host.trim()
			: current.smtp_host;
	const nextLegacyPort =
		input.smtp_port !== undefined && String(input.smtp_port).trim() !== ""
			? Number(input.smtp_port)
			: current.smtp_port;
	const nextLegacySecurity =
		input.smtp_security !== undefined
			? normalizeSmtpSecurity(input.smtp_security)
			: current.smtp_security;
	const nextLegacyUser =
		typeof input.smtp_user === "string"
			? input.smtp_user.trim()
			: current.smtp_user;

	// If caller updated legacy fields without passing smtp_accounts, keep entry 0 in sync
	if (
		!Array.isArray(input.smtp_accounts) &&
		(input.smtp_host !== undefined ||
			input.smtp_port !== undefined ||
			input.smtp_security !== undefined ||
			input.smtp_user !== undefined ||
			input.smtp_pass !== undefined ||
			input.clear_smtp_pass)
	) {
		const validHost = nextLegacyHost ? validateSmtpHost(nextLegacyHost) : "";
		const validPort = validateSmtpPort(nextLegacyPort);
		if (nextAccounts.length === 0 && validHost && nextLegacyUser) {
			nextAccounts = [
				{
					id: "smtp_legacy",
					label: validHost,
					enabled: true,
					host: validHost,
					port: validPort,
					security: nextLegacySecurity,
					user: nextLegacyUser,
					pass: nextSmtpPass,
					from_email: nextFromEmail,
					from_name: nextFromName,
					daily_limit: 0,
				},
			];
		}
	}

	const next: EmailConfig = {
		provider:
			input.provider !== undefined
				? normalizeProvider(input.provider)
				: current.provider,
		api_key: nextApiKey,
		from_email: nextFromEmail,
		from_name: nextFromName,
		webhook_url:
			typeof input.webhook_url === "string"
				? input.webhook_url.trim()
				: current.webhook_url,
		smtp_host: nextLegacyHost,
		smtp_port: nextLegacyPort,
		smtp_security: nextLegacySecurity,
		smtp_user: nextLegacyUser,
		smtp_pass: nextSmtpPass,
		smtp_accounts: nextAccounts,
		registration_enabled:
			typeof input.registration_enabled === "boolean"
				? input.registration_enabled
				: current.registration_enabled,
	};

	if (next.webhook_url && !/^https?:\/\//i.test(next.webhook_url)) {
		throw new Error("Webhook URL 必须以 http:// 或 https:// 开头");
	}
	await setSetting(db, EMAIL_CONFIG_KEY, JSON.stringify(next));
	return getPublicEmailConfigSummary(db);
}

export async function sendEmail(
	db: D1Database,
	cfg: EmailConfig,
	payload: {
		to: string;
		subject: string;
		text: string;
		html: string;
		code?: string;
		purpose?: string;
	},
	options?: { smtpAccountId?: string },
): Promise<{ via: string }> {
	const fromName = cfg.from_name || "抖音简介书";

	if (cfg.provider === "smtp" || options?.smtpAccountId) {
		const poolState = await getSmtpPoolState(db);

		// Direct single-channel test send
		if (options?.smtpAccountId) {
			const acc = cfg.smtp_accounts.find(
				(a) => a.id === options.smtpAccountId,
			);
			if (!acc) {
				throw new Error("未找到指定的 SMTP 通道");
			}
			if (!isSmtpAccountReady(acc, cfg.from_email)) {
				throw new Error(
					`SMTP 通道「${acc.label}」配置不完整（需填写服务器、端口、用户名、密钥与发件邮箱）`,
				);
			}
			try {
				await sendSmtpEmail({
					host: acc.host,
					port: acc.port,
					security: acc.security,
					username: acc.user,
					password: acc.pass,
					fromEmail: acc.from_email || cfg.from_email,
					fromName: acc.from_name || fromName,
					toEmail: payload.to,
					subject: payload.subject,
					text: payload.text,
					html: payload.html,
				});
				poolState.counts[acc.id] = Number(poolState.counts[acc.id] || 0) + 1;
				delete poolState.last_errors[acc.id];
				poolState.last_used_id = acc.id;
				await saveSmtpPoolState(db, poolState);
				return { via: acc.label || acc.host };
			} catch (err) {
				poolState.last_errors[acc.id] =
					err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160);
				await saveSmtpPoolState(db, poolState);
				throw err;
			}
		}

		const enabledReady = cfg.smtp_accounts.filter(
			(a) => a.enabled && isSmtpAccountReady(a, cfg.from_email),
		);
		if (!enabledReady.length) {
			throw new Error("暂无已启用的可用 SMTP 通道，请在后台启用至少一个配置完整的 SMTP");
		}
		const available = enabledReady.filter(
			(a) => a.daily_limit <= 0 || Number(poolState.counts[a.id] || 0) < a.daily_limit,
		);
		if (!available.length) {
			throw new Error(
				"所有已启用的 SMTP 通道今日额度均已用完，请明日再试或启用其他 SMTP",
			);
		}

		const startIdx = poolState.cursor % available.length;
		const errors: string[] = [];
		for (let offset = 0; offset < available.length; offset += 1) {
			const idx = (startIdx + offset) % available.length;
			const acc = available[idx];
			try {
				await sendSmtpEmail({
					host: acc.host,
					port: acc.port,
					security: acc.security,
					username: acc.user,
					password: acc.pass,
					fromEmail: acc.from_email || cfg.from_email,
					fromName: acc.from_name || fromName,
					toEmail: payload.to,
					subject: payload.subject,
					text: payload.text,
					html: payload.html,
				});
				poolState.cursor = (startIdx + offset + 1) % 1_000_000;
				poolState.counts[acc.id] = Number(poolState.counts[acc.id] || 0) + 1;
				delete poolState.last_errors[acc.id];
				poolState.last_used_id = acc.id;
				await saveSmtpPoolState(db, poolState);
				return { via: acc.label || acc.host };
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				poolState.last_errors[acc.id] = msg.slice(0, 160);
				errors.push(`${acc.label}: ${msg.slice(0, 100)}`);
			}
		}

		await saveSmtpPoolState(db, poolState);
		throw new Error(`所有可用 SMTP 通道均发送失败（${errors.join("；")}）`);
	}

	if (!isEmailConfigured(cfg)) {
		throw new Error("邮件服务尚未配置，请先在后台「登录与安全」中配置发信服务");
	}

	if (cfg.provider === "resend") {
		const res = await fetch("https://api.resend.com/emails", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${cfg.api_key}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				from: `${fromName} <${cfg.from_email}>`,
				to: [payload.to],
				subject: payload.subject,
				text: payload.text,
				html: payload.html,
			}),
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => "");
			throw new Error(`Resend 发信失败 (${res.status}): ${detail.slice(0, 240)}`);
		}
		return { via: "resend" };
	}

	if (cfg.provider === "brevo") {
		const res = await fetch("https://api.brevo.com/v3/smtp/email", {
			method: "POST",
			headers: {
				"api-key": cfg.api_key,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({
				sender: { name: fromName, email: cfg.from_email },
				to: [{ email: payload.to }],
				subject: payload.subject,
				textContent: payload.text,
				htmlContent: payload.html,
			}),
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => "");
			throw new Error(`Brevo 发信失败 (${res.status}): ${detail.slice(0, 240)}`);
		}
		return { via: "brevo" };
	}

	if (cfg.provider === "webhook") {
		const headers: Record<string, string> = {
			"Content-Type": "application/json",
		};
		if (cfg.api_key) {
			headers.Authorization = `Bearer ${cfg.api_key}`;
		}
		const res = await fetch(cfg.webhook_url, {
			method: "POST",
			headers,
			body: JSON.stringify({
				to: payload.to,
				from_email: cfg.from_email,
				from_name: fromName,
				subject: payload.subject,
				text: payload.text,
				html: payload.html,
				code: payload.code || "",
				purpose: payload.purpose || "",
			}),
		});
		if (!res.ok) {
			const detail = await res.text().catch(() => "");
			throw new Error(`Webhook 发信失败 (${res.status}): ${detail.slice(0, 240)}`);
		}
		return { via: "webhook" };
	}

	throw new Error("邮件服务尚未配置");
}

export async function sendVerificationEmail(
	db: D1Database,
	cfg: EmailConfig,
	to: string,
	code: string,
	purpose: "register" | "reset_password",
): Promise<{ via: string }> {
	const actionLabel = purpose === "register" ? "注册阅读账户" : "重置登录密码";
	const brand = cfg.from_name || "抖音简介书";
	const subject = `【${brand}】${actionLabel}验证码：${code}`;
	const text = `您好，您正在${brand}${actionLabel}，验证码为：${code}，10 分钟内有效。如非本人操作，请忽略此邮件。`;
	const html = `<!DOCTYPE html>
<html lang="zh-CN">
<body style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;background:#f7f4ef;color:#2c2825;padding:24px;">
  <div style="max-width:460px;margin:0 auto;background:#fff;border-radius:12px;padding:28px 24px;border:1px solid #e6dfd5;">
    <h2 style="margin:0 0 12px;font-size:18px;color:#2c2825;">${escapeHtml(brand)} · ${actionLabel}</h2>
    <p style="margin:0 0 18px;line-height:1.6;color:#5c554d;">请在页面中输入以下 6 位验证码（10 分钟内有效）：</p>
    <div style="font-size:28px;font-weight:700;letter-spacing:6px;text-align:center;background:#f6f1ea;color:#8c4a32;padding:14px 18px;border-radius:10px;margin-bottom:18px;">${escapeHtml(code)}</div>
    <p style="margin:0;font-size:12px;color:#8d857c;line-height:1.6;">如非本人操作，请忽略此邮件。</p>
  </div>
</body>
</html>`;
	return sendEmail(db, cfg, { to, subject, text, html, code, purpose });
}

export async function sendTestEmail(
	db: D1Database,
	cfg: EmailConfig,
	to: string,
	smtpAccountId?: string,
): Promise<{ via: string }> {
	const brand = cfg.from_name || "抖音简介书";
	const subject = `【${brand}】邮件服务测试`;
	const text = `这是一封来自 ${brand} 的测试邮件。如果您收到此邮件，说明读者注册验证码发信服务已配置成功。`;
	const html = `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;padding:20px;color:#2c2825;"><h3 style="margin:0 0 8px;">${escapeHtml(brand)} · 邮件服务测试</h3><p style="margin:0;line-height:1.6;">如果您收到此邮件，说明读者注册验证码发信服务已配置成功。</p></div>`;
	return sendEmail(db, cfg, { to, subject, text, html, purpose: "test" }, { smtpAccountId });
}
