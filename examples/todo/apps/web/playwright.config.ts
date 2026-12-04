import { defineConfig, devices } from "@playwright/test"

export default defineConfig({
	testDir: "./e2e",
	fullyParallel: false,
	workers: 1,
	use: { trace: "retain-on-failure" },
	projects: [{ name: "chromium", use: devices["Desktop Chrome"] }],
})
