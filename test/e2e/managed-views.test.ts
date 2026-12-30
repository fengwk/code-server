import { randomBytes } from "crypto"
import { promises as fs, writeFileSync } from "fs"
import { once } from "events"
import * as http from "http"
import { createProxyServer } from "http-proxy"
import { AddressInfo, Socket, createConnection } from "net"
import * as path from "path"
import { setTimeout as observeFor } from "timers/promises"
import { Browser, BrowserContext, Page } from "playwright"
import { WebSocket, WebSocketServer } from "ws"
import { expect, test } from "./baseFixture"
import { CodeServer } from "./models/CodeServer"

const TOKEN = "e2e-managed-view-token"
const VIEW_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const VIEW_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
const CORE_ASSET_BASE = "/ide-static/test/lib/vscode/"
// Browser dependency subtrees staged by Studio for this smoke flow, not arbitrary host modules.
const CORE_ASSET_PATHS = [
  "out/",
  "node_modules/@vscode/diff/dist/",
  "node_modules/vscode-oniguruma/release/",
  "node_modules/vscode-textmate/release/",
  "node_modules/@xterm/xterm/lib/",
  ...["clipboard", "image", "ligatures", "progress", "search", "serialize", "unicode11", "webgl"].map(
    (name) => `node_modules/@xterm/addon-${name}/lib/`,
  ),
].map((relative) => CORE_ASSET_BASE + relative)

function isCoreAsset(pathname: string): boolean {
  return CORE_ASSET_PATHS.some((prefix) => pathname.startsWith(prefix))
}

interface ApiResult {
  status: number
  body: any
}

interface ViewPage {
  context: BrowserContext
  page: Page
  fixture: ManagedViewFixture
}

const activeFixtures = new Set<ManagedViewFixture>()

function workbench(page: Page) {
  return page.frameLocator("iframe").locator(".monaco-workbench")
}

async function launchFixturePage(page: Page, fixture: ManagedViewFixture, landingUrl?: string): Promise<string> {
  const origin = await fixture.start()
  activeFixtures.add(fixture)
  await proxyManagedDocument(page, fixture, landingUrl ? new URL(landingUrl).origin : origin)
  page.on("websocket", (webSocket) => fixture.browserWebSocketUrls.push(webSocket.url()))
  page.context().on("request", (request) => {
    const url = new URL(request.url())
    if (url.pathname.includes("/ide-static/")) {
      fixture.staticAssetUrls.push(url.href)
    }
    if (url.pathname.endsWith("/manifest.json")) {
      fixture.manifestRequests.push(url.pathname)
    }
    if (url.pathname.endsWith("/_static/out/browser/serviceWorker.js")) {
      fixture.pwaServiceWorkerRequests.push(url.pathname)
    }
  })
  page.context().on("serviceworker", (worker) => {
    if (new URL(worker.url()).pathname.endsWith("/_static/out/browser/serviceWorker.js")) {
      fixture.pwaServiceWorkers.push(worker.url())
    }
  })
  await page.goto(landingUrl ?? origin)
  return origin
}

async function proxyManagedDocument(page: Page, fixture: ManagedViewFixture, studioOrigin: string): Promise<void> {
  await page.route("**/*", async (route) => {
    const request = route.request()
    const { pathname, search } = new URL(request.url())
    if (isCoreAsset(pathname)) {
      const response = await route.fetch({ url: `${fixture.originUrl()}${pathname}${search}` })
      if (!response.ok()) {
        fixture.staticAssetErrors.push(`${response.status()} ${pathname}`)
      }
      await route.fulfill({ response })
      return
    }
    const segments = pathname.split("/").filter(Boolean)
    const isViewId = (value: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value)
    const directDocument =
      segments.length === 5 &&
      segments[0] === "__kk" &&
      segments[1] === "ide" &&
      segments[2] === "view" &&
      isViewId(segments[3]) &&
      /^[1-9][0-9]*$/.test(segments[4])
    const stableDocument =
      pathname.endsWith("/") &&
      segments.length === 3 &&
      segments[0] === "ide" &&
      segments[1] === "environment" &&
      isViewId(segments[2])
    const managedDocument = directDocument || stableDocument
    if (!request.isNavigationRequest() || !managedDocument) {
      await route.continue()
      return
    }
    fixture.managementTokenPaths.push(pathname)
    await route.continue({
      headers: {
        ...request.headers(),
        ...fixture.headers(),
        "x-kk-studio-origin": studioOrigin,
        "x-kk-studio-management-token": TOKEN,
      },
    })
  })
}

async function assertManagedViewAssets(page: Page, fixture: ManagedViewFixture): Promise<void> {
  expect(fixture.headers()["x-kk-studio-static-base"]).toBe("/ide-static/test")
  expect(fixture.managementTokenPaths.length).toBeGreaterThan(0)
  expect(
    fixture.managementTokenPaths.every(
      (pathname) => pathname.startsWith("/__kk/ide/view/") || pathname.startsWith("/ide/environment/"),
    ),
  ).toBe(true)
  await expect(page.frameLocator("iframe").locator('link[rel="manifest"]')).toHaveCount(0)
  expect(fixture.manifestRequests).toEqual([])
  expect(fixture.pwaServiceWorkerRequests).toEqual([])
  expect(fixture.pwaServiceWorkers).toEqual([])
  const ideFrame = page.frames().find((frame) => frame !== page.mainFrame() && frame.url() !== "about:blank")
  expect(ideFrame).toBeDefined()
  const ideOrigin = new URL(ideFrame!.url()).origin
  expect(fixture.staticAssetUrls.length).toBeGreaterThan(0)
  expect(
    fixture.staticAssetUrls.filter((assetUrl) => {
      const url = new URL(assetUrl)
      return url.origin !== ideOrigin || !isCoreAsset(url.pathname)
    }),
  ).toEqual([])
  const pwaRegistrations = await ideFrame!.evaluate(async () => {
    if (!("serviceWorker" in navigator)) {
      return []
    }
    const registrations = await navigator.serviceWorker.getRegistrations()
    return registrations
      .map((registration) => registration.active?.scriptURL ?? "")
      .filter((url) => url !== "" && new URL(url).pathname.endsWith("/_static/out/browser/serviceWorker.js"))
  })
  expect(pwaRegistrations).toEqual([])
}

function assertFixtureBridgeOnly(fixture: ManagedViewFixture): void {
  expect(fixture.browserWebSocketUrls.length).toBeGreaterThan(0)
  expect(fixture.browserWebSocketUrls).toEqual(fixture.browserWebSocketUrls.map(() => fixture.bridgeUrl()))
}

async function setViewFrame(page: Page, src: string): Promise<void> {
  await page.evaluate((url) => {
    let iframe = document.querySelector("iframe")
    if (!iframe) {
      iframe = document.createElement("iframe")
      iframe.style.cssText = "width: 100%; height: 95vh"
      document.body.append(iframe)
    }
    iframe.src = url
  }, src)
}

/**
 * Studio's parent fixture. It receives the managed workbench's
 * transferred MessagePort and relays unframed VS Code protocol bytes through a
 * fixture-only WebSocket to a raw skipWebSocketFrames upstream connection.
 */
class ManagedViewFixture {
  private readonly server: http.Server
  private readonly bridgeServer = new WebSocketServer({ noServer: true })
  private readonly sockets = new Set<Socket>()
  private readonly webSockets = new Set<WebSocket>()
  private origin = ""
  private readonly staticRoot = path.resolve(
    __dirname,
    "../..",
    process.env.CODE_SERVER_TEST_ENTRY ?? ".",
    "lib/vscode",
  )
  public readonly browserWebSocketUrls: string[] = []
  public readonly managementTokenPaths: string[] = []
  public readonly staticAssetUrls: string[] = []
  public readonly staticAssetErrors: string[] = []
  public readonly manifestRequests: string[] = []
  public readonly pwaServiceWorkerRequests: string[] = []
  public readonly pwaServiceWorkers: string[] = []
  public readonly stats = { upgrades: 0, bytesToUpstream: 0, bytesFromUpstream: 0 }

  public interruptExtensionHost = false
  public interrupted = false

