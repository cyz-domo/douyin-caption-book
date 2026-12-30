import { getSetting, setSetting } from "./auth.ts";

export type EmailProvider = "none" | "resend" | "brevo" | "webhook";

export interface EmailConfig {
	provider: EmailProvider;
	api_key: string;
	from_email: string;
	from_name: string;
	webhook_url: string;
	registration_enabled: boolean;
}

export interface EmailConfigSummary {
	provider: EmailProvider;
	has_api_key: boolean;
	api_key_preview: string;
	from_email: string;
	from_name: string;
	webhook_url: string;
	registration_enabled: boolean;
	configured: boolean;
}

const EMAIL_CONFIG_KEY = "email_config";

const DEFAULT_EMAIL_CONFIG: EmailConfig = {
	provider: "none",
	api_key: "",
	from_email: "",
	from_name: "抖音简介书",
	webhook_url: "",
	registration_enabled: true,
};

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
	if (raw === "resend" || raw === "brevo" || raw === "webhook") return raw;
	return "none";
}

export async function getEmailConfig(db: D1Database): Promise<EmailConfig> {
	const raw = await getSetting(db, EMAIL_CONFIG_KEY);
	if (!raw) return { ...DEFAULT_EMAIL_CONFIG };
	try {
		const parsed = JSON.parse(raw) as Partial<EmailConfig>;
		return {
			provider: normalizeProvider(parsed.provider),
			api_key: typeof parsed.api_key === "string" ? parsed.api_key.trim() : "",
			from_email:
				typeof parsed.from_email === "string" ? parsed.from_email.trim() : "",
			from_name:
				typeof parsed.from_name === "string" && parsed.from_name.trim()
					? parsed.from_name.trim()
					: DEFAULT_EMAIL_CONFIG.from_name,
			webhook_url:
				typeof parsed.webhook_url === "string" ? parsed.webhook_url.trim() : "",
			registration_enabled: parsed.registration_enabled !== false,
		};
	} catch {
		return { ...DEFAULT_EMAIL_CONFIG };
	}
}

export function isEmailConfigured(cfg: EmailConfig): boolean {
	if (cfg.provider === "resend" || cfg.provider === "brevo") {
		return Boolean(cfg.api_key && cfg.from_email);
	}
	if (cfg.provider === "webhook") {
		return Boolean(cfg.webhook_url && /^https?:\/\//i.test(cfg.webhook_url));
	}
	return false;
}

export async function getPublicEmailConfigSummary(
	db: D1Database,
): Promise<EmailConfigSummary> {
	const cfg = await getEmailConfig(db);
	return {
		provider: cfg.provider,
		has_api_key: Boolean(cfg.api_key),
		api_key_preview: maskSecret(cfg.api_key),
		from_email: cfg.from_email,
		from_name: cfg.from_name,
		webhook_url: cfg.webhook_url,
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
		registration_enabled?: boolean;
	},
): Promise<EmailConfigSummary> {
	const current = await getEmailConfig(db);
	const nextApiKey = input.clear_api_key
		? ""
		: typeof input.api_key === "string" && input.api_key.trim()
			? input.api_key.trim()
			: current.api_key;
	const next: EmailConfig = {
		provider:
			input.provider !== undefined
				? normalizeProvider(input.provider)
				: current.provider,
		api_key: nextApiKey,
		from_email:
			typeof input.from_email === "string"
				? input.from_email.trim()
				: current.from_email,
		from_name:
			typeof input.from_name === "string" && input.from_name.trim()
				? input.from_name.trim()
				: current.from_name,
		webhook_url:
			typeof input.webhook_url === "string"
				? input.webhook_url.trim()
				: current.webhook_url,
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
	cfg: EmailConfig,
	payload: {
		to: string;
		subject: string;
		text: string;
		html: string;
		code?: string;
		purpose?: string;
	},
): Promise<void> {
	if (!isEmailConfigured(cfg)) {
		throw new Error("邮件服务尚未配置，请先在后台「登录与安全」中配置发信服务");
	}

	const fromName = cfg.from_name || "抖音简介书";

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
		return;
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
		return;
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
	}
}

export async function sendVerificationEmail(
	cfg: EmailConfig,
	to: string,
	code: string,
	purpose: "register" | "reset_password",
): Promise<void> {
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
	await sendEmail(cfg, { to, subject, text, html, code, purpose });
}

export async function sendTestEmail(
	cfg: EmailConfig,
	to: string,
): Promise<void> {
	const brand = cfg.from_name || "抖音简介书";
	const subject = `【${brand}】邮件服务测试`;
	const text = `这是一封来自 ${brand} 的测试邮件。如果您收到此邮件，说明读者注册验证码发信服务已配置成功。`;
	const html = `<div style="font-family:-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;padding:20px;color:#2c2825;"><h3 style="margin:0 0 8px;">${escapeHtml(brand)} · 邮件服务测试</h3><p style="margin:0;line-height:1.6;">如果您收到此邮件，说明读者注册验证码发信服务已配置成功。</p></div>`;
	await sendEmail(cfg, { to, subject, text, html, purpose: "test" });
}
