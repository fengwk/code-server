import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"

const moduleUrl = new URL("../../src/node/studioDocuments.ts", import.meta.url).href

test("the code-server supervisor consumes only the isolated documents credential before spawning children", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict"
    import { spawnSync } from "node:child_process"
    const { getStudioDocumentsToken, setStudioDocumentsToken } = await import(${JSON.stringify(moduleUrl)})
    assert.ok(getStudioDocumentsToken() === "test-document-token")
    assert.ok(!Object.hasOwn(process.env, "KK_STUDIO_IDE_BRIDGE_DOCUMENTS_TOKEN"))
    const projectChild = spawnSync(process.execPath, ["-e", "process.exit(Object.hasOwn(process.env, 'KK_STUDIO_IDE_BRIDGE_DOCUMENTS_TOKEN') ? 1 : 0)"])
    assert.strictEqual(projectChild.status, 0)
    setStudioDocumentsToken(process.env.KK_STUDIO_IDE_BRIDGE_TOKEN)
    assert.strictEqual(getStudioDocumentsToken(), undefined)
    setStudioDocumentsToken(undefined)
    assert.strictEqual(getStudioDocumentsToken(), undefined)
  `,
    ],
    {
      env: {
        ...process.env,
        KK_STUDIO_IDE_BRIDGE_DOCUMENTS_TOKEN: "test-document-token",
        KK_STUDIO_IDE_BRIDGE_TOKEN: "test-legacy-token",
      },
    },
  )
  assert.strictEqual(child.status, 0, child.stderr.toString())
})
