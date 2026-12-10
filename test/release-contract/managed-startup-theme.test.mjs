import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { createManagedStartupThemeLoader } from "../../lib/vscode/src/vs/server/node/managedStartupTheme.ts"

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "managed-startup-theme-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, "extensions", "theme-defaults", "themes")
  await mkdir(directory, { recursive: true })
  return { root, file: join(directory, "kk-studio-dark.json") }
}

test("uses Dark Modern only when the packaged asset is absent", async (t) => {
  const { root } = await fixture(t)
  const theme = await createManagedStartupThemeLoader(root)()
  assert.equal(theme.name, "Dark Modern")
  assert.equal(theme.colors["editor.background"], "#1F1F1F")
})

test("loads and caches only the typed palette from the packaged theme", async (t) => {
  const { root, file } = await fixture(t)
  const fallback = await createManagedStartupThemeLoader(root)()
  const colors = { ...fallback.colors, "editor.background": "#123456", "sideBar.background": "#12345688" }
  await writeFile(file, JSON.stringify({ name: "KK Studio Dark", type: "dark", colors: { ...colors, unused: 5 } }))
  const load = createManagedStartupThemeLoader(root)
  const first = load()
  assert.equal(load(), first)
  assert.deepEqual(await first, { name: "KK Studio Dark", colors })
  await rm(file)
  assert.equal(load(), first)
})

test("fails closed for a malformed packaged palette or invalid JSON", async (t) => {
  const { root, file } = await fixture(t)
  const fallback = await createManagedStartupThemeLoader(root)()
  for (const source of [
    "{",
    JSON.stringify({
      name: "KK Studio Dark",
      type: "dark",
      colors: { ...fallback.colors, "editor.background": "#12345688" },
    }),
  ]) {
    await writeFile(file, source)
    await assert.rejects(createManagedStartupThemeLoader(root)(), /Invalid managed startup theme/)
  }
})
