# Managed views

This fork exposes isolated code-server views to the KK Studio daemon. A view
is a browser workbench bound to one workspace, binding epoch, extension host,
terminal set and management connection.

## View traffic

A view is addressed internally as:

```text
/__kk/ide/view/<viewId>/<bindingEpoch>/...
```

`viewId` is a lowercase canonical UUID and `bindingEpoch` is a positive decimal
string up to `Long.MAX_VALUE`. The view router authenticates the normal
code-server session, checks that the exact view/epoch is `OPEN`, and then adds
the server-verified `x-kk-view-id` and `x-kk-binding-epoch` headers before
delegating to VS Code. For a rebound view it also passes
`x-kk-previous-binding-epoch` from the registry. Browser-supplied `x-kk-*`
identity headers are stripped from every request and WebSocket upgrade,
including management requests.

An old epoch is rejected with HTTP 410. A view cannot be reached through
another view's URL or authorized by another binding.

The Daemon fetches the managed document at `/__kk/ide/view/<viewId>/<bindingEpoch>/`
with the loopback management credential, `x-kk-studio-origin` (Studio's exact
HTTP(S) origin), and `x-kk-studio-static-base` (`/ide-static/<version>`). The
browser loads release-core assets, including the workbench entrypoint, CSS and
fallback translations, from `/ide-static/<version>/lib/vscode/out/` on the IDE
origin. Studio serves that immutable directory from the matching release. The
callback, remote resources, bundled extension assets, and VS Code Webview endpoint
stay relative to the view URL. The Webview keeps its own service worker where the
browser supports it.
The managed document does not load a PWA manifest or register the code-server PWA
service worker.

The workbench runs inside Studio, not as a top-level page. For each VS Code
socket, it transfers one `MessagePort` to the configured Studio origin with
`kk-studio.ide.connect`, the view identity, reconnection token and reconnect flag.
The Daemon upgrades the loopback connection with `skipWebSocketFrames=true`.
Studio sends `open` only after the upgrade succeeds. The port carries unframed bytes as transferable
`ArrayBuffer`s (1–64 KiB per message), with one `data` outstanding per direction
until the consumer acknowledges it with `ack`. `close` ends the stream and
`error` rejects an initial attach. Opening and queued bytes are bounded; bytes
are not retransmitted by the bridge. The iframe does not open a second WebSocket
or receive the Studio connection credential. A socket close during the initial
remote-agent handshake rejects the pending step so VS Code can use its existing
initial-connection retries.

## Workbench actions in Studio

The server passes the registered workspace file to the Workbench; a managed view ignores `folder`, `workspace`, `ew`, and `payload` from the browser URL. Studio can register an empty workspace (`folders: []`) without selecting a directory. Workspace menus cannot replace that binding, but the Daemon bridge can still update workspace folders through the VS Code extension API. This is not a filesystem sandbox.

