import * as fs from "fs"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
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
  type Step = {
    name?: string
    id?: string
    if?: string
    run?: string
    uses?: string
    with?: Record<string, unknown>
    "working-directory"?: string
  }
  type Job = { if: string; needs?: unknown; "runs-on": string; permissions?: Record<string, string>; steps: Step[] }
  const config = yaml.load(workflow) as {
    on: {
      push: { branches: string[]; tags?: unknown }
      workflow_dispatch: { inputs: { publish: { default: boolean } } }
    }
    env: Record<string, string>
    concurrency: { group: string }
    jobs: {
      compile: Job
      package: Job & { strategy: { matrix: { include: { asset: string; runner: string }[] } } }
      publish: Job
    }
  }
  const { compile, package: packaging, publish } = config.jobs
  const targets = ["linux-amd64", "linux-arm64", "windows-amd64", "macos-amd64", "macos-arm64"]
  const step = (job: Job, name: string) => {
    const result = job.steps.find((step) => step.name === name)
    assert.ok(result, `missing step: ${name}`)
    return result
  }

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
  it("targets the 4.151.0-kk.1 candidate without replacing the previous tag", () => {
    assert.deepEqual(config.env, { VERSION: "4.151.0-kk.1", UPSTREAM_TAG: "v4.151.0" })
    assert.equal(workflow.match(/4\.151\.0-kk\.1/g)?.length, 1)
    assert.equal(workflow.match(/v4\.151\.0/g)?.length, 1)
    assert.doesNotMatch(workflow, /4\.(?:146|149|150)\.|kk\.[23]\b/)
    assert.ok(workflow.includes('--arg upstreamTag "$UPSTREAM_TAG"'))
    assert.ok(workflow.includes('tag="v$VERSION"'))
  })

  // StudioSocket open timeouts or attach rejections must surface as retryable
  // TemporarilyNotAvailable errors so VS Code retries within its grace window.
  it("maps StudioSocket open errors to retryable TemporarilyNotAvailable errors", () => {
    const patch = fs.readFileSync(path.join(root, "patches/slim-managed-bridge.diff"), "utf8")
    assert.ok(patch.includes("RemoteAuthorityResolverErrorCode.TemporarilyNotAvailable"))
    assert.ok(patch.includes("new RemoteAuthorityResolverError(cause.message, RemoteAuthorityResolverErrorCode.TemporarilyNotAvailable, cause)"))
  })

  // A managed-view patch that misses a VS Code file leaves the built server
  // without the runtime contract, so keep the series and patch inventory
  // explicit.
  it("ships every managed-view VS Code change through the patch series", () => {
    const series = fs
      .readFileSync(path.join(root, "patches/series"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0)
    assert.equal(series.length, 43)
    assert.equal(new Set(series).size, series.length)
    assert.deepEqual(series.slice(-15), [
      "csp-hashes.diff",
      "managed-runtime.diff",
      "managed-views.diff",
      "managed-workbench.diff",
      "studio-native-actions.diff",
      "editor-reload.diff",
      "slim-managed-bridge.diff",
      "studio-documents-transport.diff",
      "studio-document-replica.diff",
      "studio-documents-session.diff",
      "studio-documents-credential.diff",
      "studio-documents-editor.diff",
      "studio-documents-dirty-indicator.diff",
      "studio-managed-workspace-file.diff",
      "studio-draft-tab-mirror.diff",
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

  // Publishing promotes exact artifacts from another run and never builds or
  // overwrites a tag or release.
  it("only promotes a successful build on a publish dispatch from kk-studio", () => {
    assert.deepEqual(Object.keys(config.jobs), ["compile", "package", "publish"])
    assert.deepEqual(config.on.push, { branches: ["kk-studio"] })
    assert.equal(config.on.workflow_dispatch.inputs.publish.default, false)
    assert.equal(compile.if, "github.event_name != 'workflow_dispatch' || !inputs.publish")
    assert.equal(packaging.if, compile.if)
    assert.equal(
      publish.if,
      "github.event_name == 'workflow_dispatch' && inputs.publish && github.ref == 'refs/heads/kk-studio'",
    )
    assert.equal(publish.needs, undefined)
    assert.match(config.concurrency.group, /inputs\.publish && 'publish' \|\| 'build'/)
    assert.deepEqual(publish.permissions, { contents: "write", actions: "read" })
    assert.doesNotMatch(publish.steps.map(({ run }) => run).join("\n"), /pnpm|build-vscode|core-ci/)
    assert.ok(
      step(publish, "Find the newest successful build for this commit").run!.includes(
        `managed-release.mjs find-build "code-server-$VERSION-"{${targets.join(",")}}`,
      ),
    )
    const download = publish.steps.find(({ uses }) => uses?.startsWith("actions/download-artifact@"))!
    assert.equal(download.with?.["run-id"], "${{ steps.candidate.outputs.run-id }}")
    assert.equal(download.with?.["artifact-ids"], "${{ steps.candidate.outputs.artifact-ids }}")
    assert.equal(download.with?.["merge-multiple"], undefined)
    const run = step(publish, "Publish without replacing an existing release or asset").run!
    for (const command of [
      `for target in ${targets.join(" ")}; do`,
      'git ls-tree "$GITHUB_SHA" -- lib/vscode',
      '"$archive" "$archive.sha256" "$base-source.json"',
      "sha256sum --check --strict",
      ".forkCommit == $fork and .submoduleCommit == $submodule",
      'git ls-remote --refs origin "refs/tags/$tag"',
      'tag_type=$(git cat-file -t "refs/tags/$tag")',
      'if [[ "$tag_type" != tag ]]; then',
      // A retry may reuse only an annotated tag that still peels to this commit.
      'tagged=$(git rev-parse "refs/tags/$tag^{commit}")',
      'if [[ "$tagged" != "$GITHUB_SHA" ]]; then',
      'gh release view "$tag" --repo "$repo"',
      'tag -a "$tag" "$GITHUB_SHA"',
      'git push origin "refs/tags/$tag"',
      "--draft",
      '"${assets[@]}"',
      "--draft=false",
    ]) {
      assert.ok(run.includes(command), command)
    }
    assert.doesNotMatch(run, /--force|--clobber/)
    const source = step(packaging, "Record source metadata").run!
    for (const key of [
      "upstreamTag",
      "forkCommit",
      "submoduleCommit",
      "buildNode",
      "vscodeNode",
      "nativeBuildTarget",
      "bundledNode",
      "target",
      "os",
      "arch",
    ]) {
      assert.ok(source.includes(`${key}:$${key}`), key)
    }
  })

  // Source downloads need authenticated API access; package jobs never need
  // release write permissions or an x86_64 compiler on their ARM64 host.
  it("uses read-only authenticated source downloads and host-compatible ARM64 compilers", () => {
    assert.match(workflow, /permissions:\n {2}contents: read/)
    assert.match(
      workflow,
      /name: Install source build dependencies\n {8}env:\n {10}GITHUB_TOKEN: \$\{\{ github.token \}\}/,
    )
    assert.deepEqual(packaging.permissions, { contents: "read", actions: "read" })
    assert.ok(workflow.includes("::add-mask::"))
    assert.ok(workflow.includes('if [[ "$OS" == linux && "$ARCH" == amd64 ]]'))
    assert.ok(workflow.includes("export CC=gcc CXX=g++"))
    assert.ok(workflow.includes("export VSCODE_REMOTE_CC=gcc VSCODE_REMOTE_CXX=g++"))
  })

  // The browser runner resolves --run against the selected build output and
  // can otherwise exit successfully without executing a single test.
  it("runs the built workspace snapshot suite and rejects missing or skipped cases", () => {
    const run = step(compile, "Run the workspace snapshot browser suite").run!
    assert.doesNotMatch(packaging.steps.map(({ run }) => run).join("\n"), /test-browser-no-install/)
    assert.ok(run.includes("pnpm run test-browser-no-install --build --browser chromium"))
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

  it("gates compile on the credential and built shared-document regressions without skips", () => {
    const credential = step(compile, "Run the shared-document credential test")
    const build = step(compile, "Compile VS Code once")
    const documents = step(compile, "Run the shared-document node suites")
    const workspace = step(compile, "Run the workspace snapshot browser suite")
    const editor = step(compile, "Run the shared-document browser suite")
    const ordered = [credential, build, documents, workspace, editor]
    assert.ok(
      ordered.every((entry, index) => index === 0 || compile.steps.indexOf(entry) > compile.steps.indexOf(ordered[index - 1])),
    )
    for (const gate of [credential, documents, editor]) {
      assert.equal(gate.if, undefined)
      assert.equal(Object.hasOwn(gate, "continue-on-error"), false)
      assert.match(gate.run!, /^set -euo pipefail$/m)
    }

    assert.match(
      credential.run!,
      /node --test --test-reporter=tap test\/release-contract\/studio-documents-credential\.test\.mjs \| tee/,
    )
    assert.ok(credential.run!.includes("grep -Eq '^# pass [1-9][0-9]*$'"))
    assert.ok(credential.run!.includes("grep -Fxq '# skipped 0'"))
    assert.ok(credential.run!.includes("grep -Fxq '# todo 0'"))

    for (const gate of [documents, editor]) {
      assert.equal(gate["working-directory"], "lib/vscode")
    }
    assert.match(documents.run!, /node test\/unit\/node\/index\.ts --build --run "\$file" --timeout 30000 \| tee/)
    assert.deepEqual(documents.run!.match(/^\d+ out-build\/.*\.test\.js$/gm), [
      "2 out-build/vs/server/test/node/studioDocumentsChannel.test.js",
      "6 out-build/vs/workbench/services/textfile/test/common/studioDocumentReplica.test.js",
      "4 out-build/vs/workbench/services/textfile/test/common/studioDocumentsSession.test.js",
      "3 out-build/vs/workbench/services/textfile/test/common/studioDocumentsService.test.js",
    ])
    assert.ok(documents.run!.includes('"$passed" -lt "$minimum"'))
    assert.ok(documents.run!.includes("grep -Eq '^[[:space:]]*[0-9]+ pending'"))
    assert.match(documents.run!, /exit 1/)

    assert.ok(editor.run!.includes("pnpm run test-browser-no-install --build --browser chromium"))
    assert.ok(
      editor.run!.includes("--run out-build/vs/workbench/services/textfile/test/browser/studioSharedEditor.test.js"),
    )
    assert.ok(editor.run!.includes("--reporter full-json-stream | tee"))
    for (const check of [
      "assert.ok(line,",
      "assert.ok(stats.tests >= 2,",
      "assert.equal(stats.passes, stats.tests)",
      "assert.equal(stats.failures, 0)",
      "assert.equal(stats.pending, 0)",
    ]) {
      assert.ok(editor.run!.includes(check), check)
    }
  })

  // The real-child regression runs on every native build; Linux AMD64 also
  // exercises the managed, storage, and webview browser suites against its release.
  it("gates native builds on managed-view node tests and Linux AMD64 on browser smoke tests", () => {
    const smoke = step(packaging, "Smoke two workspaces in one server")
    const results = packaging.steps.find(({ with: inputs }) => inputs?.path === "test/test-results")!
    assert.equal(results.if, "failure() && steps.smoke.outcome == 'failure'")
    assert.equal(results.with?.name, "playwright-linux-amd64-attempt-${{ github.run_attempt }}")
    assert.ok(packaging.steps.indexOf(smoke) < packaging.steps.indexOf(results))
    assert.equal(smoke.id, "smoke")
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
      "--trace",
      "retain-on-failure",
      "e2e/managed-workspaces.test.ts",
      "e2e/managed-views.test.ts",
      "e2e/storage.test.ts",
      "e2e/webview.test.ts",
    ])
  })

  // Keep installs parallel, then gate all native packaging on successful
  // compile and tests, not merely on the presence of the tar.
  it("compiles once and packages the shared outputs on five pinned native runners", () => {
    assert.equal(compile["runs-on"], "ubuntu-22.04-arm")
    assert.equal(packaging["runs-on"], "${{ matrix.runner }}")
    assert.equal(packaging.needs, undefined)
    assert.deepEqual(
      packaging.strategy.matrix.include.map(({ asset }) => asset),
      targets,
    )
    assert.deepEqual(
      packaging.strategy.matrix.include.map(({ runner }) => runner),
      ["ubuntu-22.04", "ubuntu-22.04-arm", "windows-2022", "macos-15-intel", "macos-26"],
    )
    assert.doesNotMatch(workflow, /gulp core-ci|cache: pnpm|cache-dependency-path/)
    for (const job of [compile, packaging, publish]) {
      const setup = job.steps.find(({ uses }) => uses?.startsWith("actions/setup-node@"))!
      assert.equal(setup.with?.cache, undefined)
      assert.equal(setup.with?.["package-manager-cache"], false)
      if (job === publish) continue
      const pnpm = job.steps.findIndex(({ uses }) => uses?.startsWith("pnpm/action-setup@"))
      assert.ok(pnpm >= 0 && pnpm < job.steps.indexOf(setup))
      const commands = step(job, "Install source build dependencies")
        .run!.split("\n")
        .map((line) => line.trim())
      const buildInstall = commands.indexOf("cd lib/vscode/build")
      const preinstall = commands.indexOf("pnpm run preinstall")
      const rootInstall = commands.indexOf("SKIP_SUBMODULE_DEPS=1 pnpm install --frozen-lockfile")
      assert.ok(buildInstall >= 0 && buildInstall < preinstall && preinstall < rootInstall)
      assert.equal(commands[buildInstall + 1], "pnpm install --frozen-lockfile")
      assert.equal(commands[preinstall + 1], "pnpm install --frozen-lockfile")
      assert.equal(
        step(job, "Run the managed-view node suite").run,
        "node test/unit/node/index.ts --build --run out-build/vs/server/test/node/managedViews.test.ts --timeout 30000",
      )
    }
    const build = step(compile, "Compile VS Code once")
    assert.match(build.run!, /^ci\/build\/build-vscode\.sh compile$/m)
    assert.match(build.run!, /^cmp lib\/vscode\/\{out-build,out-vscode-reh-web-min\}\/nls\.messages\.json$/m)
    assert.match(
      build.run!,
      /tar -cf .*vscode-compiled\.tar.*\n\s+out-build out-vscode-reh-web-min \.build\/extensions/,
    )
    assert.match(
      step(compile, "Check the release pipeline contract").run!,
      /--test test\/release-contract\/managed-release\.test\.ts/,
    )
    const upload = compile.steps.find(({ uses }) => uses?.startsWith("actions/upload-artifact@"))!
    assert.equal(upload.with?.name, "vscode-compiled")
    assert.equal(upload.with?.["retention-days"], 1)
    assert.ok(compile.steps.indexOf(build) < compile.steps.indexOf(upload))
    assert.ok(compile.steps.indexOf(upload) < compile.steps.indexOf(step(compile, "Run the managed-view node suite")))
    const download = packaging.steps.find(({ uses }) => uses?.startsWith("actions/download-artifact@"))!
    assert.equal(download.with?.name, upload.with?.name)
    // Git Bash tar on Windows treats "D:\..." archive names as remote hosts,
    // so the archive must be downloaded and extracted through a relative path.
    assert.equal(download.with?.path, ".vscode-compiled")
    assert.match(
      step(packaging, "Extract compiled VS Code").run!,
      /^tar -xf \.vscode-compiled\/vscode-compiled\.tar -C lib\/vscode$/m,
    )
    const wait = step(packaging, "Wait for compile and its tests")
    assert.equal(wait.run, "node ci/build/managed-release.mjs wait compile")
    const order = [
      step(packaging, "Install source build dependencies"),
      wait,
      download,
      step(packaging, "Extract compiled VS Code"),
      step(packaging, "Run the managed-view node suite"),
      step(packaging, "Build and verify the platform package"),
      step(packaging, "Record source metadata"),
      step(packaging, "Smoke two workspaces in one server"),
      packaging.steps.find(
        ({ with: inputs }) => inputs?.name === "code-server-${{ env.VERSION }}-${{ matrix.asset }}",
      )!,
    ]
    assert.ok(
      order.every(
        (item, index) => index === 0 || packaging.steps.indexOf(item) > packaging.steps.indexOf(order[index - 1]),
      ),
    )
    assert.equal(order.at(-1)!.with?.["retention-days"], 30)
    const packageBuild = step(packaging, "Build and verify the platform package").run!
    assert.match(packageBuild, /pnpm run build\nci\/build\/build-vscode\.sh package\nKEEP_MODULES=1 pnpm run release/)
    // A matching build Node major or runner architecture is not evidence of the packaged runtime.
    assert.ok(packageBuild.includes("bundledNode !== expectedNode"))
    assert.ok(packageBuild.includes("sourcePackage.nativeBuild?.target"))
    assert.ok(packageBuild.includes('spawnSync(binary, ["-p", "`${process.platform}-${process.arch}`"]'))
    assert.ok(packageBuild.includes("target !== expectedTarget"))
    assert.ok(packageBuild.includes("expectedTarget !== process.env.VSCODE_TARGET"))
    const publishCheckout = publish.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"))!
    assert.equal(publishCheckout.with?.submodules, true)
    const publishGate = step(publish, "Publish without replacing an existing release or asset").run!
    assert.ok(publishGate.includes("native_target=$(jq -er"))
    assert.ok(publishGate.includes("git -C lib/vscode rev-parse HEAD"))
    assert.ok(publishGate.includes("expected_target=darwin-arm64"))
    assert.ok(publishGate.includes(".nativeBuildTarget == $nativeBuildTarget"))
    assert.ok(publishGate.includes(".target == $target"))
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
    assert.match(
      step(packaging, "Install Linux build dependencies").run!,
      /sudo apt-get install -y .*libwebkit2gtk-4\.1-0/,
    )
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
    assert.equal(build.match(/pnpm run gulp core-ci/g)?.length, 1)
    assert.doesNotMatch(build, /compile-copilot-extension-build/)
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
    const vscodePin = path.join(root, "lib/vscode/.nvmrc")
    // An isolated worktree can read the same pinned blob from another local
    // VS Code checkout without populating or editing its submodule.
    let vscode: string
    if (!fs.existsSync(vscodePin) && process.env.VSCODE_TEST_REPO) {
      const gitlink = execFileSync("git", ["rev-parse", "HEAD:lib/vscode"], { cwd: root, encoding: "utf8" }).trim()
      vscode = execFileSync("git", ["show", `${gitlink}:.nvmrc`], {
        cwd: process.env.VSCODE_TEST_REPO,
        encoding: "utf8",
      }).trim()
    } else {
      vscode = fs.readFileSync(vscodePin, "utf8").trim()
    }
    assert.equal(codeServer, "24.22.3")
    assert.equal(vscode, "24.22.3")
    assert.equal(codeServer.startsWith("24."), true)
    assert.equal(vscode.startsWith("24."), true)
  })
})
