import type { Page } from "@playwright/test"
import * as errore from "errore"
import { test as stackTest } from "../examples/todo/apps/web/e2e/fixtures.js"

export const test = stackTest.extend<{ page1: Page; page2: Page }>({
	page1: async ({ page }, use) => {
		await page.goto("/")
		await page.getByRole("checkbox").first().waitFor()
		await use(page)
	},
	page2: async ({ baseURL, browser }, use) => {
		await using cleanup = new errore.AsyncDisposableStack()
		const context = await browser.newContext({ baseURL })
		cleanup.defer(() => context.close())
		const page = await context.newPage()
		await page.goto("/")
		await page.getByRole("checkbox").first().waitFor()
		await use(page)
	},
})
