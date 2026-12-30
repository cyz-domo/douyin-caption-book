import { connect } from "cloudflare:sockets";

export type SmtpSecurity = "starttls" | "tls";

export interface SmtpSendOptions {
	host: string;
	port: number;
	security: SmtpSecurity;
	username: string;
	password: string;
	fromEmail: string;
	fromName: string;
	toEmail: string;
	subject: string;
	text: string;
	html: string;
}

const SMTP_TIMEOUT_MS = 12_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export function validateSmtpHost(rawHost: string): string {
	const host = String(rawHost || "").trim().toLowerCase();
	if (!host) {
		throw new Error("请填写 SMTP 服务器地址");
	}
	if (host.length > 253 || /[\s\r\n/\\:@]/.test(host)) {
		throw new Error("SMTP 服务器地址格式不正确");
	}
	if (
		host === "localhost" ||
		host === "0.0.0.0" ||
		host === "::1" ||
		host === "[::1]" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local")
	) {
		throw new Error("不允许连接本地或内网 SMTP 地址");
	}
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4) {
		const a = Number(ipv4[1]);
		const b = Number(ipv4[2]);
		if (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168)
		) {
			throw new Error("不允许连接本地或内网 SMTP 地址");
		}
	}
	return host;
}

export function validateSmtpPort(rawPort: unknown): number {
	const port = Number(rawPort);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error("SMTP 端口需为 1-65535 之间的整数");
	}
	if (port === 25) {
		throw new Error(
			"Cloudflare Workers 不支持 25 端口，请使用 587 (STARTTLS) 或 465 (SSL/TLS)",
		);
	}
	return port;
}

function sanitizeHeader(val: string): string {
	return String(val || "").replace(/[\r\n]+/g, " ").trim();
}

function toBase64Utf8(str: string): string {
	const bytes = encoder.encode(str);
	let binary = "";
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const sub = bytes.subarray(i, i + chunkSize);
		binary += String.fromCharCode(...sub);
	}
	return btoa(binary);
}

function wrapBase64(b64: string, width = 76): string {
	const lines: string[] = [];
	for (let i = 0; i < b64.length; i += width) {
		lines.push(b64.slice(i, i + width));
	}
	return lines.join("\r\n");
}

function encodeMimeWord(str: string): string {
	const clean = sanitizeHeader(str);
	if (!clean) return "";
	return `=?UTF-8?B?${toBase64Utf8(clean)}?=`;
}

function dotStuff(raw: string): string {
	return raw
		.replace(/\r?\n/g, "\r\n")
		.split("\r\n")
		.map((line) => (line.startsWith(".") ? `.${line}` : line))
		.join("\r\n");
}

function randomHex(byteLen = 12): string {
	const buf = new Uint8Array(byteLen);
	crypto.getRandomValues(buf);
	let out = "";
	for (const b of buf) out += b.toString(16).padStart(2, "0");
	return out;
}

function buildMimeMessage(opts: SmtpSendOptions): string {
	const fromEmail = sanitizeHeader(opts.fromEmail);
	const toEmail = sanitizeHeader(opts.toEmail);
	const fromDomain = fromEmail.split("@")[1] || "douyin-caption-book.local";
	const boundary = `dybook_${randomHex(12)}`;
	const fromHeader = opts.fromName
		? `${encodeMimeWord(opts.fromName)} <${fromEmail}>`
		: `<${fromEmail}>`;
	const subjectHeader = encodeMimeWord(opts.subject);
	const msgId = `<${Date.now()}.${randomHex(8)}@${fromDomain}>`;
	const dateHeader = new Date().toUTCString();

	const parts = [
		`Date: ${dateHeader}`,
		`Message-ID: ${msgId}`,
		`From: ${fromHeader}`,
		`To: <${toEmail}>`,
		`Subject: ${subjectHeader}`,
		"MIME-Version: 1.0",
		`Content-Type: multipart/alternative; boundary="${boundary}"`,
		"",
		`--${boundary}`,
		'Content-Type: text/plain; charset="UTF-8"',
		"Content-Transfer-Encoding: base64",
		"",
		wrapBase64(toBase64Utf8(opts.text)),
		"",
		`--${boundary}`,
		'Content-Type: text/html; charset="UTF-8"',
		"Content-Transfer-Encoding: base64",
		"",
		wrapBase64(toBase64Utf8(opts.html)),
		"",
		`--${boundary}--`,
		"",
	];
	return parts.join("\r\n");
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise.finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		}),
		new Promise<T>((_, reject) => {
			timer = setTimeout(() => {
				reject(new Error(`SMTP ${label} 超时`));
			}, ms);
		}),
	]);
}

interface SmtpResponse {
	code: number;
	lines: string[];
	raw: string;
}

class SmtpLineReader {
	private buffer = "";
	private reader: ReadableStreamDefaultReader<Uint8Array>;

	constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
		this.reader = reader;
	}

	setReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
		this.buffer = "";
		this.reader = reader;
	}

	private async readLine(): Promise<string> {
		while (true) {
			const idx = this.buffer.indexOf("\n");
			if (idx >= 0) {
				const line = this.buffer.slice(0, idx).replace(/\r$/, "");
				this.buffer = this.buffer.slice(idx + 1);
				return line;
			}
			const { value, done } = await withTimeout(
				this.reader.read(),
				SMTP_TIMEOUT_MS,
				"读取响应",
			);
			if (done) {
				throw new Error("SMTP 连接被服务器提前关闭");
			}
			this.buffer += decoder.decode(value, { stream: true });
			if (this.buffer.length > 64 * 1024) {
				throw new Error("SMTP 服务器响应过长");
			}
		}
	}

	async readResponse(): Promise<SmtpResponse> {
		const lines: string[] = [];
		let code = 0;
		while (true) {
			const line = await this.readLine();
			lines.push(line);
			const match = /^(\d{3})([ -])/.exec(line);
			if (match) {
				code = Number(match[1]);
				if (match[2] === " ") {
					return { code, lines, raw: lines.join(" | ").slice(0, 240) };
				}
			} else if (lines.length >= 20) {
				throw new Error(`SMTP 响应格式异常: ${lines[0].slice(0, 120)}`);
			}
		}
	}
}

function assertCode(resp: SmtpResponse, expected: number[], step: string): void {
	if (!expected.includes(resp.code)) {
		throw new Error(`SMTP ${step} 失败 (${resp.code}): ${resp.raw}`);
	}
}

export async function sendSmtpEmail(opts: SmtpSendOptions): Promise<void> {
	const host = validateSmtpHost(opts.host);
	const port = validateSmtpPort(opts.port);
	const fromEmail = sanitizeHeader(opts.fromEmail);
	const toEmail = sanitizeHeader(opts.toEmail);
	const username = String(opts.username || "").trim();
	const password = String(opts.password || "");

	if (!fromEmail || !toEmail) {
		throw new Error("SMTP 发件人或收件人邮箱不能为空");
	}
	if (/[\r\n<>]/.test(fromEmail) || /[\r\n<>]/.test(toEmail)) {
		throw new Error("SMTP 邮箱地址包含非法字符");
	}
	if (!username || !password) {
		throw new Error("SMTP 用户名或密码/密钥不能为空");
	}

	const ehloDomain = fromEmail.split("@")[1] || "douyin-caption-book.local";
	let socket = connect(
		{ hostname: host, port },
		{
			secureTransport: opts.security === "tls" ? "on" : "starttls",
			allowHalfOpen: false,
		},
	);
	let reader = socket.readable.getReader();
	let writer = socket.writable.getWriter();
	const lineReader = new SmtpLineReader(reader);

	const writeCmd = async (line: string, label: string): Promise<void> => {
		await withTimeout(
			writer.write(encoder.encode(`${line}\r\n`)),
			SMTP_TIMEOUT_MS,
			label,
		);
	};

	const safeRelease = (): void => {
		try {
			reader.releaseLock();
		} catch {}
		try {
			writer.releaseLock();
		} catch {}
	};

	try {
		const greeting = await lineReader.readResponse();
		assertCode(greeting, [220], "连接握手");

		await writeCmd(`EHLO ${ehloDomain}`, "EHLO");
		let ehloResp = await lineReader.readResponse();
		assertCode(ehloResp, [250], "EHLO");

		if (opts.security === "starttls") {
			await writeCmd("STARTTLS", "STARTTLS");
			const startTlsResp = await lineReader.readResponse();
			assertCode(startTlsResp, [220], "STARTTLS");

			// Must release reader/writer locks before upgrading socket to TLS
			safeRelease();
			socket = socket.startTls();
			reader = socket.readable.getReader();
			writer = socket.writable.getWriter();
			lineReader.setReader(reader);

			await writeCmd(`EHLO ${ehloDomain}`, "EHLO(TLS)");
			ehloResp = await lineReader.readResponse();
			assertCode(ehloResp, [250], "EHLO(TLS)");
		}

		const authLine = ehloResp.lines.find((l) =>
			/^250[ -]AUTH\b/i.test(l),
		);
		const supportsPlain = !authLine || /\bPLAIN\b/i.test(authLine);

		if (supportsPlain) {
			const token = toBase64Utf8(`\0${username}\0${password}`);
			await writeCmd(`AUTH PLAIN ${token}`, "AUTH PLAIN");
			const authResp = await lineReader.readResponse();
			assertCode(authResp, [235], "身份验证(PLAIN)");
		} else {
			await writeCmd("AUTH LOGIN", "AUTH LOGIN");
			const loginStart = await lineReader.readResponse();
			assertCode(loginStart, [334], "身份验证(LOGIN)");

			await writeCmd(toBase64Utf8(username), "AUTH LOGIN user");
			const userResp = await lineReader.readResponse();
			assertCode(userResp, [334], "身份验证(用户名)");

			await writeCmd(toBase64Utf8(password), "AUTH LOGIN pass");
			const passResp = await lineReader.readResponse();
			assertCode(passResp, [235], "身份验证(密码)");
		}

		await writeCmd(`MAIL FROM:<${fromEmail}>`, "MAIL FROM");
		const mailFromResp = await lineReader.readResponse();
		assertCode(mailFromResp, [250], "MAIL FROM");

		await writeCmd(`RCPT TO:<${toEmail}>`, "RCPT TO");
		const rcptResp = await lineReader.readResponse();
		assertCode(rcptResp, [250, 251], "RCPT TO");

		await writeCmd("DATA", "DATA");
		const dataResp = await lineReader.readResponse();
		assertCode(dataResp, [354], "DATA");

		const mimeBody = `${dotStuff(buildMimeMessage(opts))}\r\n.`;
		await writeCmd(mimeBody, "发送邮件正文");
		const endResp = await lineReader.readResponse();
		assertCode(endResp, [250], "提交邮件");

		try {
			await writeCmd("QUIT", "QUIT");
		} catch {}
	} finally {
		safeRelease();
		try {
			await socket.close();
		} catch {}
	}
}