  constructor(private readonly codeServerAddress: string) {
    this.server = http.createServer((req, res) => {
      const pathname = new URL(req.url ?? "/", this.origin).pathname
      if (pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
        res.end(this.parentDocument())
        return
      }
      if (isCoreAsset(pathname)) {
        void this.serveCoreAsset(pathname.slice(CORE_ASSET_BASE.length), res)
        return
      }
      res.writeHead(404).end()
    })

    this.server.on("upgrade", (req, socket, head) => {
      if (req.url !== "/bridge") {
        socket.destroy()
        return
      }
      this.bridgeServer.handleUpgrade(req, socket, head, (webSocket) => {
        this.bridgeServer.emit("connection", webSocket, req)
      })
    })

    this.bridgeServer.on("connection", (webSocket) => {
      this.webSockets.add(webSocket)
      webSocket.once("close", () => this.webSockets.delete(webSocket))
      let attached = false
      let dropReply = false
      let handshake: Buffer | undefined = this.interruptExtensionHost ? Buffer.alloc(0) : undefined
      let upstream: Socket | undefined
      let waitingForUpstreamAck = false
      let pendingUpstreamData: Buffer | undefined
      let pendingOffset = 0
      const sendNextUpstreamData = () => {
        if (!upstream || !pendingUpstreamData || waitingForUpstreamAck || webSocket.readyState !== WebSocket.OPEN) {
          return
        }
        if (pendingOffset >= pendingUpstreamData.length) {
          pendingUpstreamData = undefined
          pendingOffset = 0
          upstream.resume()
          return
        }
        const end = Math.min(pendingOffset + 64 * 1024, pendingUpstreamData.length)
        const chunk = pendingUpstreamData.subarray(pendingOffset, end)
        waitingForUpstreamAck = true
        webSocket.send(chunk, { binary: true }, (error) => {
          if (error) {
            upstream?.destroy(error)
          }
        })
      }
      const sendError = (message: string) => {
        if (webSocket.readyState === WebSocket.OPEN) {
          webSocket.send(JSON.stringify({ type: "error", message }))
        }
      }
      const attach = (message: any) => {
        if (
          message?.type !== "connect" ||
          typeof message.viewId !== "string" ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(message.viewId) ||
          typeof message.bindingEpoch !== "string" ||
          !/^[1-9][0-9]*$/.test(message.bindingEpoch) ||
          typeof message.reconnectionToken !== "string" ||
          typeof message.reconnect !== "boolean"
        ) {
          sendError("Invalid managed bridge connection")
          webSocket.close()
          return
        }
        attached = true
        const target = new URL(this.codeServerAddress.replace("localhost", "127.0.0.1"))
        if (target.protocol !== "http:") {
          sendError("The managed bridge fixture requires the local HTTP test server")
          webSocket.close()
          return
        }
        const query = new URLSearchParams({
          reconnectionToken: message.reconnectionToken,
          reconnection: String(message.reconnect),
          skipWebSocketFrames: "true",
        })
        const requestPath = `/__kk/ide/view/${message.viewId}/${message.bindingEpoch}/websocket?${query}`
        const socket = createConnection({ host: "127.0.0.1", port: Number(target.port) })
        upstream = socket
        this.sockets.add(socket)
        socket.once("close", () => {
          this.sockets.delete(socket)
          webSocket.close()
        })
        socket.once("error", (error) => sendError(error.message))
        let response = Buffer.alloc(0)
        const onHandshake = (chunk: Buffer) => {
          response = Buffer.concat([response, chunk])
          const headerEnd = response.indexOf("\r\n\r\n")
          if (headerEnd === -1) {
            return
          }
          socket.off("data", onHandshake)
          const headers = response.subarray(0, headerEnd).toString("latin1")
          if (!/^HTTP\/1\.1 101\b/.test(headers)) {
            sendError(`Raw upstream rejected the fixture connection: ${headers.split("\r\n", 1)[0]}`)
            socket.destroy()
            return
          }
          this.stats.upgrades++
          socket.on("data", (data) => {
            if (dropReply) {
              // The server saw the request, but Studio switched routes before the reply reached the port.
              this.interrupted = true
              webSocket.close()
              return
            }
            this.stats.bytesFromUpstream += data.length
            if (pendingUpstreamData) {
              socket.destroy(new Error("Unexpected unacknowledged upstream data"))
              return
            }
            pendingUpstreamData = Buffer.from(data)
            pendingOffset = 0
            socket.pause()
            sendNextUpstreamData()
          })
          webSocket.send(JSON.stringify({ type: "open" }))
          const initialData = response.subarray(headerEnd + 4)
          if (initialData.length > 0) {
            pendingUpstreamData = Buffer.from(initialData)
            socket.pause()
            sendNextUpstreamData()
          }
        }
        socket.on("data", onHandshake)
        socket.once("connect", () => {
          const key = randomBytes(16).toString("base64")
          socket.write(
            [
              `GET ${requestPath} HTTP/1.1`,
              `Host: 127.0.0.1:${target.port}`,
              `Origin: ${target.origin}`,
              "Connection: Upgrade",
              "Upgrade: websocket",
              `Sec-WebSocket-Key: ${key}`,
              "Sec-WebSocket-Version: 13",
              "",
              "",
            ].join("\r\n"),
          )
        })
      }

      webSocket.on("message", (data, isBinary) => {
        if (!attached) {
          try {
            attach(JSON.parse(data.toString()))
          } catch {
            sendError("Invalid managed bridge connection message")
            webSocket.close()
          }
          return
        }
        if (isBinary) {
          if (!upstream) {
            return
          }
          const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
          if (handshake && this.interruptExtensionHost) {
            // PersistentProtocol frames may span bridge chunks: type, id, ack, big-endian length, body.
            handshake = Buffer.concat([handshake, bytes])
            while (handshake.length >= 13) {
              const end = 13 + handshake.readUInt32BE(9)
              if (handshake.length < end) {
                break
              }
              if (handshake[0] === 2) {
                const request = JSON.parse(handshake.toString("utf8", 13, end))
                if (request.type === "connectionType") {
                  handshake = undefined
                  if (request.desiredConnectionType === 2) {
                    this.interruptExtensionHost = false
                    dropReply = true
                  }
                  break
                }
              }
              handshake = handshake.subarray(end)
            }
          }
          this.stats.bytesToUpstream += bytes.length
          upstream.write(bytes, (error) => {
            if (error) {
              sendError(error.message)
              return
            }
            if (webSocket.readyState === WebSocket.OPEN) {
              webSocket.send(JSON.stringify({ type: "ack", direction: "iframe" }))
            }
          })
          return
        }
        let message: any
        try {
          message = JSON.parse(data.toString())
        } catch {
          sendError("Invalid managed bridge control message")
          webSocket.close()
          return
        }
        if (message?.type === "ack" && message.direction === "upstream" && waitingForUpstreamAck) {
          waitingForUpstreamAck = false
          if (pendingUpstreamData) {
            pendingOffset = Math.min(pendingOffset + 64 * 1024, pendingUpstreamData.length)
          }
          sendNextUpstreamData()
        } else if (message?.type === "close") {
          upstream?.destroy()
          webSocket.close()
        }
      })
      webSocket.once("close", () => upstream?.destroy())
    })
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve))
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this.origin
  }

  async close(): Promise<void> {
    for (const webSocket of this.webSockets) {
      webSocket.terminate()
    }
    for (const socket of this.sockets) {
      socket.destroy()
    }
    this.bridgeServer.close()
    if (this.server.listening) {
      await new Promise<void>((resolve, reject) => this.server.close((error) => (error ? reject(error) : resolve())))
    }
  }

  headers(): Record<string, string> {
    return {
      "x-kk-studio-origin": this.origin,
      "x-kk-studio-static-base": "/ide-static/test",
    }
  }

  originUrl(): string {
    return this.origin
  }

  bridgeUrl(): string {
    return this.origin.replace(/^http:/, "ws:") + "/bridge"
  }

  parentDocument(): string {
    return `<!doctype html><html><body><iframe style="width:100%;height:95vh"></iframe><script>
      window.__managedViewReadyMessages = [];
      window.addEventListener("message", (event) => {
        const frame = [...document.querySelectorAll("iframe")].find((iframe) => iframe.contentWindow === event.source);
        if (!frame) return;
        const frameOrigin = frame.src ? new URL(frame.src).origin : "";
        const message = event.data;
        if (event.source !== frame.contentWindow || event.origin !== frameOrigin) return;
        if (message?.type === "kk-studio.ide.workbench-ready") {
          window.__managedViewReadyMessages.push({
            message,
            sourceMatches: event.source === frame.contentWindow,
            eventOrigin: event.origin,
            parentOrigin: location.origin,
          });
          return;
        }
        if (message?.type !== "kk-studio.ide.connect" || typeof message.viewId !== "string" ||
            typeof message.bindingEpoch !== "string" || typeof message.reconnectionToken !== "string" ||
            typeof message.reconnect !== "boolean" || event.ports.length !== 1) return;
        const expected = new URL(frame.src);
        const directView = /^\\/__kk\\/ide\\/view\\/([^/]+)\\/([^/]+)\\//.exec(expected.pathname);
        const stableView = /^\\/ide\\/environment\\/([^/]+)\\/$/.exec(expected.pathname);
        if (directView && (directView[1] !== message.viewId || directView[2] !== message.bindingEpoch)) return;
        if (stableView && stableView[1] !== message.viewId) return;
        if ((!directView && !stableView) || !/^[1-9][0-9]*$/.test(message.bindingEpoch)) return;
        const port = event.ports[0];
        const transport = new WebSocket(${JSON.stringify(this.bridgeUrl())});
        transport.binaryType = "arraybuffer";
        port.start();
        port.onmessage = ({ data }) => {
          if (data?.type === "data" && data.bytes instanceof ArrayBuffer && data.bytes.byteLength > 0 && data.bytes.byteLength <= 65536) {
            if (transport.readyState === WebSocket.OPEN) transport.send(data.bytes);
          } else if (data?.type === "ack") {
            if (transport.readyState === WebSocket.OPEN) transport.send(JSON.stringify({type:"ack", direction:"upstream"}));
          } else if (data?.type === "close") {
            if (transport.readyState === WebSocket.OPEN) transport.send(JSON.stringify({type:"close"}));
            port.close();
          }
        };
        transport.onopen = () => transport.send(JSON.stringify({type:"connect", viewId:message.viewId, bindingEpoch:message.bindingEpoch, reconnectionToken:message.reconnectionToken, reconnect:message.reconnect}));
        transport.onmessage = ({ data }) => {
          if (data instanceof ArrayBuffer) {
            port.postMessage({type:"data", bytes:data}, [data]);
            return;
          }
          let control;
          try { control = JSON.parse(data); } catch { return; }
          if (control.type === "open") port.postMessage({type:"open"});
          else if (control.type === "ack" && control.direction === "iframe") port.postMessage({type:"ack"});
          else if (control.type === "error") port.postMessage({type:"error"});
        };
        transport.onerror = () => port.postMessage({type:"error"});
        transport.onclose = () => port.postMessage({type:"close"});
      });
    </script></body></html>`
  }

  private async serveCoreAsset(relativePath: string, res: http.ServerResponse): Promise<void> {
    let decodedPath: string
    try {
      decodedPath = decodeURIComponent(relativePath)
    } catch {
      res.writeHead(400).end()
      return
    }
    const root = this.staticRoot
    const filePath = path.resolve(root, decodedPath)
    if (!filePath.startsWith(`${root}${path.sep}`)) {
      res.writeHead(403).end()
      return
    }
    try {
      const content = await fs.readFile(filePath)
      const extension = path.extname(filePath)
      const contentTypes: Record<string, string> = {
        ".js": "text/javascript",
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".json": "application/json",
        ".html": "text/html",
        ".wasm": "application/wasm",
        ".woff2": "font/woff2",
      }
      const contentType = contentTypes[extension] ?? "application/octet-stream"
      res.writeHead(200, { "content-type": contentType, "cache-control": "public, max-age=31536000, immutable" })
      res.end(content)
    } catch {
      res.writeHead(404).end()
    }
  }
}

