import { defineConfig } from "vitest/config"

export default defineConfig({
	oxc: {
		target: "es2022",
	},
	resolve: {
		alias: {
			"@tanishqkancharla/tandem-server/sql": new URL(
				"./packages/server/src/sql.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/tandem-backend/sql": new URL(
				"./packages/backend/src/sql.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/tandem-backend": new URL(
				"./packages/backend/src/index.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/tandem-sync": new URL(
				"./packages/sync/src/index.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/tandem-core/internal": new URL(
				"./packages/core/src/internal.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/tandem-core/indexeddb": new URL(
				"./packages/core/src/clientStorage/TandemClientIndexedDbStorage.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/gatekeeper": new URL(
				"./packages/gatekeeper/src/Gatekeeper.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/tandem-core": new URL(
				"./packages/core/src/index.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/tandem-server": new URL(
				"./packages/server/src/index.ts",
				import.meta.url,
			).pathname,
			"@tanishqkancharla/tandem-react": new URL(
				"./packages/react/src/index.ts",
				import.meta.url,
			).pathname,
		},
	},
	test: {
		allowOnly: !process.env.CI,
		isolate: false,
	},
})
