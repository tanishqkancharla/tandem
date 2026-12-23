import { defineConfig, devices } from "@playwright/test"

export default defineConfig({
	testDir: "./scenarios",
	fullyParallel: false,
	workers: 1,
	use: { trace: "retain-on-failure" },
	projects: [{ name: "vite-hono", use: devices["Desktop Chrome"] }],
})
