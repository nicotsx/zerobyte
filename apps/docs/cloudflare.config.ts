import type { CloudflareConfig } from "cf/config";

export default {
	worker: {
		name: "zerobyte-docs",
		compatibilityDate: "2025-09-02",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint: "@tanstack/react-start/server-entry",
		assets: {
			runWorkerFirst: ["/sitemap.xml", "/llms.txt"],
		},
	},
} satisfies CloudflareConfig;
