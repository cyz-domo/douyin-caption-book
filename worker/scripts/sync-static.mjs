import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const workerRoot = resolve(__dirname, "..");
const repoRoot = resolve(workerRoot, "..");
const sourceStaticDir = resolve(repoRoot, "static");
const publicDir = resolve(workerRoot, "public");
const publicStaticDir = resolve(publicDir, "static");

function sha256Short(content) {
	return createHash("sha256").update(content).digest("hex").slice(0, 8);
}

rmSync(publicDir, { recursive: true, force: true });
mkdirSync(publicStaticDir, { recursive: true });

for (const asset of ["reader.css", "reader.js", "style.css", "admin.js", "favicon.svg", "manifest.json"]) {
	cpSync(resolve(sourceStaticDir, asset), resolve(publicStaticDir, asset));
}
cpSync(resolve(sourceStaticDir, "sw.js"), resolve(publicDir, "sw.js"));

const cssHash = sha256Short(readFileSync(resolve(sourceStaticDir, "reader.css")));
const jsHash = sha256Short(readFileSync(resolve(sourceStaticDir, "reader.js")));
const adminCssHash = sha256Short(readFileSync(resolve(sourceStaticDir, "style.css")));
const adminJsHash = sha256Short(readFileSync(resolve(sourceStaticDir, "admin.js")));

let indexHtml = readFileSync(resolve(sourceStaticDir, "index.html"), "utf-8");
indexHtml = indexHtml.replace(
	'href="/static/reader.css"',
	`href="/static/reader.css?v=${cssHash}"`,
);
indexHtml = indexHtml.replace(
	'src="/static/reader.js"',
	`src="/static/reader.js?v=${jsHash}"`,
);
writeFileSync(resolve(publicDir, "index.html"), indexHtml, "utf-8");

let adminHtml = readFileSync(resolve(sourceStaticDir, "admin.html"), "utf-8");
adminHtml = adminHtml.replace(
	'href="/static/style.css"',
	`href="/static/style.css?v=${adminCssHash}"`,
);
adminHtml = adminHtml.replace(
	'src="/static/admin.js"',
	`src="/static/admin.js?v=${adminJsHash}"`,
);
writeFileSync(resolve(publicDir, "admin.html"), adminHtml, "utf-8");

const headersFile = `/*
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: strict-origin-when-cross-origin
  Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; connect-src 'self' https://challenges.cloudflare.com;

/
  Cache-Control: public, max-age=60, s-maxage=300, stale-while-revalidate=86400

/index.html
  Cache-Control: public, max-age=60, s-maxage=300, stale-while-revalidate=86400

/admin
  Cache-Control: no-store

/admin.html
  Cache-Control: no-store

/sw.js
  Cache-Control: no-cache
  Service-Worker-Allowed: /

/static/*
  Cache-Control: public, max-age=3600, stale-while-revalidate=86400
`;
writeFileSync(resolve(publicDir, "_headers"), headersFile, "utf-8");

console.log(
	JSON.stringify({
		synced: true,
		publicDir,
		readerCssVersion: cssHash,
		readerJsVersion: jsHash,
	}),
);
