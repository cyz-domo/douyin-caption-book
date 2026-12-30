import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "douyin-caption-book",
		compatibilityDate: "2026-12-29",
		entrypoint,
		observability: {
			enabled: true,
			logs: { enabled: true },
			traces: { enabled: true, headSamplingRate: 0.05 },
			issues: { enabled: true },
		},
		assets: {
			htmlHandling: "drop-trailing-slash",
			notFoundHandling: "none",
			runWorkerFirst: ["/api/*", "/media/*"],
		},
		env: {
			DB: bindings.d1({
				id: "aa8fce94-f615-4cf3-ae4f-8339dfc8e246",
				name: "douyin-book-db",
			}),
			MEDIA: bindings.r2({
				name: "douyin-book-media",
			}),
			ASSETS: bindings.assets(),
			ADMIN_USERNAME: bindings.text("admin"),
			ADMIN_PASSWORD: bindings.secret(),
			APP_SECRET_KEY: bindings.secret(),
			TURNSTILE_SECRET: bindings.secret(),
			TURNSTILE_HOSTNAMES: bindings.text("douyin-caption-book.cyz13.workers.dev,dybook.6143443.xyz"),
		},
	},
});
