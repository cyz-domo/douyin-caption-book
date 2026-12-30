import { getSetting, setSetting } from "./auth.ts";

export type TurnstileAction = "admin_login" | "reader_login" | "send_code";

export interface SecurityConfig {
	turnstile_enabled: boolean;
	turnstile_sitekey: string;
	email_daily_limit_per_email: number;
	email_daily_limit_global: number;
}

const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
	turnstile_enabled: true,
	turnstile_sitekey: "",
	email_daily_limit_per_email: 5,
	email_daily_limit_global: 80,
};

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
	const num = Number(raw);
	if (!Number.isFinite(num)) return fallback;
	return Math.min(max, Math.max(min, Math.trunc(num)));
}

export async function getSecurityConfig(db: D1Database): Promise<SecurityConfig> {
	const raw = await getSetting(db, "security_config");
	if (!raw) return { ...DEFAULT_SECURITY_CONFIG };
	try {
		const parsed = JSON.parse(raw) as Partial<SecurityConfig>;
		return {
			turnstile_enabled:
				typeof parsed.turnstile_enabled === "boolean"
					? parsed.turnstile_enabled
					: DEFAULT_SECURITY_CONFIG.turnstile_enabled,
			turnstile_sitekey: String(parsed.turnstile_sitekey || "")
				.trim()
				.slice(0, 120),
			email_daily_limit_per_email: clampInt(
				parsed.email_daily_limit_per_email,
				DEFAULT_SECURITY_CONFIG.email_daily_limit_per_email,
				1,
				50,
			),
			email_daily_limit_global: clampInt(
				parsed.email_daily_limit_global,
				DEFAULT_SECURITY_CONFIG.email_daily_limit_global,
				1,
				1000,
			),
		};
	} catch {
		return { ...DEFAULT_SECURITY_CONFIG };
	}
}

export async function saveSecurityConfig(
	db: D1Database,
	input: Partial<SecurityConfig>,
): Promise<SecurityConfig> {
	const current = await getSecurityConfig(db);
	const nextSitekey =
		input.turnstile_sitekey !== undefined
			? String(input.turnstile_sitekey || "").trim().slice(0, 120)
			: current.turnstile_sitekey;

	const next: SecurityConfig = {
		turnstile_enabled:
			typeof input.turnstile_enabled === "boolean"
				? input.turnstile_enabled
				: current.turnstile_enabled,
		turnstile_sitekey: nextSitekey,
		email_daily_limit_per_email:
			input.email_daily_limit_per_email !== undefined
				? clampInt(input.email_daily_limit_per_email, current.email_daily_limit_per_email, 1, 50)
				: current.email_daily_limit_per_email,
		email_daily_limit_global:
			input.email_daily_limit_global !== undefined
				? clampInt(input.email_daily_limit_global, current.email_daily_limit_global, 1, 1000)
				: current.email_daily_limit_global,
	};

	await setSetting(db, "security_config", JSON.stringify(next));
	return next;
}

export async function getPublicSecurityInfo(
	env: Env,
): Promise<{ turnstile_enabled: boolean; turnstile_sitekey: string }> {
	const cfg = await getSecurityConfig(env.DB);
	const active = Boolean(
		cfg.turnstile_enabled &&
			cfg.turnstile_sitekey &&
			(env.TURNSTILE_SECRET || "").trim(),
	);
	return {
		turnstile_enabled: active,
		turnstile_sitekey: active ? cfg.turnstile_sitekey : "",
	};
}

export async function verifyTurnstile(
	env: Env,
	rawToken: string | undefined | null,
	expectedAction: TurnstileAction,
	clientIp: string,
): Promise<{ ok: boolean; error?: string }> {
	const cfg = await getSecurityConfig(env.DB);
	if (!cfg.turnstile_enabled) {
		return { ok: true };
	}

	const secret = (env.TURNSTILE_SECRET || "").trim();
	if (!secret) {
		return { ok: false, error: "人机验证服务未配置，请联系管理员" };
	}

	const token = String(rawToken || "").trim();
	if (!token || token.length > 2048) {
		return { ok: false, error: "请先完成人机验证" };
	}

	const allowedHostnames = new Set(
		(env.TURNSTILE_HOSTNAMES || "")
			.split(",")
			.map((h) => h.trim().toLowerCase())
			.filter(Boolean),
	);
	if (allowedHostnames.size === 0) {
		return { ok: false, error: "人机验证域名白名单未配置" };
	}

	const form = new URLSearchParams({
		secret,
		response: token,
	});
	if (clientIp && clientIp !== "unknown") {
		form.set("remoteip", clientIp);
	}

	let result: {
		success?: boolean;
		action?: string;
		hostname?: string;
	};
	try {
		const res = await fetch(
			"https://challenges.cloudflare.com/turnstile/v0/siteverify",
			{
				method: "POST",
				headers: { "Content-Type": "application/x-www-form-urlencoded" },
				signal: AbortSignal.timeout(10_000),
				body: form,
			},
		);
		if (!res.ok) {
			return { ok: false, error: "人机验证服务暂时不可用，请稍后重试" };
		}
		result = (await res.json()) as {
			success?: boolean;
			action?: string;
			hostname?: string;
		};
	} catch {
		return { ok: false, error: "人机验证失败或超时，请重新验证" };
	}

	const hostname = String(result.hostname || "").trim().toLowerCase();
	if (
		result.success !== true ||
		result.action !== expectedAction ||
		!allowedHostnames.has(hostname)
	) {
		return { ok: false, error: "人机验证失败或已过期，请重新验证" };
	}

	return { ok: true };
}
