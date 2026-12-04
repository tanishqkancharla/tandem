import { fileURLToPath } from "node:url"
import react from "@vitejs/plugin-react"
import { defineConfig, type UserConfig } from "vite"

const workspaceRoot = fileURLToPath(new URL("../../../..", import.meta.url))

export function createTodoViteConfig({
	serverUrl,
	port,
}: {
	serverUrl: string
	port: number
}): UserConfig {
	return {
		root: fileURLToPath(new URL(".", import.meta.url)),
		plugins: [react()],
		resolve: {
			alias: {
				"@tanishqkancharla/tandem-core/internal": `${workspaceRoot}/packages/core/src/internal.ts`,
				"@tanishqkancharla/tandem-core": `${workspaceRoot}/packages/core/src/index.ts`,
				"@tanishqkancharla/tandem-react": `${workspaceRoot}/packages/react/src/index.ts`,
			},
		},
		server: {
			host: "127.0.0.1",
			port,
			strictPort: true,
			proxy: { "/api": serverUrl },
		},
	}
}

export default defineConfig(() =>
	createTodoViteConfig({
		serverUrl: `http://127.0.0.1:${process.env.TANDEM_TODO_SERVER_PORT ?? 8787}`,
		port: Number(process.env.TANDEM_TODO_WEB_PORT ?? 5174),
	}),
)
