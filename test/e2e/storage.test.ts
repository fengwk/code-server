import { promises as fs } from "fs"
import * as path from "path"
import { Page } from "playwright"
import { describe, test, expect } from "./baseFixture"

const tests = [
  {
    name: "browser storage",
    args: [],
  },
  {
    name: "remote storage",
    args: ["--enable-remote-storage"],
  },
]

async function runCommand(page: Page, command: string): Promise<void> {
  // This suite checks persistence, not menu focus. Use the Command Palette shortcut.
  await page.keyboard.press("F1")
  await page.locator(".quick-input-widget input").fill(`>${command}`)
  await page.getByText(command, { exact: true }).click()
}

async function reloadWorkbench(page: Page): Promise<void> {
  // The command flushes state; observe the new document before checking restoration.
  await Promise.all([
    page.waitForEvent("framenavigated", (frame) => frame === page.mainFrame()),
    runCommand(page, "Developer: Reload Window"),
  ])
}

for (const tc of tests) {
  const args = ["--disable-workspace-trust", "--extensions-dir", path.join(__dirname, "./extensions"), ...tc.args]
  describe(tc.name, args, {}, () => {
    test("browser reload restores a newly active editor", async ({ codeServerPage }) => {
      const { page } = codeServerPage
      const fileName = "browser-reload-editor.txt"
      await fs.writeFile(path.join(await codeServerPage.workspaceDir, fileName), "Browser reload marker\n")
      await page.locator(".explorer-folders-view").getByText(fileName, { exact: true }).dblclick()
      const activeFile = page.locator('.tab[aria-selected="true"]').filter({ hasText: fileName })
      await expect(activeFile).toBeVisible()

      // Reload immediately without waiting for the periodic flush or using the workbench command.
      const response = await page.reload({ waitUntil: "domcontentloaded" })
      expect(response?.ok()).toBe(true)
      await expect(activeFile).toBeVisible({ timeout: 20_000 })
    })

    test("clears the editor checkpoint when the document becomes visible again", async ({ codeServerPage }) => {
      const { page } = codeServerPage
      await expect(page.locator(".monaco-workbench")).toBeVisible()
      const checkpoint = await page.evaluate(() => {
        // Drive the browser lifecycle event directly: a headless tab manager
        // need not change document visibility when another tab is activated.
        const key = `code-server.editor-reload.v1:${location.pathname}`
        const setVisibility = (state: DocumentVisibilityState) => {
          Object.defineProperty(document, "visibilityState", { configurable: true, value: state })
          document.dispatchEvent(new Event("visibilitychange"))
        }
        try {
          setVisibility("hidden")
          const hidden = sessionStorage.getItem(key)
          setVisibility("visible")
          return { hidden, visible: sessionStorage.getItem(key) }
        } finally {
          Reflect.deleteProperty(document, "visibilityState")
        }
      })
      expect(checkpoint.hidden).not.toBeNull()
      expect(checkpoint.visible).toBeNull()
    })

    test("workbench reload restores a newly active editor", async ({ codeServerPage }) => {
      const { page } = codeServerPage
      const fileName = "reload-editor.txt"
      const dir = await codeServerPage.workspaceDir
      await fs.writeFile(path.join(dir, fileName), "Editor reload marker\n")
      await page.locator(".explorer-folders-view").getByText(fileName, { exact: true }).dblclick()
      const activeFile = page.locator('.tab[aria-selected="true"]').filter({ hasText: fileName })
      await expect(activeFile).toBeVisible()

      await reloadWorkbench(page)
      await expect(activeFile).toBeVisible()
    })

    test("should store workbench state and secrets", async ({ codeServerPage }) => {
      const { page } = codeServerPage
      // The activation notice is an info toast that hides after 10 s, and the helper
      // waits for that toast without a timeout. Wait before any slower step so a
      // loaded runner cannot let it expire first.
      await codeServerPage.waitForTestExtensionLoaded()

      // Create and open a file. This suite checks persistence, not menu focus: the
      // menu-driven openFile() retries forever and swallows its own errors, so when
      // it stalled on a loaded CI runner the run showed only a bare test timeout.
      const dir = await codeServerPage.workspaceDir
      const file = path.join(dir, "foo")
      await fs.writeFile(file, "bar")
      await page.locator(".explorer-folders-view").getByText("foo", { exact: true }).dblclick()
      await codeServerPage.waitForTab(file)

      // Store a secret.
      const secret = "foo-bar-baz"
      await runCommand(page, "code-server: Set test secret")
      const quickInput = page.locator(".quick-input-widget")
      await expect(quickInput.getByText(/^Secret to store\b/)).toBeVisible()
      const input = quickInput.locator("input")
      await input.fill(secret)
      await input.press("Enter")
      await expect(page.getByText(`Info: set secret: ${secret}`)).toBeVisible()

      // Extension hosts can allocate separate workspace directories while a
      // previous host releases its lock. Check for the actual SQLite database.
      const userDir = path.join(dir, "User/workspaceStorage")
      const dirs = await fs.readdir(userDir, { withFileTypes: true })
      const entries = await Promise.all(
        dirs.filter((entry) => entry.isDirectory()).map((entry) => fs.readdir(path.join(userDir, entry.name))),
      )
      expect(entries.flat().filter((name) => name === "state.vscdb")).toHaveLength(
        tc.args.includes("--enable-remote-storage") ? 1 : 0,
      )

      await reloadWorkbench(page)
      await codeServerPage.waitForTestExtensionLoaded()

      // Should see the same file.
      await codeServerPage.waitForTab(file)

      // Should be able to retrieve the secret.
      await runCommand(page, "code-server: Get test secret")
      await expect(page.getByText(`Info: get secret: ${secret}`)).toBeVisible()
    })
  })
}