function request(address: string, method: string, pathname: string, body?: unknown): Promise<ApiResult> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
    const request = http.request(
      `${address.replace("localhost", "127.0.0.1")}${pathname}`,
      {
        method,
        headers: {
          "x-kk-studio-management-token": TOKEN,
          ...(payload === undefined ? {} : { "content-type": "application/json", "content-length": payload.length }),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8")
          resolve({ status: response.statusCode ?? 0, body: text.length === 0 ? undefined : JSON.parse(text) })
        })
      },
    )
    request.on("error", reject)
    request.end(payload)
  })
}

async function inspect(address: string, viewId: string, epoch: string): Promise<any> {
  const result = await request(address, "GET", `/__kk/ide/views/${viewId}?bindingEpoch=${epoch}`)
  expect(result.status).toBe(200)
  return result.body
}

async function register(address: string, viewId: string, epoch: string, workspacePath: string): Promise<any> {
  const result = await request(address, "POST", `/__kk/ide/views/${viewId}`, { bindingEpoch: epoch, workspacePath })
  expect(result.status).toBe(200)
  return result.body
}

async function close(address: string, viewId: string, epoch: string, mode = "discard"): Promise<ApiResult> {
  return request(address, "DELETE", `/__kk/ide/views/${viewId}`, { bindingEpoch: epoch, mode })
}

async function openView(
  browser: Browser,
  address: string,
  viewId: string,
  epoch: string,
  workspacePath: string,
): Promise<ViewPage> {
  const context = await browser.newContext()
  const page = await context.newPage()
  const fixture = new ManagedViewFixture(address)
  await launchFixturePage(page, fixture)
  await setViewFrame(
    page,
    `${address}/__kk/ide/view/${viewId}/${epoch}/?workspace=${encodeURIComponent(workspacePath)}`,
  )
  await workbench(page).waitFor({ state: "visible", timeout: 120000 })
  await expect.poll(() => fixture.browserWebSocketUrls.length).toBeGreaterThan(0)
  await assertManagedViewAssets(page, fixture)
  assertFixtureBridgeOnly(fixture)
  return { context, page, fixture }
}

async function openCommandPalette(page: Page): Promise<void> {
  const group = workbench(page).locator(".editor-group-container.active")
  if (!(await group.evaluate((element) => element.ownerDocument.hasFocus()))) {
    await group.click({ position: { x: 5, y: 5 } })
  }
  await page.keyboard.press("Control+Shift+P")
}

async function createTerminal(page: Page): Promise<void> {
  await openCommandPalette(page)
  await page.frameLocator("iframe").locator(".quick-input-widget input").waitFor({ state: "visible", timeout: 30000 })
  await page.keyboard.type("Terminal: Create New Terminal", { delay: 20 })
  await page.keyboard.press("Enter")
  await page.frameLocator("iframe").locator("textarea.xterm-helper-textarea").first().waitFor({
    state: "attached",
    timeout: 60000,
  })
}

async function focusRestoredTerminal(page: Page, terminal?: { id: number; pid: number }): Promise<void> {
  await openCommandPalette(page)
  await page.frameLocator("iframe").locator(".quick-input-widget input").waitFor({ state: "visible", timeout: 30000 })
  await page.keyboard.type("Terminal: Focus Terminal", { delay: 20 })
  await page.keyboard.press("Enter")
  // A focused xterm can precede remote PTY replay, during which RemotePty drops input.
  // The global didReplay mark does not wait for remote terminals.
  const xterms = page.frameLocator("iframe").locator(".xterm")
  const marks = terminal
    ? [
        `code/terminal/didRecreateTerminal/${terminal.id}-${terminal.pid}`,
        `code/terminal/didHandleReplay/${terminal.id}`,
      ]
    : []
  await expect
    .poll(
      () =>
        xterms.evaluateAll((terms, required) => {
          return terms.length >= 1 && required.every((name) => performance.getEntriesByName(name, "mark").length > 0)
        }, marks),
      { timeout: 30000 },
    )
    .toBe(true)
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

async function waitForPidExit(pid: number): Promise<void> {
  await expect.poll(() => pidAlive(pid), { timeout: 30000 }).toBe(false)
}

async function descendantPids(root: number): Promise<number[]> {
  const descendants = new Set<number>()
  // Walk only the fixture-owned process and children reported by its own threads.
  const visit = async (pid: number): Promise<void> => {
    let threads: string[]
    try {
      threads = await fs.readdir(`/proc/${pid}/task`)
    } catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        return
      }
      throw error
    }
    for (const thread of threads) {
      let children: string
      try {
        children = await fs.readFile(`/proc/${pid}/task/${thread}/children`, "utf8")
      } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          continue
        }
        throw error
      }
      for (const child of children.trim().split(/\s+/).filter(Boolean).map(Number)) {
        if (!descendants.has(child)) {
          descendants.add(child)
          await visit(child)
        }
      }
    }
  }
  await visit(root)
  return [...descendants]
}

