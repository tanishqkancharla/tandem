import { expect } from "@playwright/test"
import { test as appTest } from "./fixtures.js"

const test = appTest.extend({
	page: async ({ page }, use) => {
		await page.goto("/")
		await page
			.getByRole("checkbox", { name: "Build something with Tandem" })
			.waitFor()
		await use(page)
	},
})

test("renders the todos seeded by the Hono server", async ({ page }) => {
	await expect(
		page.getByRole("checkbox", { name: "Build something with Tandem" }),
	).not.toBeChecked()
	await expect(
		page.getByRole("checkbox", { name: "Style it with Maui color tokens" }),
	).toBeChecked()
	await expect(page.getByText("1 remaining")).toBeVisible()
})

test("ignores blank todos and normalizes submitted text", async ({ page }) => {
	const todoInput = page.getByLabel("New todo")
	const initialTodoCount = await page.getByRole("checkbox").count()
	await todoInput.fill("   ")
	await page.getByRole("button", { name: "Add", exact: true }).click()
	await expect(page.getByRole("checkbox")).toHaveCount(initialTodoCount)
	await expect(todoInput).toHaveValue("")

	const todoText = `Trimmed todo ${crypto.randomUUID()}`
	await todoInput.fill(`  ${todoText}  `)
	await todoInput.press("Enter")
	await expect(page.getByRole("checkbox", { name: todoText })).toBeVisible()
	await expect(todoInput).toHaveValue("")
	await expect(page.getByRole("checkbox").first()).toHaveAccessibleName(
		todoText,
	)
})

test("updates the remaining count when completing a todo", async ({ page }) => {
	await page
		.locator("label")
		.filter({ hasText: "Build something with Tandem" })
		.click()
	await expect(page.getByText("0 remaining")).toBeVisible()
})
