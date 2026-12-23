import { expect } from "@playwright/test"
import { test } from "../fixtures.js"

test("persists completion across reloads", async ({ page1, page2 }) => {
	const todoText = `Completion todo ${crypto.randomUUID()}`
	await page1.getByLabel("New todo").fill(todoText)
	await page1.getByRole("button", { name: "Add", exact: true }).click()
	await expect(
		page1.getByRole("checkbox", { name: todoText }),
	).not.toBeChecked()

	await page1.locator("label").filter({ hasText: todoText }).click()
	await expect(page2.getByRole("checkbox", { name: todoText })).toBeChecked()
	await page1.reload()
	await expect(page1.getByRole("checkbox", { name: todoText })).toBeChecked()
})

test("persists deletion across reloads", async ({ page1, page2 }) => {
	const todoText = `Deleted todo ${crypto.randomUUID()}`
	await page1.getByLabel("New todo").fill(todoText)
	await page1.getByRole("button", { name: "Add", exact: true }).click()
	await expect(page2.getByRole("checkbox", { name: todoText })).toBeVisible()

	await page1
		.getByRole("button", { name: `Delete ${todoText}`, exact: true })
		.click()
	await expect(page1.getByRole("checkbox", { name: todoText })).toHaveCount(0)
	await expect(page2.getByRole("checkbox", { name: todoText })).toHaveCount(0)
	await page2.reload()
	await page2.getByRole("checkbox").first().waitFor()
	await expect(page2.getByRole("checkbox", { name: todoText })).toHaveCount(0)
})
