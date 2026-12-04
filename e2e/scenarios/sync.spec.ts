import { expect } from "@playwright/test"
import { test } from "../fixtures.js"

test("syncs changes in both directions between browser clients", async ({
	page1,
	page2,
}) => {
	const todoText = `Shared todo ${crypto.randomUUID()}`
	await page1.getByLabel("New todo").fill(todoText)
	await page1.getByRole("button", { name: "Add", exact: true }).click()

	const checkbox = page1.getByRole("checkbox", { name: todoText })
	const observerCheckbox = page2.getByRole("checkbox", { name: todoText })
	await expect(checkbox).not.toBeChecked()
	await expect(observerCheckbox).not.toBeChecked()

	await page2.locator("label").filter({ hasText: todoText }).click()
	await expect(observerCheckbox).toBeChecked()
	await expect(checkbox).toBeChecked()

	await page1
		.getByRole("button", { name: `Delete ${todoText}`, exact: true })
		.click()
	await expect(checkbox).toHaveCount(0)
	await expect(observerCheckbox).toHaveCount(0)
})