function requestDocumentStatus(address: string, pathname: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${address.replace("localhost", "127.0.0.1")}${pathname}`, { headers }, (response) => {
      response.resume()
      response.on("end", () => resolve(response.statusCode ?? 0))
    })
    req.on("error", reject)
  })
}

test.describe("managed views", () => {
  test.setTimeout(600000)

  // Each test closes its process to prove cleanup; the next test needs a new server and data directory.
  test.use({
    // Playwright rejects fixture factories whose first parameter is not an object pattern.
    // eslint-disable-next-line no-empty-pattern
    codeServer: async ({}, use, testInfo) => {
      await use(
        new CodeServer(
          testInfo.title,
          ["--disable-workspace-trust", "--auth", "none"],
          {
            KK_STUDIO_IDE_MANAGEMENT_TOKEN: TOKEN,
          },
          undefined,
        ),
      )
    },
  })

  test.afterEach(async ({ codeServer }, testInfo) => {
    const staticPaths = new Set<string>()
    const staticErrors: string[] = []
    for (const fixture of activeFixtures) {
      for (const url of fixture.staticAssetUrls) {
        const { pathname } = new URL(url)
        staticPaths.add(pathname)
        if (!isCoreAsset(pathname)) {
          staticErrors.push(`Unexpected static asset: ${pathname}`)
        }
      }
      staticErrors.push(...fixture.staticAssetErrors)
      await fixture.close()
    }
    activeFixtures.clear()
    if (staticPaths.size > 0) {
      await testInfo.attach("managed-static-paths.txt", {
        body: [...staticPaths].sort().join("\n") + "\n",
        contentType: "text/plain",
      })
    }
    const root = await codeServer.pid()
    const children = await descendantPids(root)
    await codeServer.close()
    await waitForPidExit(root)
    for (const pid of children) {
      await waitForPidExit(pid)
    }
    expect(staticErrors).toEqual([])
  })

  test.describe("shared documents", () => {
    const basename = "shared-draft.txt"
    const emptyWorkspaceFile = "empty-directory.code-workspace"
    const bearer = "fixture-only-document-bearer"
    const autoSaveDelay = 300
    let draftText: string
    let holdNextEditFrom: string | undefined
    let pendingEdit: (() => void) | undefined
    let staleReplies: number
    let savedBy: string[]

    test.use({
      // eslint-disable-next-line no-empty-pattern
      codeServer: async ({}, use, testInfo) => {
        const project = testInfo.outputPath("workspace")
        await fs.mkdir(project, { recursive: true })
        const file = path.join(project, basename)
        await fs.writeFile(file, "\uFEFFbase\nlast\n")
        let document = { path: file, revision: "1", text: "base\nlast\n", dirty: false, conflict: false }
        const bridge = new WebSocketServer({ host: "127.0.0.1", port: 0 })
        await once(bridge, "listening")
        const opened = new Set<WebSocket>()
        draftText = document.text
        holdNextEditFrom = undefined
        pendingEdit = undefined
        staleReplies = 0
        savedBy = []
        bridge.on("connection", (socket, req) => {
          const url = new URL(req.url!, "http://127.0.0.1")
          expect(req.headers.authorization === `Bearer ${bearer}`).toBe(true)
          expect(url.pathname).toBe("/bridge/documents")
          const viewId = url.searchParams.get("viewId")!
          expect([VIEW_A, VIEW_B]).toContain(viewId)
          expect(url.searchParams.get("bindingEpoch")).toBe("1")
          socket.on("close", () => opened.delete(socket))
          socket.on("message", (raw, binary) => {
            expect(binary).toBe(false)
            const { id, op, revision, text, edits, path: pathname } = JSON.parse(raw.toString())
            const send = (fields: object) => socket.send(JSON.stringify({ id, ok: true, ...fields }))
            if (op === "list") {
              send({ paths: document.dirty ? [file] : [] })
              return
            }
            if (pathname !== file) {
              // The real document bridge cannot open the managed workspace control file.
              const code = pathname === path.join(project, emptyWorkspaceFile) ? "UNAVAILABLE" : "UNSUPPORTED"
              socket.send(JSON.stringify({ id, ok: false, code }))
              return
            }
            if (op === "open") {
              opened.add(socket)
              send({ document })
              return
            }
            expect(opened.has(socket)).toBe(true)
            if (op === "close") {
              opened.delete(socket)
              send({})
              return
            }
            const commit = () => {
              if (op === "save") {
                savedBy.push(viewId)
              }
              if (revision !== document.revision) {
                staleReplies++
                socket.send(JSON.stringify({ id, ok: false, code: "STALE", document }))
                return
              }
              expect(["edit", "save"]).toContain(op)
              if (op === "edit") {
                let offset = 0
                let applied = ""
                for (const edit of edits) {
                  expect(offset).toBeLessThanOrEqual(edit.start)
                  expect(edit.start).toBeLessThanOrEqual(edit.end)
                  expect(edit.end).toBeLessThanOrEqual(document.text.length)
                  applied += document.text.slice(offset, edit.start) + edit.text
                  offset = edit.end
                }
                expect(applied + document.text.slice(offset)).toBe(text)
              } else {
                expect(document.dirty).toBe(true)
                writeFileSync(file, "\uFEFF" + document.text)
              }
              document = {
                ...document,
                text: op === "edit" ? text : document.text,
                revision: String(Number(revision) + 1),
                dirty: op === "edit",
              }
              draftText = document.text
              send({ document })
              for (const peer of opened) {
                if (peer !== socket && peer.readyState === WebSocket.OPEN) {
                  peer.send(JSON.stringify({ op: "change", document, baseRevision: revision, edits }))
                }
              }
            }
            if (op === "edit" && holdNextEditFrom === viewId) {
              // Hold before CAS, not after commit: the other client must win on this same base.
              expect(revision).toBe(document.revision)
              expect(pendingEdit).toBeUndefined()
              holdNextEditFrom = undefined
              pendingEdit = commit
              return
            }
            commit()
          })
        })
        try {
          const port = (bridge.address() as AddressInfo).port
          await use(
            new CodeServer(
              testInfo.title,
              ["--disable-workspace-trust"],
              {
                KK_STUDIO_IDE_MANAGEMENT_TOKEN: TOKEN,
                KK_STUDIO_IDE_BRIDGE_URL: `http://127.0.0.1:${port}`,
                KK_STUDIO_IDE_BRIDGE_DOCUMENTS_TOKEN: bearer,
              },
              project,
            ),
          )
        } finally {
          for (const socket of bridge.clients) {
            socket.terminate()
          }
          await new Promise<void>((resolve) => bridge.close(() => resolve()))
        }
      },
    })

    test("adding the first managed directory persists and reloads with collaboration enabled", async ({
      browser,
      codeServer,
    }) => {
      await verifyManagedDirectoryChange(codeServer, browser, emptyWorkspaceFile, true)
    })

    async function openSharedViews(browser: Browser, codeServer: CodeServer, secondAutoSave = false) {
      const address = await codeServer.address()
      const workspace = await codeServer.workspaceDir
      const firstWorkspace = path.join(workspace, "first.code-workspace")
      const secondWorkspace = path.join(workspace, "second.code-workspace")
      const configuration = (autoSave: boolean) =>
        JSON.stringify({
          folders: [{ path: workspace }],
          settings: {
            "files.autoSave": autoSave ? "afterDelay" : "off",
            "files.autoSaveDelay": autoSaveDelay,
            "diffEditor.useInlineViewWhenSpaceIsLimited": false,
          },
        })
      await Promise.all([
        fs.writeFile(firstWorkspace, configuration(false)),
        fs.writeFile(secondWorkspace, configuration(secondAutoSave)),
      ])
      await register(address, VIEW_A, "1", firstWorkspace)
      await register(address, VIEW_B, "1", secondWorkspace)
      const first = await openView(browser, address, VIEW_A, "1", firstWorkspace)
      try {
        const second = await openView(browser, address, VIEW_B, "1", secondWorkspace)
        return { first, second, file: path.join(workspace, basename) }
      } catch (error) {
        await first.context.close()
        throw error
      }
    }

    const lines = ".editor-group-container.active .editor-instance .view-lines:visible"

    async function openSharedFile(page: Page) {
      const frame = page.frameLocator("iframe")
      await frame.locator(".explorer-folders-view").getByText(basename, { exact: true }).dblclick({ timeout: 30000 })
      const editor = frame.locator(lines)
      await expect(editor).toContainText("base")
      return editor
    }

    async function insert(page: Page, at: "start" | "end", character: string) {
      await page.frameLocator("iframe").locator(lines).click()
      await page.keyboard.press(at === "start" ? "Control+Home" : "Control+End")
      await page.keyboard.type(character)
    }

    async function runSharedCommand(page: Page, title: string) {
      await openCommandPalette(page)
      const picker = page.frameLocator("iframe").locator(".quick-input-widget")
      await picker.locator("input").fill(`>File: ${title}`)
      await picker.locator("a").filter({ hasText: title }).click({ timeout: 10000 })
      return picker
    }

    test("shares unsaved text and preserves peer edits across native undo and save", async ({
      browser,
      codeServer,
    }) => {
      const { first, second, file } = await openSharedViews(browser, codeServer)
      const frameA = first.page.frameLocator("iframe")
      const frameB = second.page.frameLocator("iframe")
      try {
        const firstLines = await openSharedFile(first.page)
        await insert(first.page, "start", "A")
        await expect(firstLines).toContainText("Abase")
        await expect(frameA.locator(".tab.dirty").filter({ hasText: basename })).toHaveCount(1)
        expect(await fs.readFile(file, "utf8")).toBe("\uFEFFbase\nlast\n")

        await expect.poll(() => draftText).toBe("Abase\nlast\n")
        const picker = await runSharedCommand(second.page, "Open Unsaved Shared Document")
        await picker.getByText(basename, { exact: true }).click()
        const secondLines = frameB.locator(lines)
        await expect(secondLines).toContainText("Abase")
        await expect(frameB.locator(".tab.dirty").filter({ hasText: basename })).toHaveCount(1)
        await insert(second.page, "end", "B")
        await expect(firstLines).toContainText("B")

        await firstLines.click()
        await first.page.keyboard.press("Control+z")
        await expect(secondLines).toContainText("base")
        await expect(secondLines).not.toContainText("Abase")
        await expect(secondLines).toContainText("B")
        await first.page.keyboard.press("Control+s")
        await expect.poll(() => fs.readFile(file, "utf8")).toBe("\uFEFFbase\nlast\nB")
        await expect(frameB.locator(".tab.dirty").filter({ hasText: basename })).toHaveCount(0)
        assertFixtureBridgeOnly(first.fixture)
        assertFixtureBridgeOnly(second.fixture)
      } finally {
        await Promise.all([first.context.close(), second.context.close()])
      }
    })
    test("rebases concurrent disjoint changes and keeps overlapping versions until confirmation", async ({
      browser,
      codeServer,
    }) => {
      const { first, second, file } = await openSharedViews(browser, codeServer)
      try {
        const firstLines = await openSharedFile(first.page)
        const secondLines = await openSharedFile(second.page)

        async function compete(firstText: string, secondPosition: "start" | "end", secondText: string, winner: string) {
          holdNextEditFrom = VIEW_A
          await insert(first.page, "start", firstText)
          await expect.poll(() => !!pendingEdit).toBe(true)
          await insert(second.page, secondPosition, secondText)
          await expect.poll(() => draftText).toBe(winner)
          const commit = pendingEdit!
          pendingEdit = undefined
          commit()
        }

        await compete("A", "end", "B", "base\nlast\nB")
        await expect.poll(() => draftText).toBe("Abase\nlast\nB")
        expect(staleReplies).toBe(1)
        for (const editor of [firstLines, secondLines]) {
          await expect(editor.locator(".view-line").first()).toHaveText("Abase")
          await expect(editor.locator(".view-line").last()).toHaveText("B")
        }

        await compete("X", "start", "Y", "YAbase\nlast\nB")
        expect(staleReplies).toBe(2)
        const frame = first.page.frameLocator("iframe")
        await expect(
          frame.getByText("Shared document conflict. Use Compare Shared Document to review both versions.", {
            exact: true,
          }),
        ).toBeVisible()
        await expect(firstLines.locator(".view-line").first()).toHaveText("XAbase")
        await expect(secondLines.locator(".view-line").first()).toHaveText("YAbase")
        await first.page.keyboard.press("Control+s")
        await expect(
          frame.getByText(
            "The shared document was not saved. Review conflicts or check the connection and try again.",
            { exact: true },
          ),
        ).toBeVisible()
        expect(savedBy).toEqual([])
        expect(await fs.readFile(file, "utf8")).toBe("\uFEFFbase\nlast\n")

        await runSharedCommand(first.page, "Compare Shared Document")
        const diff = frame.locator(".editor-group-container.active .monaco-diff-editor")
        await expect(diff.locator(".editor.original .view-line").first()).toHaveText("YAbase")
        await expect(diff.locator(".editor.modified .view-line").first()).toHaveText("XAbase")
        await runSharedCommand(first.page, "Use Shared Document Version")
        const dialog = frame.getByRole("dialog").filter({ hasText: "Replace your unconfirmed edits" })
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
        await expect(dialog).toBeHidden()
        await expect(diff.locator(".editor.modified .view-line").first()).toHaveText("XAbase")
        await runSharedCommand(first.page, "Use Shared Document Version")
        await dialog.getByRole("button", { name: "Use Shared Version", exact: true }).click()
        await expect(diff.locator(".editor.modified .view-line").first()).toHaveText("YAbase")
        expect(draftText).toBe("YAbase\nlast\nB")
        expect(savedBy).toEqual([])
      } finally {
        await Promise.all([first.context.close(), second.context.close()])
      }
    })

    test("short Auto Save ignores peer edits but saves after a local edit", async ({ browser, codeServer }) => {
      const { first, second, file } = await openSharedViews(browser, codeServer, true)
      try {
        await openSharedFile(first.page)
        const secondLines = await openSharedFile(second.page)
        const frame = second.page.frameLocator("iframe")
        await insert(first.page, "start", "A")
        await expect(secondLines.locator(".view-line").first()).toHaveText("Abase")
        // Observe the bridge for multiple real delay intervals after the update renders.
        // A local change below is the positive control for the same configuration and timer.
        await observeFor(4 * autoSaveDelay)
        // Use an IPC list round trip after the receiving browser's timer had time to run.
        const picker = await runSharedCommand(second.page, "Open Unsaved Shared Document")
        await expect(picker.getByText(basename, { exact: true })).toBeVisible()
        await second.page.keyboard.press("Escape")
        await expect(frame.locator(".tab.dirty").filter({ hasText: basename })).toHaveCount(1)
        expect(savedBy).toEqual([])
        expect(await fs.readFile(file, "utf8")).toBe("\uFEFFbase\nlast\n")

        await insert(second.page, "end", "B")
        await expect.poll(() => fs.readFile(file, "utf8")).toBe("\uFEFFAbase\nlast\nB")
        expect(savedBy).toEqual([VIEW_B])
        await expect(frame.locator(".tab.dirty").filter({ hasText: basename })).toHaveCount(0)
      } finally {
        await Promise.all([first.context.close(), second.context.close()])
      }
    })
  })

  test("a background welcome editor does not steal focus from the other managed view", async ({
    codeServer,
    page,
  }, testInfo) => {
    const address = await codeServer.address()
    const root = await codeServer.workspaceDir
    const workspace = path.join(root, "focus.code-workspace")
    await fs.writeFile(
      workspace,
      JSON.stringify({ folders: [{ path: root }], settings: { "workbench.startupEditor": "welcomePage" } }),
    )
    const firstWorkspace = path.join(root, "first.code-workspace")
    await fs.writeFile(firstWorkspace, JSON.stringify({ folders: [{ path: root }] }))
    await register(address, VIEW_A, "1", firstWorkspace)
    await register(address, VIEW_B, "1", workspace)
    const fixture = new ManagedViewFixture(address)
    await page.addInitScript((peerId) => {
      if (!location.pathname.includes(peerId)) {
        return
      }
      const focus = HTMLElement.prototype.focus
      HTMLElement.prototype.focus = function (options?: FocusOptions) {
        const hadFocus = document.hasFocus()
        focus.call(this, options)
        if (!hadFocus && document.hasFocus()) {
          document.documentElement.dataset.focusSteal = new Error(`Focus transferred to ${this.className}`).stack
        }
      }
    }, VIEW_B)
    const parentOrigin = await launchFixturePage(page, fixture)
    expect(parentOrigin).not.toBe(new URL(address).origin)
    const viewUrl = (id: string, file: string) =>
      `${address}/__kk/ide/view/${id}/1/?workspace=${encodeURIComponent(file)}`
    await setViewFrame(page, viewUrl(VIEW_A, firstWorkspace))
    const first = page.frameLocator("iframe").first()
    const quickInput = first.locator(".quick-input-widget input")
    await page.locator("iframe").evaluate((frame: HTMLIFrameElement) => (frame.style.width = "48%"))
    await first.locator(".editor-group-container.active").click({ position: { x: 5, y: 5 }, timeout: 30000 })
    await page.keyboard.press("F1")
    await expect(quickInput).toBeFocused()

    const peerUrl = viewUrl(VIEW_B, workspace)
    await page.evaluate((src) => {
      const peer = document.createElement("iframe")
      peer.id = "peer"
      peer.style.cssText = "width: 48%; height: 95vh"
      peer.src = src
      document.body.append(peer)
    }, peerUrl)
    const peer = page.frameLocator("#peer")
    const welcome = peer.locator(".gettingStartedContainer")
    await expect(welcome.locator(".gettingStartedSlideCategories")).toBeVisible({ timeout: 30000 })
    const focusSteal = await peer.locator("html").getAttribute("data-focus-steal")
    if (focusSteal) {
      await testInfo.attach("background-focus-stack.txt", { body: focusSteal, contentType: "text/plain" })
    }
    expect({
      focusSteal,
      firstFrameFocused: await page.evaluate(() => document.activeElement === document.querySelector("iframe")),
      quickInputVisible: await quickInput.isVisible(),
    }).toEqual({ focusSteal: null, firstFrameFocused: true, quickInputVisible: true })
    await expect(quickInput).toBeFocused()

    await welcome.click({ position: { x: 5, y: 5 } })
    await page.keyboard.press("F1")
    await expect(peer.locator(".quick-input-widget input")).toBeFocused()
  })

  for (const rebind of [true, false]) {
    test(`iframe navigation ${rebind ? "restores the previous binding's layout" : "rejects a closed binding's layout"}`, async ({
      codeServer,
      page,
    }) => {
      const address = await codeServer.address()
      const root = await codeServer.workspaceDir
      const workspace = path.join(root, "reload.code-workspace")
      const file = "managed-reload-editor.txt"
      await fs.writeFile(workspace, JSON.stringify({ folders: [{ path: root }] }))
      await fs.writeFile(path.join(root, file), "Managed reload marker\n")
      await register(address, VIEW_A, "1", workspace)

      // Keep the document path stable across epochs. Host this parent on the
      // same origin as its iframe so the snapshot test can inspect sessionStorage.
      let epoch = "1"
      const viewPath = `/ide/environment/${VIEW_A}/`
      const checkpointKey = `code-server.editor-reload.v1:${viewPath}`
      const fixture = new ManagedViewFixture(address)
      const proxy = createProxyServer({ target: address })
      const server = http.createServer((req, res) => {
        if (req.url === "/") {
          res.writeHead(200, { "Content-Type": "text/html" })
          res.end(fixture.parentDocument())
        } else if (req.url?.startsWith(viewPath)) {
          req.url = `/__kk/ide/view/${VIEW_A}/${epoch}/${req.url.slice(viewPath.length)}`
          proxy.web(req, res)
        } else {
          res.writeHead(404).end()
        }
      })
      const sockets = new Set<Socket>()
      server.on("connection", (socket) => {
        sockets.add(socket)
        socket.once("close", () => sockets.delete(socket))
      })
      proxy.on("error", (_error, _req, res) => res.destroy())
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
      const host = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`

      try {
        // Take the real in-memory fallback for workspace IndexedDB, simulating
        // unavailable async persistence without touching the checkpoint or memento.
        await page.addInitScript((viewPath) => {
          if (location.pathname !== viewPath) {
            return
          }
          const open = IDBFactory.prototype.open
          IDBFactory.prototype.open = function (name, version) {
            if (name.startsWith("vscode-web-state-db-") && !name.startsWith("vscode-web-state-db-global")) {
              throw new DOMException("Workspace IndexedDB unavailable", "SecurityError")
            }
            return open.call(this, name, version)
          }
        }, viewPath)
        const mount = async () => {
          await setViewFrame(page, new URL(viewPath, host).href)
          const workbench = page.frameLocator("iframe")
          await expect(workbench.locator(".monaco-workbench")).toBeVisible({ timeout: 120000 })
          await expect(workbench.locator(".explorer-folders-view").getByText(file, { exact: true })).toBeVisible({
            timeout: 120000,
          })
          await expect.poll(() => fixture.browserWebSocketUrls.length).toBeGreaterThan(0)
          await assertManagedViewAssets(page, fixture)
          assertFixtureBridgeOnly(fixture)
          return workbench
        }

        await launchFixturePage(page, fixture, host)
        const initial = await mount()
        await initial.locator(".explorer-folders-view").getByText(file, { exact: true }).dblclick()
        const activeTab = initial.locator('.tab[aria-selected="true"]').filter({ hasText: file })
        await expect(activeTab).toBeVisible()
        // Remove the old document before closing its transport; pagehide writes
        // the checkpoint to the session storage shared with the parent.
        await page.locator("iframe").evaluate((iframe) => iframe.remove())
        const readCheckpoint = () => page.evaluate((key) => sessionStorage.getItem(key), checkpointKey)
        await expect.poll(readCheckpoint).not.toBeNull()

        if (!rebind) {
          expect((await close(address, VIEW_A, "1")).body.state).toBe("CLOSED")
          // A client must not be able to supply the missing predecessor on a fresh registration.
          await page.setExtraHTTPHeaders({ "x-kk-previous-binding-epoch": "1" })
        }
        await register(address, VIEW_A, "2", workspace)
        epoch = "2"
        await page.reload()
        const replacement = await mount()
        expect(
          await replacement.locator("body").evaluate(() => {
            return (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming).type
          }),
        ).toBe("navigate")
        await expect.poll(readCheckpoint).toBeNull()
        const restored = replacement.locator('.tab[aria-selected="true"]').filter({ hasText: file })
        if (rebind) {
          await expect(restored).toBeVisible()
        } else {
          await expect(restored).toHaveCount(0)
        }
        // Let the runtime reap the replacement's extension host before the fixture stops code-server.
        expect((await close(address, VIEW_A, epoch)).body.state).toBe("CLOSED")
      } finally {
        await page.close()
        // Node's HTTP server does not close upgraded connections on shutdown.
        for (const socket of sockets) {
          socket.destroy()
        }
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
      }
    })
  }

  // Exercise the candidate Workbench in an iframe; Studio owns the effects of these messages.
  for (const rebind of [false, true]) {
    const title = rebind
      ? "native actions expose only public fields after a rebind"
      : "native actions use the registered workspace and message the embedding tab"
    test(title, async ({ codeServer, page }) => {
      const address = await codeServer.address()
      const root = await codeServer.workspaceDir
      const directory = path.join(root, "selected%2F目录")
      await fs.mkdir(directory)
      const workspace = path.join(root, "registered%2F空.code-workspace")
      const otherWorkspace = path.join(root, "other.code-workspace")
      const emptyWorkspace = JSON.stringify({ folders: [] })
      await fs.writeFile(workspace, emptyWorkspace)
      await fs.writeFile(otherWorkspace, JSON.stringify({ folders: [{ path: directory }] }))
      await register(address, VIEW_A, "1", workspace)

      const query = new URLSearchParams({
        folder: directory,
        workspace: otherWorkspace,
        ew: "true",
        payload: JSON.stringify([["openFile", otherWorkspace]]),
      })
      const urlForEpoch = (epoch: string) => `${address}/__kk/ide/view/${VIEW_A}/${epoch}/?${query}`
      const initialUrl = urlForEpoch("1")
      const epoch = rebind ? "2" : "1"
      const viewUrl = urlForEpoch(epoch)
      const fixture = new ManagedViewFixture(address)
      await launchFixturePage(page, fixture)
      const messages: Record<string, string>[] = []
      await page.exposeFunction("recordStudioAction", (message: Record<string, string>) => messages.push(message))
      await page.evaluate((url) => {
        const frame = document.querySelector("iframe")!
        window.addEventListener("message", (event) => {
          if (
            event.origin === new URL(frame.src).origin &&
            event.source === frame.contentWindow &&
            event.data?.type === "kk-studio.ide.native-action"
          ) {
            void (window as unknown as { recordStudioAction(message: unknown): Promise<void> }).recordStudioAction(
              event.data,
            )
          }
        })
        frame.src = url
      }, initialUrl)
      const workbench = page.frameLocator("iframe")
      const openFolder = workbench.getByRole("button", { name: "Open Folder", exact: true })
      const readyMessage = (bindingEpoch: string, documentUrl: string) => ({
        message: { type: "kk-studio.ide.workbench-ready", viewId: VIEW_A, bindingEpoch },
        sourceMatches: true,
        eventOrigin: new URL(documentUrl).origin,
        parentOrigin: fixture.originUrl(),
      })
      const expectReady = async (expected: ReturnType<typeof readyMessage>[]) => {
        // The iframe starts navigating before the workbench bundle loads. Wait for the
        // parent's next ready event, not a button that may still belong to the old epoch.
        await page.waitForFunction((count) => {
          const parent = window as unknown as { __managedViewReadyMessages: unknown[] }
          return parent.__managedViewReadyMessages.length >= count
        }, expected.length)
        await expect(openFolder).toBeVisible()
        const messages = await page.evaluate(
          () => (window as unknown as { __managedViewReadyMessages: unknown[] }).__managedViewReadyMessages,
        )
        expect(messages).toEqual(expected)
      }
      const initialReady = readyMessage("1", initialUrl)
      await expectReady([initialReady])
      await expect.poll(() => fixture.browserWebSocketUrls.length).toBeGreaterThan(0)
      await assertManagedViewAssets(page, fixture)
      assertFixtureBridgeOnly(fixture)
      if (rebind) {
        await register(address, VIEW_A, epoch, workspace)
        await setViewFrame(page, viewUrl)
        await expectReady([initialReady, readyMessage(epoch, viewUrl)])
      }
      const startupStyle = workbench.locator("#kk-studio-managed-startup")
      await expect(startupStyle).toHaveCount(1)
      expect(await startupStyle.textContent()).toContain("html:not(:has(.monaco-workbench))")
      const editorGroup = workbench.locator(".editor-group-container").first()
      const editorBounds = await editorGroup.boundingBox()
      expect(editorBounds).not.toBeNull()
      expect(editorBounds!.width).toBeGreaterThan(0)
      expect(editorBounds!.height).toBeGreaterThan(0)
      const settings = await workbench.locator("#vscode-workbench-web-configuration").getAttribute("data-settings")
      const config = JSON.parse(settings!)
      expect(config.configurationDefaults["workbench.colorTheme"]).toBe("Dark Modern")
      expect(config.workspaceUri.path).toBe(workspace)
      expect(config.productConfiguration.studioManagedView.studioOrigin).toBe(fixture.originUrl())
      if (rebind) {
        // Exercise the config that actually carries the internal restore field.
        expect(config.productConfiguration.studioManagedView.previousBindingEpoch).toBe("1")
      }

      const quickInput = workbench.locator(".quick-input-widget")
      const input = quickInput.locator("input")
      const runCommand = async (title: string) => {
        await openCommandPalette(page)
        await expect(input).toBeFocused()
        await input.fill(`>${title}`)
        const label = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        await quickInput
          .locator("a")
          .filter({ hasText: new RegExp(`^${label}$`) })
          .click()
      }
      // Verify the effective client workspace, not only the injected server config.
      await runCommand("Workspaces: Open Workspace Configuration File")
      await expect(workbench.getByRole("tab", { name: /registered%2F空\.code-workspace/ })).toBeVisible()

      const popupUrls: string[] = []
      page.on("popup", (popup) => popupUrls.push(popup.url()))
      await openFolder.click()
      await expect(quickInput.locator(".quick-input-title")).toHaveText("Open Folder")
      await expect(quickInput.getByText("..", { exact: true })).toBeVisible()
      await input.fill(`${root}${path.sep}`)
      const targetFolder = quickInput.getByText(path.basename(directory), { exact: true })
      await targetFolder.click()
      await expect(input).toHaveValue(`${directory}${path.sep}`)
      await expect(targetFolder).toBeHidden()
      await quickInput.getByRole("button", { name: "OK", exact: true }).click()
      await expect.poll(() => messages.length).toBe(1)
      await expect(quickInput).toBeHidden()
      await runCommand("New Window")
      await runCommand("Close This Workspace")
      await expect.poll(() => messages.length).toBe(3)
      const actionBase = { type: "kk-studio.ide.native-action", viewId: VIEW_A, bindingEpoch: epoch }
      // Studio rejects any extra key, so compare the entire payload of each message.
      expect(messages).toStrictEqual([
        { ...actionBase, action: "open-folder", directory },
        { ...actionBase, action: "new-window" },
        { ...actionBase, action: "close-workspace" },
      ])
      expect(popupUrls).toEqual([])
      expect(page.frames().map((frame) => frame.url())).toContain(viewUrl)
      expect(await fs.readFile(workspace, "utf8")).toBe(emptyWorkspace)

      // Public requests cannot opt into managed mode with client-supplied headers.
      const standalone = await page.request.get(`${address}/`, {
        headers: {
          "x-kk-managed-view": "1",
          "x-kk-view-id": VIEW_A,
          "x-kk-binding-epoch": "1",
          "x-kk-workspace-path": Buffer.from(workspace).toString("base64url"),
        },
      })
      expect(standalone.ok()).toBe(true)
      expect(await standalone.text()).not.toContain("studioManagedView")

      await page.goto(viewUrl)
      await expect(page.getByText("Open this IDE in Studio", { exact: true })).toBeVisible()
      expect(fixture.manifestRequests).toEqual([])
      expect(fixture.pwaServiceWorkerRequests).toEqual([])
      expect(fixture.pwaServiceWorkers).toEqual([])
      assertFixtureBridgeOnly(fixture)
    })
  }

  async function verifyManagedDirectoryChange(
    codeServer: CodeServer,
    browser: Browser,
    workspaceFile: string,
    empty: boolean,
  ) {
    const root = await codeServer.workspaceDir
    const initial = path.join(root, "initial")
    const next = path.join(root, "next")
    const workspace = path.join(root, workspaceFile)
    const otherWorkspace = path.join(root, "directory-other.code-workspace")
    await fs.mkdir(initial, { recursive: true })
    await fs.mkdir(next, { recursive: true })
    const otherConfig = JSON.stringify({ folders: [{ path: initial }] })
    await fs.writeFile(workspace, empty ? JSON.stringify({ folders: [] }) : otherConfig)
    await fs.writeFile(otherWorkspace, otherConfig)
    await fs.cp(
      path.join(__dirname, "extensions/managed-directory-extension"),
      path.join(root, "extensions/coder.managed-directory-extension-0.0.1"),
      { recursive: true },
    )
    const address = await codeServer.address()
    await register(address, VIEW_A, "1", workspace)
    await register(address, VIEW_B, "1", otherWorkspace)
    const { context, page } = await openView(browser, address, VIEW_A, "1", workspace)
    const readReports = async (file: string) => {
      const contents = await fs.readFile(path.join(root, file), "utf8").catch((error) => {
        if (error.code !== "ENOENT") {
          throw error
        }
        return ""
      })
      return contents
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    }
    try {
      await expect
        .poll(() => readReports("activations.jsonl"), { timeout: 15000 })
        .toEqual([
          {
            pid: expect.any(Number),
            folders: empty ? [] : [initial],
            storage: expect.any(String),
            viewId: VIEW_A,
            epoch: "1",
          },
        ])
      const [original] = await readReports("activations.jsonl")
      await openCommandPalette(page)
      const quickInput = page.frameLocator("iframe").locator(".quick-input-widget")
      await quickInput.locator("input").fill(">Test: Replace Managed Directory")
      await quickInput.getByText("Test: Replace Managed Directory", { exact: true }).click()
      await expect
        .poll(() => readReports("directory-change.jsonl"))
        .toEqual([{ accepted: true }, { observed: next, persisted: true }])
      await Promise.all([
        expect.poll(() => pidAlive(original.pid), { timeout: 5000 }).toBe(false),
        expect
          .poll(() => readReports("activations.jsonl"), { timeout: 10000 })
          .toEqual([original, { ...original, pid: expect.any(Number), folders: [next] }]),
      ])
      const [, successor] = await readReports("activations.jsonl")
      expect(successor.pid).not.toBe(original.pid)
      expect(await fs.readFile(otherWorkspace, "utf8")).toBe(otherConfig)
    } finally {
      await context.close()
      expect((await close(address, VIEW_A, "1")).body.state).toBe("CLOSED")
      expect((await close(address, VIEW_B, "1")).body.state).toBe("CLOSED")
    }
  }

  test("replacing the managed directory starts a new extension host with the new root", async ({
    codeServer,
    browser,
  }) => {
    await verifyManagedDirectoryChange(codeServer, browser, "directory.code-workspace", false)
  })

  test("route switch during the initial extension host handshake recovers activation and terminal", async ({
    codeServer,
    page,
  }) => {
    const root = await codeServer.workspaceDir
    const workspace = path.join(root, "switch.code-workspace")
    await fs.writeFile(workspace, JSON.stringify({ folders: [{ path: root }] }))
    await fs.cp(
      path.join(__dirname, "extensions/managed-directory-extension"),
      path.join(root, "extensions/coder.managed-directory-extension-0.0.1"),
      { recursive: true },
    )
    const address = await codeServer.address()
    await register(address, VIEW_A, "1", workspace)
    const fixture = new ManagedViewFixture(address)
    fixture.interruptExtensionHost = true
    await launchFixturePage(page, fixture)
    await setViewFrame(page, `${address}/__kk/ide/view/${VIEW_A}/1/?workspace=${encodeURIComponent(workspace)}`)
    try {
      await expect.poll(() => fixture.interrupted, { timeout: 30000 }).toBe(true)
      await expect.poll(() => fs.readdir(root), { timeout: 15000 }).toContain("activations.jsonl")
      const activation = JSON.parse(await fs.readFile(path.join(root, "activations.jsonl"), "utf8"))
      expect(activation).toMatchObject({ viewId: VIEW_A, epoch: "1", folders: [root] })
      expect(pidAlive(activation.pid)).toBe(true)
      await createTerminal(page)
      await page.frameLocator("iframe").locator("textarea.xterm-helper-textarea").focus()
      await page.keyboard.insertText(`printf recovered > ${JSON.stringify(path.join(root, "switch.marker"))}`)
      await page.keyboard.press("Enter")
      await expect.poll(() => fs.readdir(root)).toContain("switch.marker")
      expect(await fs.readFile(path.join(root, "switch.marker"), "utf8")).toBe("recovered")
      assertFixtureBridgeOnly(fixture)
    } finally {
      expect((await close(address, VIEW_A, "1")).body.state).toBe("CLOSED")
    }
  })

  test("parent reload reattaches the same running terminal", async ({ codeServer, browser }) => {
    const address = await codeServer.address()
    const root = await codeServer.workspaceDir
    const workspace = path.join(root, "terminal-reload.code-workspace")
    await fs.writeFile(workspace, JSON.stringify({ folders: [{ path: root }] }))
    await register(address, VIEW_A, "1", workspace)
    const { context, page } = await openView(browser, address, VIEW_A, "1", workspace)
    let epoch = "1"
    const runInTerminal = async (command: string) => {
      const input = page.frameLocator("iframe").locator("textarea.xterm-helper-textarea")
      await input.focus()
      await expect(input).toBeFocused()
      await page.keyboard.insertText(command)
      await page.keyboard.press("Enter")
    }
    const readMarker = (name: string) => fs.readFile(path.join(root, name), "utf8").catch(() => "")
    try {
      await createTerminal(page)
      await runInTerminal(
        `cd ${JSON.stringify(root)}; export KK_TERMINAL_MARKER=retained; printf '%s' "$$" > before.pid`,
      )
      await expect.poll(() => readMarker("before.pid")).toMatch(/^\d+$/)
      const pid = Number(await readMarker("before.pid"))
      // Studio fences the old binding before navigating the parent to the replacement.
      await register(address, VIEW_A, "2", workspace)
      epoch = "2"
      await page.reload()
      await setViewFrame(page, `${address}/__kk/ide/view/${VIEW_A}/${epoch}/`)
      await workbench(page).waitFor({ state: "visible", timeout: 120000 })
      expect(pidAlive(pid)).toBe(true)
      const { terminals } = (await inspect(address, VIEW_A, epoch)).resources
      expect(terminals).toEqual([expect.objectContaining({ id: expect.any(Number), pid })])
      await focusRestoredTerminal(page, { id: terminals[0].id, pid })
      await runInTerminal(`cd ${JSON.stringify(root)}; printf '%s:%s' "$$" "$KK_TERMINAL_MARKER" > after.pid`)
      await expect.poll(() => readMarker("after.pid")).toMatch(/^\d+:/)
      expect(await readMarker("after.pid")).toBe(`${pid}:retained`)
      expect((await inspect(address, VIEW_A, epoch)).resources.terminals).toEqual([expect.objectContaining({ pid })])
    } finally {
      await context.close()
      expect((await close(address, VIEW_A, epoch)).body.state).toBe("CLOSED")
    }
  })

  test("real extension hosts and terminals are isolated per view and close with exit evidence", async ({
    codeServer,
    browser,
  }) => {
    const address = await codeServer.address()
    const serverPid = await codeServer.pid()
    const root = await codeServer.workspaceDir
    const dirA = path.join(root, "view-a")
    const dirB = path.join(root, "view-b")
    await fs.mkdir(dirA, { recursive: true })
    await fs.mkdir(dirB, { recursive: true })
    const workspaceA = path.join(root, "view-a.code-workspace")
    const workspaceB = path.join(root, "view-b.code-workspace")
    await fs.writeFile(workspaceA, JSON.stringify({ folders: [{ path: "view-a" }] }))
    await fs.writeFile(workspaceB, JSON.stringify({ folders: [{ path: "view-b" }] }))
    const draft = path.join(dirA, "draft.txt")
    const previewHeading = "Managed bridge Markdown preview"
    const previewFile = path.join(dirA, "bridge-preview.md")
    await fs.writeFile(draft, "original")
    await fs.writeFile(previewFile, `# ${previewHeading}`)

    // Missing and wrong tokens must not reach any management operation.
    const missing = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        `${address.replace("localhost", "127.0.0.1")}/__kk/ide/views`,
        { method: "GET" },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on("error", reject)
      req.end()
    })
    expect(missing).toBe(401)
    const wrong = await requestWithToken(address, "GET", "/__kk/ide/views", "wrong-token")
    expect(wrong).toBe(401)

    const empty = await request(address, "GET", "/__kk/ide/views")
    expect(empty.status).toBe(200)
    expect(empty.body.views).toEqual([])

    await register(address, VIEW_A, "1", workspaceA)
    await register(address, VIEW_B, "2", workspaceB)

    const viewA = await openView(browser, address, VIEW_A, "1", workspaceA)
    const viewB = await openView(browser, address, VIEW_B, "2", workspaceB)
    const documentPath = `/__kk/ide/view/${VIEW_A}/1/?workspace=${encodeURIComponent(workspaceA)}`
    const studioHeaders = viewA.fixture.headers()
    const managementHeader = { "x-kk-studio-management-token": TOKEN }
    expect(await requestDocumentStatus(address, documentPath, studioHeaders)).toBe(401)
    expect(
      await requestDocumentStatus(address, documentPath, {
        ...managementHeader,
        "x-kk-studio-static-base": "/ide-static/test",
      }),
    ).toBe(400)
    expect(
      await requestDocumentStatus(address, documentPath, {
        ...managementHeader,
        "x-kk-studio-origin": studioHeaders["x-kk-studio-origin"],
      }),
    ).toBe(400)
    expect(
      await requestDocumentStatus(address, documentPath, {
        ...managementHeader,
        "x-kk-studio-origin": "not-an-origin",
        "x-kk-studio-static-base": "/ide-static/test",
      }),
    ).toBe(400)
    expect(
      await requestDocumentStatus(address, documentPath, {
        ...managementHeader,
        "x-kk-studio-origin": studioHeaders["x-kk-studio-origin"],
        "x-kk-studio-static-base": "/invalid-static-root",
      }),
    ).toBe(400)

    await expect
      .poll(async () => (await inspect(address, VIEW_A, "1")).resources.extensionHosts.length, { timeout: 120000 })
      .toBeGreaterThanOrEqual(1)
    await expect
      .poll(async () => (await inspect(address, VIEW_B, "2")).resources.extensionHosts.length, { timeout: 120000 })
      .toBeGreaterThanOrEqual(1)

    await createTerminal(viewA.page)
    await createTerminal(viewB.page)

    const editorFrame = viewA.page.frameLocator("iframe")
    await editorFrame.locator(".explorer-folders-view").getByText("draft.txt", { exact: true }).dblclick()
    const draftLines = editorFrame.locator(".editor-group-container.active .editor-instance .view-lines:visible")
    await draftLines.click()
    await viewA.page.keyboard.press("Control+A")
    await viewA.page.keyboard.type("bridge file traffic")
    await viewA.page.keyboard.press("Control+S")
    await expect(draftLines).toContainText("bridge file traffic")
    await expect.poll(() => fs.readFile(draft, "utf8")).toBe("bridge file traffic")

    await editorFrame.locator(".explorer-folders-view").getByText("bridge-preview.md", { exact: true }).dblclick()
    const quickInput = editorFrame.locator(".quick-input-widget")
    await openCommandPalette(viewA.page)
    await quickInput.locator("input").fill(">Markdown: Open Preview to the Side")
    await quickInput
      .locator("a")
      .filter({ hasText: /^Markdown: Open Preview to the Side$/ })
      .click()
    const previewContent = editorFrame
      .frameLocator("iframe.webview.ready")
      .frameLocator("#active-frame")
      .getByText(previewHeading, { exact: true })
    await expect(previewContent).toBeVisible({ timeout: 60000 })

    const ideFrame = viewA.page.frames().find((frame) => frame.parentFrame() === viewA.page.mainFrame())
    expect(ideFrame).toBeDefined()
    const workbenchSettings = JSON.parse(
      (await ideFrame!.locator("#vscode-workbench-web-configuration").getAttribute("data-settings"))!,
    )
    const ideUrl = new URL(ideFrame!.url())
    const webviewEndpoint = new URL(workbenchSettings.webviewEndpoint, ideUrl)
    const managedViewRoot = `/__kk/ide/view/${VIEW_A}/1/`
    expect(["localhost", "127.0.0.1", "[::1]"].includes(webviewEndpoint.hostname)).toBe(true)
    expect(webviewEndpoint.origin).toBe(ideUrl.origin)
    expect(webviewEndpoint.pathname.startsWith(managedViewRoot)).toBe(true)
    expect(webviewEndpoint.pathname).toContain("/static/out/vs/workbench/contrib/webview/browser/pre")
    const viewStaticBase = workbenchSettings.productConfiguration.studioManagedView.viewStaticBase
    const extensionsEndpoint = new URL(`${viewStaticBase}/extensions/`, ideUrl)
    expect(extensionsEndpoint.href).toBe(
      webviewEndpoint.href.replace(/out\/vs\/workbench\/contrib\/webview\/browser\/pre$/, "extensions/"),
    )

    const webviewFrame = viewA.page.frames().find((frame) => {
      if (frame.parentFrame() !== ideFrame) {
        return false
      }
      const frameUrl = new URL(frame.url())
      return frameUrl.origin === webviewEndpoint.origin && frameUrl.pathname.startsWith(webviewEndpoint.pathname)
    })
    expect(webviewFrame).toBeDefined()
    const webviewUrl = new URL(webviewFrame!.url())
    expect(webviewUrl.hostname).toBe(webviewEndpoint.hostname)
    expect(webviewUrl.pathname.startsWith(managedViewRoot)).toBe(true)

    const readWebviewServiceWorker = () =>
      webviewFrame!.evaluate(async () => {
        const registrations = await navigator.serviceWorker.getRegistrations()
        const registration = registrations.find(
          (candidate) =>
            candidate.active !== null && new URL(candidate.active.scriptURL).pathname.endsWith("/service-worker.js"),
        )
        return registration?.active
          ? { scriptURL: registration.active.scriptURL, scope: registration.scope }
          : undefined
      })
    await expect.poll(readWebviewServiceWorker, { timeout: 60000 }).toBeDefined()
    const webviewServiceWorker = await readWebviewServiceWorker()
    expect(webviewServiceWorker).toBeDefined()
    const webviewWorkerUrl = new URL(webviewServiceWorker!.scriptURL)
    const webviewWorkerScope = new URL(webviewServiceWorker!.scope)
    expect(webviewWorkerUrl.origin).toBe(ideUrl.origin)
    expect(webviewWorkerUrl.pathname.startsWith(`${webviewEndpoint.pathname}/`)).toBe(true)
    expect(webviewWorkerScope.origin).toBe(ideUrl.origin)
    expect(webviewWorkerScope.pathname.startsWith(`${webviewEndpoint.pathname}/`)).toBe(true)
    assertFixtureBridgeOnly(viewA.fixture)

    await expect
      .poll(
        async () =>
          (await inspect(address, VIEW_A, "1")).resources.terminals.filter((terminal: any) => terminal.pid).length,
        { timeout: 60000 },
      )
      .toBeGreaterThanOrEqual(1)
    await expect
      .poll(
        async () =>
          (await inspect(address, VIEW_B, "2")).resources.terminals.filter((terminal: any) => terminal.pid).length,
        { timeout: 60000 },
      )
      .toBeGreaterThanOrEqual(1)

    const beforeA = await inspect(address, VIEW_A, "1")
    const beforeB = await inspect(address, VIEW_B, "2")
    expect(beforeA.dirty).toBe("unknown")
    expect(beforeA.draftBackup.supported).toBe(false)
    const aExtensionHostPids = beforeA.resources.extensionHosts.map((resource: any) => resource.pid)
    const aTerminalPids = beforeA.resources.terminals.map((resource: any) => resource.pid)
    const bPids = [...beforeB.resources.extensionHosts, ...beforeB.resources.terminals].map(
      (resource: any) => resource.pid,
    )
    expect(aExtensionHostPids.every((pid: number) => pidAlive(pid))).toBe(true)
    expect(aTerminalPids.every((pid: number) => pidAlive(pid))).toBe(true)
    expect(bPids.every((pid: number) => pidAlive(pid))).toBe(true)

    // A refresh/resume is a rebind of the same view, not close+create. The old
    // extension host and browser scope must exit, while the terminal process
    // and its PTY-host state remain available to the new epoch.
    const rebound = await register(address, VIEW_A, "2", workspaceA)
    expect(rebound.state).toBe("OPEN")
    expect(rebound.bindingEpoch).toBe("2")
    for (const pid of aExtensionHostPids) {
      await waitForPidExit(pid)
    }
    expect(aTerminalPids.every((pid: number) => pidAlive(pid))).toBe(true)

    const reboundFacts = await inspect(address, VIEW_A, "2")
    expect(reboundFacts.resources.extensionHosts).toEqual([])
    expect(reboundFacts.resources.terminals).toEqual(beforeA.resources.terminals)

    const oldScope = await viewA.page.goto(`${address}/__kk/ide/view/${VIEW_A}/1/`, { waitUntil: "domcontentloaded" })
    expect(oldScope?.status()).toBe(410)
    await viewA.context.close()

    const viewA2 = await openView(browser, address, VIEW_A, "2", workspaceA)
    await expect
      .poll(async () => (await inspect(address, VIEW_A, "2")).resources.extensionHosts.length, { timeout: 120000 })
      .toBeGreaterThanOrEqual(1)
    await focusRestoredTerminal(viewA2.page)
    const reboundLiveA = await inspect(address, VIEW_A, "2")
    expect(reboundLiveA.resources.terminals).toEqual(beforeA.resources.terminals)
    expect(reboundLiveA.resources.extensionHosts.every((host: any) => !aExtensionHostPids.includes(host.pid))).toBe(
      true,
    )

    // B is unaffected by A's rebind and keeps its own extension host/terminal.
    const reboundB = await inspect(address, VIEW_B, "2")
    expect(reboundB.state).toBe("OPEN")
    expect(reboundB.resources.extensionHosts.map((resource: any) => resource.pid)).toEqual(
      beforeB.resources.extensionHosts.map((resource: any) => resource.pid),
    )
    expect(reboundB.resources.terminals).toEqual(beforeB.resources.terminals)
    expect(bPids.every((pid: number) => pidAlive(pid))).toBe(true)
    expect(await workbench(viewB.page).isVisible()).toBe(true)

    const aPids = [...reboundLiveA.resources.extensionHosts, ...reboundLiveA.resources.terminals].map(
      (resource: any) => resource.pid,
    )
    const closeA = await close(address, VIEW_A, "2")
    expect(closeA.status).toBe(200)
    expect(closeA.body.state).toBe("CLOSED")
    expect(closeA.body.cleanup.complete).toBe(true)
    expect(closeA.body.resources.extensionHosts).toEqual([])
    for (const pid of aPids) {
      await waitForPidExit(pid)
    }

    // B and the shared PTY host survive A's close. The page remains live.
    expect((await inspect(address, VIEW_B, "2")).state).toBe("OPEN")
    expect(bPids.every((pid: number) => pidAlive(pid))).toBe(true)
    expect(await workbench(viewB.page).isVisible()).toBe(true)
    expect(await fs.readFile(draft, "utf8")).toBe("bridge file traffic")

    await viewA2.context.close()
    await viewB.context.close()

    const normalB = await close(address, VIEW_B, "2", "normal")
    expect(normalB.status).toBe(409)
    expect(normalB.body.error).toBe("DRAFT_STATE_UNKNOWN")
    expect((await inspect(address, VIEW_B, "2")).state).toBe("OPEN")

    const closeB = await close(address, VIEW_B, "2")
    expect(closeB.status).toBe(200)
    for (const pid of bPids) {
      await waitForPidExit(pid)
    }
    expect((await request(address, "GET", "/__kk/ide/views")).body.views).toEqual([])
    expect(viewA2.fixture.stats.upgrades).toBeGreaterThanOrEqual(1)
    expect(viewB.fixture.stats.upgrades).toBeGreaterThanOrEqual(1)
    expect(viewA2.fixture.stats.bytesToUpstream).toBeGreaterThan(0)
    expect(viewA2.fixture.stats.bytesFromUpstream).toBeGreaterThan(0)
    expect(viewB.fixture.stats.bytesToUpstream).toBeGreaterThan(0)
    expect(viewB.fixture.stats.bytesFromUpstream).toBeGreaterThan(0)

    // The code-server process tree returns to a stable shared baseline. Cycles
    // must not accumulate extension hosts or shells beyond the shared pty host.
    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(pidAlive(serverPid)).toBe(true)
    const baseline = await descendantPids(serverPid)
    for (let cycle = 0; cycle < 3; cycle++) {
      const epoch = String(10 + cycle)
      await register(address, VIEW_A, epoch, workspaceA)
      const page = await openView(browser, address, VIEW_A, epoch, workspaceA)
      await expect
        .poll(async () => (await inspect(address, VIEW_A, epoch)).resources.extensionHosts.length, {
          timeout: 120000,
        })
        .toBeGreaterThanOrEqual(1)
      await createTerminal(page.page)
      await expect
        .poll(
          async () =>
            (await inspect(address, VIEW_A, epoch)).resources.terminals.filter((terminal: any) => terminal.pid).length,
          { timeout: 60000 },
        )
        .toBeGreaterThanOrEqual(1)
      const cycleFacts = await inspect(address, VIEW_A, epoch)
      const pids = [...cycleFacts.resources.extensionHosts, ...cycleFacts.resources.terminals].map(
        (resource: any) => resource.pid,
      )
      expect(pids.every((pid: number) => pidAlive(pid))).toBe(true)
      const closed = await close(address, VIEW_A, epoch, "expired")
      expect(closed.status).toBe(200)
      expect(closed.body.cleanup.complete).toBe(true)
      for (const pid of pids) {
        await waitForPidExit(pid)
      }
      await page.context.close()
      expect((await request(address, "GET", "/__kk/ide/views")).body.views).toEqual([])
    }

    // Closing while a shell is still starting must wait for that launch and
    // leave no untracked process behind.
    const raceEpoch = "20"
    await register(address, VIEW_A, raceEpoch, workspaceA)
    const racePage = await openView(browser, address, VIEW_A, raceEpoch, workspaceA)
    const terminalAttempt = createTerminal(racePage.page).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const raced = await close(address, VIEW_A, raceEpoch, "expired")
    expect(raced.status).toBe(200)
    expect(raced.body.state).toBe("CLOSED")
    expect(raced.body.cleanup.complete).toBe(true)
    await Promise.race([terminalAttempt, new Promise((resolve) => setTimeout(resolve, 5000))])
    await racePage.context.close()
    expect((await request(address, "GET", "/__kk/ide/views")).body.views).toEqual([])

    await new Promise((resolve) => setTimeout(resolve, 1000))
    expect(pidAlive(serverPid)).toBe(true)
    const final = await descendantPids(serverPid)
    expect(final.length).toBeLessThanOrEqual(baseline.length + 1)
  })
})

function requestWithToken(address: string, method: string, pathname: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      `${address.replace("localhost", "127.0.0.1")}${pathname}`,
      { method, headers: { "x-kk-studio-management-token": token } },
      (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      },
    )
    req.on("error", reject)
    req.end()
  })
}