Open Folder uses the VS Code picker and sends the remote URI path to Studio as-is. New Window asks Studio for another tab, and Close This Workspace (including the File menu's Close Workspace action) asks Studio to close the current tab through its normal close flow. The `kk-studio.ide.native-action` message contains only `type`, `viewId`, `bindingEpoch`, and `action`, plus `directory` for Open Folder. After a rebind, it carries the current epoch; the previous epoch stays in the workbench configuration for layout recovery. Native actions and `kk-studio.ide.workbench-ready` go to the configured Studio parent origin, which can differ from the IDE origin. Open File stays in the current editor. Standalone code-server keeps its usual commands and navigation.

## Startup appearance and readiness

The managed Workbench sends `kk-studio.ide.workbench-ready` once, after its
first layout and editor-group readiness. It does not wait for extensions.
Startup and editor restoration only focus the managed workbench when its
own document has focus, so a background pane leaves the active pane alone.

Studio may stage `lib/vscode/extensions/theme-defaults/themes/kk-studio-dark.json`
and its `KK Studio Dark` contribution in the installed default-theme extension.
The server caches the startup palette from that exact asset and fails the
managed document if the asset is malformed. The fork uses Dark Modern when the
file is absent. Native HTML uses the editor background until the workbench is
rendered; the Workbench uses the palette only for the matching theme setting.
No generated JS, CSS or HTML needs rewriting. Studio serves the matching
compiled `workbench.js` and `workbench.css` from the immutable core prefix.

## Editor layout after refresh

A managed Workbench keeps a synchronous editor layout checkpoint in the tab's
session storage when the document is hidden or is shutting down. Returning to
visibility clears it. When Studio refreshes the top-level page, it rebinds the
view and creates a new iframe at the same external path. The new Workbench
consumes the checkpoint once and uses it only if the workspace and view match
and the epoch is the current or immediately preceding binding. A fresh
registration, including one after close, has no preceding epoch. Standalone
code-server uses this checkpoint only on a browser reload. This checkpoint
restores editor layout, not unsaved edits.

## Management API

The local daemon uses these routes:

| Request                                        | Body/query                      | Result                              |
| ---------------------------------------------- | ------------------------------- | ----------------------------------- |
| `GET /__kk/ide/views`                          | none                            | `{views: [...]}` for active records |
| `GET /__kk/ide/views/:viewId?bindingEpoch=...` | epoch                           | one inspection                      |
| `POST /__kk/ide/views/:viewId`                 | `{bindingEpoch, workspacePath}` | register or rebind                  |
| `DELETE /__kk/ide/views/:viewId`               | `{bindingEpoch, mode}`          | close result                        |

The token comes from `KK_STUDIO_IDE_MANAGEMENT_TOKEN` and is sent as
`x-kk-studio-management-token`. Management requests are accepted only from an
exact loopback peer (`127.0.0.1`, `::1` or `::ffff:127.0.0.1`) with a
constant-time token match. The API is disabled with HTTP 503 when the token is
not configured. The management token is not passed to extension hosts; they
retain the separate Studio bridge token. Tokens, request headers and request
bodies are never logged.

`workspacePath` must canonicalize to an existing `.code-workspace` file. Registering the same view/epoch is idempotent.
Registering the same view with a higher epoch rebinds it; a lower epoch is
rejected as `VIEW_EPOCH_ROLLBACK`. Request bodies are strict: unknown fields,
wrong types, non-canonical IDs and epochs, and bodies above 16 KiB are rejected.
Errors use `{error: "<UPPER_TOKEN>", message: "..."}` with bounded, sanitized
messages.

## Lifecycle and exit evidence

- **Rebind (higher epoch):** the old code-server HTTP/WebSocket traffic,
  management connections and extension host are closed. Existing terminals and
  their PTY-host state are retained for the same view. Other views and the
  shared PTY host are not touched.
- **Close (`discard` or `expired`):** the view's HTTP/WebSocket traffic,
  management connections, extension hosts and terminals are terminated. The
  result is `CLOSED` only after the recorded resources report exit. A timeout or
  failed termination leaves the view in `CLEANUP_FAILED`; it is not reported as
  closed and the same close can be retried. A retry closes only the remaining
  handles.
- **Terminal creation races:** terminal creation is reserved before the shell is
  spawned. A close/rebind waits for admitted creations to settle, and a terminal
  that arrives after the view starts closing is tracked and shut down instead of
  becoming an untracked shell. A request that revives a terminal for a view that
  stopped accepting terminals is rejected before the PTY host is asked for an id,
  so no untracked shell is created.
- **Extension-host startup races:** extension-host starts are also reserved, so
  a close/rebind cannot return before a child that was already starting has
  actually exited. When the view refuses to register the extension host, the
  exact child that was forked is terminated and its exit is awaited before the
  pending start is released, so the extension host cannot outlive the view that
  rejected it.
- **`normal` close:** rejected with `409 DRAFT_STATE_UNKNOWN`. code-server
  cannot observe renderer-only unsaved buffers, so it never claims that a
  workspace is clean. The daemon bridge performs its own dirty check and calls
  this API with `discard` only after that check passes.
- **Closed-history retention:** both the local manager and the embedded VS Code
  tracker retain at most 256 confirmed `CLOSED` records. `inspect` and `close`
  idempotency is guaranteed only while a record remains in that window; older
  closed identities are forgotten and return `VIEW_NOT_FOUND`. `OPEN`,
  `CLOSING` and `CLEANUP_FAILED` records are never evicted.

## Current limitations

- `dirty` is always `unknown`; `draftBackup.supported` is always `false`.
  Renderer-only edits and custom-editor state are not guaranteed to survive a
  discard.
- Management is local-only; there is no remote management transport.
- The managed view path is fixed at `/__kk/ide/view`; Studio's IDE gateway
  serves the external `/ide/<environmentId>/<viewId>/` URL.
- Closing a view never deletes user files.

## Build and verification

With the VS Code submodule checked out and patches applied as described in the
[development workflow](CONTRIBUTING.md#development-workflow):

```bash
# Use the Node version in .node-version and pnpm version in package.json.
nvm use
(cd lib/vscode/build && CI=1 pnpm install --frozen-lockfile)
(
  cd lib/vscode
  if [[ $(uname -sm) == 'Linux x86_64' ]]; then
    export VSCODE_ARCH=x64 npm_config_arch=x64
    source ./build/azure-pipelines/linux/setup-env.sh
  fi
  pnpm run preinstall
  CI=1 pnpm install --frozen-lockfile
)
CI=1 SKIP_SUBMODULE_DEPS=1 pnpm install --frozen-lockfile
export VERSION=4.151.0-kk.1
pnpm run build
pnpm run build:vscode
KEEP_MODULES=1 pnpm run release
./test/node_modules/.bin/playwright install chromium
CODE_SERVER_TEST_ENTRY="$PWD/release" pnpm run test:e2e \
  --project Chromium --retries 0 e2e/managed-workspaces.test.ts e2e/managed-views.test.ts e2e/storage.test.ts e2e/webview.test.ts
node --experimental-strip-types --test test/release-contract/managed-release.test.ts
node --test test/release-contract/managed-release-api.test.mjs
node --experimental-transform-types --test test/release-contract/studio-socket.test.mjs test/release-contract/managed-startup-theme.test.mjs
pnpm run test:unit --coverage=false --runInBand test/unit/node/managedViews.test.ts
```

The VS Code node suite covers the embedded tracker and the extension-host and
terminal races. Run it against the compiled output from `build:vscode`:

```bash
cd lib/vscode
node test/unit/node/index.ts --build \
  --run out-build/vs/server/test/node/managedViews.test.ts --timeout 30000
```

The focused real-browser tests save edits in two workspace files on one server
and exercise isolated managed views. The managed-view test creates a terminal in
each view, rebinds one view to a higher epoch, verifies the old extension host
exited while its terminal stayed alive, verifies the other view is unaffected,
and closes both with PID exit evidence. It also checks normal-close dirty
rejection, the service-worker scope, and a close-during-terminal-start race.
The native-action cases use a distinct parent origin, verify that URL parameters
do not replace the registered workspace, and check the exact action and readiness
payloads after registration and rebind. The iframe
navigation cases exercise checkpoint recovery across a rebind and rejection
after close and fresh registration. The storage suite
checks both browser and remote storage, including checkpoint invalidation when a
hidden document becomes visible.

The shared-document browser suite also checks the internal `kkStudioDraft` tab
mirror used for recovery after the view's streams are cut. Only a managed text
file tab (or the modified side of a text diff) with a confirmed, dirty shared
replica and no unconfirmed local changes carries the read-only `{path, revision}`
reference. The path is the Daemon's canonical host path and the revision is a
positive decimal string. The tab mirror carries no shared text and needs no
renderer command at lease expiry.

## Release entry

The [Managed release workflow](../.github/workflows/managed-release.yml) builds
on a push to `kk-studio` or a dispatch with `publish=false`. It compiles VS Code
once on Linux ARM64 and runs the workspace snapshot browser suite there. The
three bundles write translations to the same test directory, so they run in
sequence with the server-web bundle last. The workflow compares the test messages
with the server-web messages before uploading the shared output. The five native
runners install their dependencies in parallel, then use that compiled
output after the compile job passes. Every platform runs the managed-view node
suite, checks that the bundled Node reports the exact VS Code runtime version and
platform architecture, and verifies native module loading and Copilot exclusion.
Linux AMD64 also runs the managed workspace, managed view, storage, and webview smoke tests
against its packaged build; a smoke failure uploads Playwright results for that
run attempt.

To release `v4.151.0-kk.1`, first confirm the commit at the tip of `kk-studio`
has a successful build with all five platform artifacts. Dispatch the same
workflow on `kk-studio` with `publish=true`. This does not rebuild or wait for an
in-progress build: it promotes the newest successful build of that exact commit
with all five artifacts still available. Platform artifacts are kept for 30 days.
A tag push does not trigger the workflow.

Expected assets per target:

```text
code-server-4.151.0-kk.1-linux-amd64.tar.gz
code-server-4.151.0-kk.1-linux-arm64.tar.gz
code-server-4.151.0-kk.1-windows-amd64.tar.gz
code-server-4.151.0-kk.1-macos-amd64.tar.gz
code-server-4.151.0-kk.1-macos-arm64.tar.gz
```

Each archive has a `.sha256` file and a `-source.json` file. Before publishing,
the workflow verifies all 15 files and their archive checksums, and checks the
source metadata against the fork commit, VS Code submodule, Node version pins,
and platform targets. It refuses to replace an existing release. It pushes an
annotated tag for the verified commit, or reuses an existing annotated tag only
if it points to that commit, then creates a draft, uploads the files, and
publishes the release.
