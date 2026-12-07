import * as fs from "fs"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import * as path from "path"
import ts from "typescript"

// The test package resolves CommonJS js-yaml; load through its actual exports.
const yaml = createRequire(import.meta.url)("js-yaml") as typeof import("js-yaml")
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

describe("managed release", () => {
  const workflow = fs.readFileSync(path.join(root, ".github/workflows/managed-release.yml"), "utf8")

  // The downstream release path is one workflow. Upstream npm, package, and
  // container workflows must not remain as competing publishers.
  it("keeps exactly one downstream release workflow", () => {
    const workflows = fs.readdirSync(path.join(root, ".github/workflows"))
    assert.deepEqual(workflows, ["managed-release.yml"])
    assert.doesNotMatch(workflow, /NPM_TOKEN|npm publish|id-token:|docker|nfpm|goreleaser|release-gcp/i)
    assert.ok(workflow.includes("contents: write"))
    assert.ok(workflow.includes("inputs.publish"))
    assert.match(workflow, /git apply --whitespace=nowarn "patches\/\$patch"\n\s+done < patches\/series/)
    assert.doesNotMatch(workflow, /quilt push|git apply[^\n]*--(?:3way|reject)/)
  })

  // Dispatch packaging and publishing must agree on the candidate version,
  // and the source metadata keeps the upstream code-server tag separate.
  it("targets the 4.146.0-kk.2 candidate without replacing the previous tag", () => {
    assert.equal(workflow.match(/4\.146\.0-kk\.2/g)?.length, 2)
    assert.doesNotMatch(workflow, /4\.146\.0-kk\.1|4\.145\.2-kk\./)
    assert.ok(workflow.includes('--arg upstreamTag "v4.146.0"'))
    assert.ok(workflow.includes("tag=v4.146.0-kk.2"))
  })

  // A managed-view patch that misses a VS Code file leaves the built server
  // without the runtime contract, so keep the series and patch inventory
  // explicit.
  it("ships every managed-view VS Code change through the patch series", () => {
    const series = fs
      .readFileSync(path.join(root, "patches/series"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
    assert.equal(series.length, 35)
    assert.equal(new Set(series).size, series.length)
    assert.deepEqual(series.slice(-6), [
      "csp-hashes.diff",
      "managed-runtime.diff",
      "managed-views.diff",
      "managed-workbench.diff",
      "studio-native-actions.diff",
      "editor-reload.diff",
    ])
    const patch = fs.readFileSync(path.join(root, "patches/managed-views.diff"), "utf8")
    for (const file of [
      "src/vs/base/parts/ipc/common/ipc.ts",
      "src/vs/platform/remote/common/remoteAgentConnection.ts",
      "src/vs/platform/remote/common/remoteAgentEnvironment.ts",
      "src/vs/server/node/extensionHostConnection.ts",
      "src/vs/server/node/managedViews.ts",
      "src/vs/server/node/remoteExtensionHostAgentServer.ts",
      "src/vs/server/node/remoteExtensionManagement.ts",
      "src/vs/server/node/remoteTerminalChannel.ts",
      "src/vs/server/node/serverServices.ts",
      "src/vs/server/node/webClientServer.ts",
      "src/vs/server/test/node/managedViews.test.ts",
    ]) {
      assert.ok(patch.includes(`diff --git a/lib/vscode/${file} b/lib/vscode/${file}`), file)
    }
  })

  it("keeps the workspace transient flag getter-only in the patch series", () => {
    const patch = fs.readFileSync(path.join(root, "patches/managed-runtime.diff"), "utf8")
    assert.doesNotMatch(patch, /^\+\s*set transient\(/m)
  })

  // The server option must be declared and typed before server.main can route
  // managed shared storage to the environment service.
  it("passes managed shared storage through the typed server contract", () => {
    const integration = fs.readFileSync(path.join(root, "patches/integration.diff"), "utf8")
    const managedViews = fs.readFileSync(path.join(root, "patches/managed-views.diff"), "utf8")
    assert.ok(integration.includes("'shared-data-dir': OPTIONS['shared-data-dir']"))
    assert.ok(integration.includes("'shared-data-dir'?: string;"))
    assert.ok(managedViews.includes("ServerEnvironmentService managed shared data"))
    assert.ok(managedViews.includes("environmentService.appSharedDataHome.fsPath, URI.file(sharedDataDir).fsPath"))
  })

  // Quilt applies only the number of lines declared in a unified-diff hunk. Parse
  // the resulting new-file source so a stale count cannot silently truncate it.
  it("keeps the patched managed-view test complete and syntactically valid", () => {
    const patch = fs.readFileSync(path.join(root, "patches/managed-views.diff"), "utf8")
    const fileDiff = patch
      .split("diff --git ")
      .find((section) =>
        section.startsWith(
          "a/lib/vscode/src/vs/server/test/node/managedViews.test.ts b/lib/vscode/src/vs/server/test/node/managedViews.test.ts",
        ),
      )
    assert.ok(fileDiff, "managedViews core test patch section must exist")
    const [, declaredLines, hunkBody] = fileDiff.match(/@@ -0,0 \+1,(\d+) @@\n([\s\S]*)$/) ?? []
    assert.ok(declaredLines, "managedViews core test must be a new-file hunk")
    const addedLines = hunkBody
      .split("\n")
      .filter((line) => line.startsWith("+"))
      .map((line) => line.slice(1))
    assert.equal(addedLines.length, Number(declaredLines), "patch hunk line count must include the complete test")
    const source = addedLines.slice(0, Number(declaredLines)).join("\n")
    const parsed = ts.createSourceFile("managedViews.test.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    assert.deepEqual(parsed.parseDiagnostics, [], "patched managedViews core test must parse without syntax errors")
  })

  // The bridge can invoke this globally registered no-argument command; it
  // refreshes the Explorer without opening a view, while only managed startup
  // receives the initial Dark Modern fallback.
  it("registers a no-reveal refresh command and managed-only initial Dark Modern fallback", () => {
    const patch = fs.readFileSync(path.join(root, "patches/managed-workbench.diff"), "utf8")
    assert.ok(
      patch.includes(
        "'kk-studio.refreshExplorer', (accessor: ServicesAccessor) => accessor.get(IExplorerService).refresh(false)",
      ),
    )
    assert.ok(patch.includes("refresh(reveal?: boolean): Promise<void>"))
    assert.ok(
      patch.includes("configurationDefaults: managedView ? { 'workbench.colorTheme': 'Dark Modern' } : undefined"),
    )
    assert.ok(
      patch.includes(
        "initialColorTheme: managedView ? { themeType: ColorScheme.DARK, colors: managedInitialColorThemeColors } : undefined",
      ),
    )
    assert.doesNotMatch(patch, /openView|autoReveal|workbench\.files\.action\.refreshFilesExplorer/)
  })

  // Asset names and provenance are fixed by the product contract, not derived
  // from the host that happens to run the job.
  it("publishes the five native platform archives without replacing an existing release", () => {
    for (const target of ["linux-amd64", "linux-arm64", "windows-amd64", "macos-amd64", "macos-arm64"]) {
      assert.ok(workflow.includes(`-$target.tar.gz`), target)
    }
    assert.ok(workflow.includes("runs-on: ${{ matrix.runner }}"))
    assert.ok(workflow.includes("macos-15-intel"))
    assert.ok(workflow.includes("windows-2022"))
    assert.ok(workflow.includes("ubuntu-22.04"))
    assert.ok(workflow.includes("ubuntu-22.04-arm"))
    assert.ok(workflow.includes("code-server-$version-$target-source.json"))
    assert.ok(workflow.includes("bundledNode"))
    assert.ok(workflow.includes("first configuration snapshot"))
    assert.ok(workflow.includes("managed-workspaces.test.ts"))
    assert.ok(workflow.includes("--draft"))
    assert.ok(workflow.includes("upstreamTag"))
    assert.ok(workflow.includes("forkCommit"))
    assert.ok(workflow.includes("submoduleCommit"))
    assert.ok(workflow.includes("buildNode"))
    assert.ok(!workflow.includes("softprops/action-gh-release"))
    assert.ok(workflow.includes('gh release view "$tag" --repo "$repo"'))
    assert.ok(workflow.includes("already exists and will not be replaced"))
  })

  // Source downloads need authenticated API access; package jobs never need
  // release write permissions or an x86_64 compiler on their ARM64 host.
  it("uses read-only authenticated source downloads and host-compatible ARM64 compilers", () => {
    assert.match(workflow, /permissions:\n {2}contents: read/)
    assert.match(workflow, /name: Build from source\n {8}env:\n {10}GITHUB_TOKEN: \$\{\{ github.token \}\}/)
    assert.ok(workflow.includes("::add-mask::"))
    assert.ok(workflow.includes('if [[ "$OS" == linux && "$ARCH" == amd64 ]]'))
    assert.ok(workflow.includes("export CC=gcc CXX=g++"))
    assert.ok(workflow.includes("export VSCODE_REMOTE_CC=gcc VSCODE_REMOTE_CXX=g++"))
  })

  // The browser runner resolves --run against the selected build output and
  // can otherwise exit successfully without executing a single test.
  it("runs the built workspace snapshot suite and rejects missing or skipped cases", () => {
    assert.ok(workflow.includes("pnpm run test-browser-no-install --build --browser chromium"))
    assert.ok(
      workflow.includes(
        "--run out-build/vs/workbench/services/configuration/test/browser/configurationService.test.js",
      ),
    )
    assert.ok(workflow.includes("--reporter full-json-stream"))
    assert.ok(workflow.includes("stats.tests >= 5"))
    assert.ok(workflow.includes("assert.equal(stats.passes, stats.tests)"))
    assert.ok(workflow.includes("assert.equal(stats.failures, 0)"))
    assert.ok(workflow.includes("assert.equal(stats.pending, 0)"))
  })

  // The real-child regression runs on every native build; Linux AMD64 also
  // exercises the managed and storage browser suites against its release.
  it("gates native builds on managed-view node tests and Linux AMD64 on browser smoke tests", () => {
    const parsed = yaml.load(workflow) as {
      jobs: {
        package: {
          strategy: { matrix: { include: { asset: string }[] } }
          steps: { name?: string; if?: string; run?: string; uses?: string; with?: Record<string, string> }[]
        }
      }
    }
    const job = parsed.jobs.package
    assert.deepEqual(
      job.strategy.matrix.include.map(({ asset }) => asset),
      ["linux-amd64", "linux-arm64", "windows-amd64", "macos-amd64", "macos-arm64"],
    )
    const build = job.steps.find(({ name }) => name === "Build from source")!
    assert.equal(build.if, undefined)
    const commands = build.run!.split("\n").map((line) => line.trim())
    const pnpmSetup = job.steps.findIndex(({ uses }) => uses?.startsWith("pnpm/action-setup@"))
    const nodeSetup = job.steps.findIndex(({ uses }) => uses?.startsWith("actions/setup-node@"))
    assert.ok(pnpmSetup >= 0 && pnpmSetup < nodeSetup)
    assert.equal(job.steps[nodeSetup].with?.cache, "pnpm")
    assert.deepEqual(job.steps[nodeSetup].with?.["cache-dependency-path"].trim().split("\n"), [
      "pnpm-lock.yaml",
      "test/pnpm-lock.yaml",
      "test/e2e/extensions/test-extension/pnpm-lock.yaml",
      "lib/vscode/**/pnpm-lock.yaml",
    ])
    const buildInstall = commands.indexOf("cd lib/vscode/build")
    const preinstall = commands.indexOf("pnpm run preinstall")
    const rootInstall = commands.indexOf("SKIP_SUBMODULE_DEPS=1 pnpm install --frozen-lockfile")
    assert.ok(buildInstall >= 0 && buildInstall < preinstall && preinstall < rootInstall)
    assert.equal(commands[buildInstall + 1], "pnpm install --frozen-lockfile")
    assert.equal(commands[preinstall + 1], "pnpm install --frozen-lockfile")
    const core = commands.indexOf("pnpm run gulp core-ci")
    assert.ok(core > rootInstall)
    assert.equal(
      commands[core + 1],
      "node test/unit/node/index.js --build --run out-build/vs/server/test/node/managedViews.test.ts --timeout 30000",
    )
    const smoke = job.steps.find(({ name }) => name === "Smoke two workspaces in one server")!
    assert.equal(smoke.if, "matrix.asset == 'linux-amd64'")
    const e2e = smoke.run!.split("\n").find((line) => line.includes("pnpm run test:e2e"))!
    assert.deepEqual(e2e.trim().split(/\s+/), [
      'CODE_SERVER_TEST_ENTRY="$PWD/release"',
      "pnpm",
      "run",
      "test:e2e",
      "--project",
      "Chromium",
      "--retries",
      "0",
      "e2e/managed-workspaces.test.ts",
      "e2e/managed-views.test.ts",
      "e2e/storage.test.ts",
    ])
  })

  // Search uses the universal package API, not the build-only ripgrep layout.
  // Windows setup must actually install rsync before the source build starts.
  it("executes the bundled search binary and verifies the Windows copy tool", () => {
    assert.ok(workflow.includes('requireServer("@vscode/ripgrep-universal")'))
    assert.ok(workflow.includes('spawnSync(rgPath, ["--version"]'))
    assert.doesNotMatch(workflow, /"@vscode", "ripgrep", "bin"/)
    assert.ok(workflow.includes('PNPM_CONFIG_SCRIPT_SHELL=$(cygpath -w "$(command -v bash)")'))
    assert.ok(workflow.includes("MSYS_NO_PATHCONV=1 cmd.exe /c"))
    assert.ok(workflow.includes("test -x /c/msys64/usr/bin/rsync.exe"))
  })

  // Every bundled addon is still loaded: CI supplies MSAL's GTK dependency, and
  // Darwin builds Kerberos against its system libraries rather than Linux RTLD names.
  it("supplies native verification dependencies without skipping addon loads", () => {
    assert.match(workflow, /sudo apt-get install -y .*libwebkit2gtk-4\.1-0/)
    assert.match(workflow, /name: Install macOS build dependencies\n {8}if: matrix\.os == 'macos'\n {8}run: \|/)
    assert.ok(workflow.includes('echo "GYP_DEFINES=kerberos_use_rtld=false" >> "$GITHUB_ENV"'))
    assert.ok(workflow.includes("for (const native of natives)"))
    assert.ok(workflow.includes("if (loaded.status !== 0) throw new Error"))
  })

  // Packaging is the upstream source release plus an archive. It must not grow
  // a second package format or silently omit checksums.
  it("removes only the unused Unix deviceid target and verifies the storage entry point", () => {
    assert.ok(workflow.includes('if (process.platform !== "win32")'))
    assert.ok(workflow.includes('"@vscode", "deviceid", "build", "Release", "windows.node"'))
    assert.ok(workflow.includes('requireServer("@vscode/deviceid").getDeviceId'))
    assert.ok(workflow.includes("for (const native of natives)"))
    assert.ok(workflow.includes("if (loaded.status !== 0) throw new Error"))
  })

  // The release archive and checksum remain the only distribution format.
  it("packages only the platform archive and checksum", () => {
    const script = fs.readFileSync(path.join(root, "ci/build/build-packages.sh"), "utf8")
    assert.ok(script.includes('local release_name="code-server-$VERSION-$OS-$ARCH"'))
    assert.ok(script.includes('createHash("sha256")'))
    assert.doesNotMatch(script, /release_nfpm/)
    assert.doesNotMatch(script, /release_gcp/)
    const packageJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      scripts: Record<string, string>
    }
    assert.equal(packageJson.scripts["publish:npm"], undefined)
    assert.equal(packageJson.scripts["publish:docker"], undefined)
  })
})

describe("copilot source exclusion", () => {
  const build = fs.readFileSync(path.join(root, "ci/build/build-vscode.sh"), "utf8")
  const reh = fs
    .readFileSync(path.join(root, "patches/managed-runtime.diff"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .join("\n")

  // Removing the extension after packaging is not sufficient: the dedicated
  // compile and archive tasks must not run in the source build.
  it("removes the dedicated copilot compile and packaging tasks", () => {
    assert.doesNotMatch(build, /compile-copilot-extension-full-build/)
    assert.match(build, /extensions\/copilot/)
    assert.doesNotMatch(reh, /compileCopilotExtensionBuildTask/)
    assert.doesNotMatch(reh, /prepareCopilotRipgrepShim/)
    assert.doesNotMatch(reh, /ensureCopilotPlatformPackage/)
    assert.match(reh, /name !== 'copilot'/)
    assert.match(reh, /compileNonNativeExtensionsBuildTask/)
    assert.match(reh, /compileNativeExtensionsBuildTask/)
  })
})

describe("node version contract", () => {
  it("uses the same Node 24 declared by code-server and VS Code", () => {
    const codeServer = fs.readFileSync(path.join(root, ".node-version"), "utf8").trim()
    const vscode = fs.readFileSync(path.join(root, "lib/vscode/.nvmrc"), "utf8").trim()
    assert.equal(codeServer, "24.22.1")
    assert.equal(vscode, "24.22.1")
    assert.equal(codeServer.startsWith("24."), true)
    assert.equal(vscode.startsWith("24."), true)
  })
})
