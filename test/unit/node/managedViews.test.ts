import { EventEmitter } from "events"
import { promises as fs } from "fs"
import * as os from "os"
import * as path from "path"
import {
  canonicalWorkspacePath,
  isLoopbackAddress,
  ManagedViewError,
  ManagedViewManager,
  ManagedViewRuntime,
  ManagedViewRuntimeClose,
  ManagedViewRuntimeInspection,
  ManagedViewRuntimeRebind,
  ManagedViewRuntimeRegistration,
  managementTokenMatches,
  normalizeBindingEpoch,
  normalizeViewId,
  parseCloseBody,
  parseRegisterBody,
} from "../../../src/node/managedViews"
import { validStudioDocumentHeaders } from "../../../src/node/routes/managedViews"

it("accepts only an exact web origin and a versioned same-origin core path", () => {
  expect(validStudioDocumentHeaders("http://192.168.1.25:6123", "/ide-static/4.149.0-kk.2")).toBe(true)
  expect(validStudioDocumentHeaders("https://studio.example.test", "/ide-static/4.149.0-kk.2")).toBe(true)
  for (const origin of [undefined, "null", "ftp://host", "https://host/", "https://host/path", "https://user@host"]) {
    expect(validStudioDocumentHeaders(origin, "/ide-static/v1")).toBe(false)
  }
  for (const path of [
    undefined,
    "//host/ide-static/v1",
    "/ide-static/v1/",
    "/ide-static/..",
    "/ide-static/v%2f1",
    "/ide-static/v1?x",
  ]) {
    expect(validStudioDocumentHeaders("https://host", path)).toBe(false)
  }
})

const VIEW_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const VIEW_B = "22222222-2222-4222-8222-222222222222"
const VIEW_C = "33333333-3333-4333-8333-333333333333"

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("condition was not met before the test deadline")
    }
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

function lockCount(manager: ManagedViewManager): number {
  return (manager as unknown as { locks: Map<string, Promise<unknown>> }).locks.size
}

class FakeResource extends EventEmitter {
  destroyed = false
  constructor(private readonly closeOnDestroy = true) {
    super()
  }
  destroy(): void {
    this.destroyed = true
    if (this.closeOnDestroy) {
      this.emit("close")
    }
  }
}

class FakeRuntime implements ManagedViewRuntime {
  readonly registrations: string[] = []
  readonly rebinds: string[] = []
  readonly closes: string[] = []
  readonly records = new Map<string, ManagedViewRuntimeInspection>()
  failClose = false
  failRebind = false
  failRegister = false
  registerGate: Promise<void> | undefined
  rebindGate: Promise<void> | undefined
  async registerView(
    viewId: string,
    bindingEpoch: string,
    workspacePath: string,
  ): Promise<ManagedViewRuntimeRegistration> {
    if (this.failRegister) {
      throw new Error("register failed")
    }
    if (this.registerGate) {
      await this.registerGate
    }
    this.registrations.push(`${viewId}:${bindingEpoch}`)
    if (!this.records.has(viewId)) {
      this.records.set(viewId, {
        viewId,
        bindingEpoch,
        workspacePath,
        state: "OPEN",
        dirty: "unknown",
        draftBackup: { supported: false, reason: "test" },
        managementConnections: [{ id: "management-1" }],
        extensionHosts: [{ id: "extension-1", pid: 1234 }],
        terminals: [{ id: 7, pid: 1235 }],
        failures: [],
      })
    }
    return { viewId, bindingEpoch, workspacePath, state: "OPEN", created: true }
  }
  async rebindView(
    viewId: string,
    fromBindingEpoch: string,
    bindingEpoch: string,
    workspacePath: string,
  ): Promise<ManagedViewRuntimeRebind> {
    this.rebinds.push(`${viewId}:${fromBindingEpoch}->${bindingEpoch}`)
    if (this.rebindGate) {
      await this.rebindGate
    }
    const record = this.records.get(viewId)
    if (!record || record.bindingEpoch !== fromBindingEpoch || record.workspacePath !== workspacePath) {
      throw new Error("missing")
    }
    if (this.failRebind) {
      record.state = "CLEANUP_FAILED"
      record.failures = ["extension host did not exit"]
      return {
        state: "CLEANUP_FAILED",
        failures: ["extension host did not exit"],
        releasedManagementConnections: 0,
        releasedExtensionHosts: 0,
        preservedTerminals: record.terminals.length,
      }
    }
    const preservedTerminals = record.terminals.length
    record.bindingEpoch = bindingEpoch
    record.state = "OPEN"
    record.managementConnections = []
    record.extensionHosts = []
    record.failures = []
    return {
      state: "OPEN",
      failures: [],
      releasedManagementConnections: 1,
      releasedExtensionHosts: 1,
      preservedTerminals,
    }
  }
  async inspectView(viewId: string, bindingEpoch: string): Promise<ManagedViewRuntimeInspection> {
    const record = this.records.get(viewId)
    if (!record || record.bindingEpoch !== bindingEpoch) {
      throw new Error("missing")
    }
    return { ...record }
  }
  async closeView(viewId: string): Promise<ManagedViewRuntimeClose> {
    this.closes.push(viewId)
    if (this.failClose) {
      return {
        state: "CLEANUP_FAILED",
        failures: ["extension host did not exit"],
        releasedManagementConnections: 0,
        releasedExtensionHosts: 0,
        releasedTerminals: 0,
      }
    }
    this.records.delete(viewId)
    return {
      state: "CLOSED",
      failures: [],
      releasedManagementConnections: 1,
      releasedExtensionHosts: 1,
      releasedTerminals: 1,
    }
  }
  async listViews(): Promise<ManagedViewRuntimeInspection[]> {
    return [...this.records.values()]
  }
}

describe("managed view validation", () => {
  test("accepts only canonical view ids and positive long epochs", () => {
    expect(normalizeViewId(VIEW_A)).toBe(VIEW_A)
    expect(() => normalizeViewId(VIEW_A.toUpperCase())).toThrow(ManagedViewError)
    expect(normalizeBindingEpoch("1")).toBe("1")
    expect(normalizeBindingEpoch("9223372036854775807")).toBe("9223372036854775807")
    expect(() => normalizeBindingEpoch("0")).toThrow(ManagedViewError)
    expect(() => normalizeBindingEpoch("01")).toThrow(ManagedViewError)
    expect(() => normalizeBindingEpoch("9223372036854775808")).toThrow(ManagedViewError)
    expect(() => normalizeBindingEpoch(1)).toThrow(ManagedViewError)
  })

  test("rejects unknown fields and unsupported modes", () => {
    expect(() => parseRegisterBody({ bindingEpoch: "1", workspacePath: "/tmp" })).not.toThrow()
    expect(() => parseRegisterBody({ bindingEpoch: "1", workspacePath: "/tmp", extra: true })).toThrow(ManagedViewError)
    expect(() => parseRegisterBody({ bindingEpoch: "1", workspacePath: "relative" })).toThrow(ManagedViewError)
    expect(parseCloseBody({ bindingEpoch: "2", mode: "expired" })).toEqual({ bindingEpoch: "2", mode: "expired" })
    expect(() => parseCloseBody({ bindingEpoch: "2", mode: "force" })).toThrow(ManagedViewError)
  })

  test("uses exact loopback addresses and constant-time token equality", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true)
    expect(isLoopbackAddress("::1")).toBe(true)
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true)
    expect(isLoopbackAddress("10.0.0.1")).toBe(false)
    expect(isLoopbackAddress(undefined)).toBe(false)
    expect(managementTokenMatches("secret", "secret")).toBe(true)
    expect(managementTokenMatches("secret", "other")).toBe(false)
    expect(managementTokenMatches(undefined, "secret")).toBe(false)
  })
})

describe("managed view lifecycle", () => {
  let root: string
  let workspaceA: string
  let workspaceB: string
  let runtime: FakeRuntime
  let manager: ManagedViewManager

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "kk-managed-views-"))
    workspaceA = path.join(root, "a.code-workspace")
    workspaceB = path.join(root, "b.code-workspace")
    await fs.writeFile(workspaceA, '{"folders":[]}')
    await fs.writeFile(workspaceB, '{"folders":[]}')
    runtime = new FakeRuntime()
    manager = new ManagedViewManager({ managementToken: "token", resourceExitTimeoutMs: 25 })
  })

  afterEach(async () => {
    manager.dispose()
    await fs.rm(root, { recursive: true, force: true })
  })

  test("register is idempotent for the same binding and rejects rollback", async () => {
    const first = await manager.register(VIEW_A, "2", workspaceA, runtime)
    const second = await manager.register(VIEW_A, "2", workspaceA, runtime)
    expect(manager.openBinding(VIEW_A, "2")).toEqual({ workspacePath: workspaceA, previousBindingEpoch: undefined })
    expect(manager.openBinding(VIEW_A, "1")).toBeUndefined()
    expect(manager.openBinding(VIEW_B, "2")).toBeUndefined()
    expect(first.state).toBe("OPEN")
    expect(second.state).toBe("OPEN")
    expect(runtime.registrations).toEqual([`${VIEW_A}:2`])
    await expect(manager.register(VIEW_A, "1", workspaceA, runtime)).rejects.toMatchObject({
      code: "VIEW_EPOCH_ROLLBACK",
    })
    await expect(manager.register(VIEW_A, "2", workspaceB, runtime)).rejects.toMatchObject({
      code: "VIEW_BINDING_CONFLICT",
    })
  })

  test("a higher epoch rebinds the same view and preserves terminals", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    const http = new FakeResource()
    expect(manager.trackHttp(VIEW_A, "1", http)).toBe(true)

    const rebound = await manager.register(VIEW_A, "2", workspaceA, runtime)
    expect(rebound.bindingEpoch).toBe("2")
    expect(rebound.state).toBe("OPEN")
    expect(rebound.resources.terminals).toEqual([{ id: 7, pid: 1235 }])
    expect(rebound.resources.extensionHosts).toEqual([])
    expect(http.destroyed).toBe(true)
    expect(runtime.rebinds).toEqual([`${VIEW_A}:1->2`])
    expect(manager.isOpen(VIEW_A, "1")).toBe(false)
    expect(manager.isOpen(VIEW_A, "2")).toBe(true)
    expect(manager.openBinding(VIEW_A, "2")?.previousBindingEpoch).toBe("1")
    await expect(manager.inspect(VIEW_A, "1", runtime)).rejects.toMatchObject({ code: "VIEW_EPOCH_MISMATCH" })
  })

  test("rebind cleanup failure keeps CLEANUP_FAILED and can be retried", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    runtime.failRebind = true
    const http = new FakeResource()
    expect(manager.trackHttp(VIEW_A, "1", http)).toBe(true)

    await expect(manager.register(VIEW_A, "2", workspaceA, runtime)).rejects.toMatchObject({
      code: "REBIND_CLEANUP_FAILED",
    })
    expect((await manager.inspect(VIEW_A, "1", runtime)).state).toBe("CLEANUP_FAILED")

    runtime.failRebind = false
    const retried = await manager.register(VIEW_A, "2", workspaceA, runtime)
    expect(retried.state).toBe("OPEN")
    expect(retried.bindingEpoch).toBe("2")
    expect(manager.isOpen(VIEW_A, "2")).toBe(true)
    expect(runtime.rebinds).toEqual([`${VIEW_A}:1->2`, `${VIEW_A}:1->2`])
  })

  test("a failed rebind does not advance the previous binding epoch", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    await manager.register(VIEW_A, "2", workspaceA, runtime)
    runtime.failRebind = true
    await expect(manager.register(VIEW_A, "3", workspaceA, runtime)).rejects.toMatchObject({
      code: "REBIND_CLEANUP_FAILED",
    })
    // Failed bindings cannot be routed, so inspect only the retained registry record.
    expect(manager["active"].get(VIEW_A)).toMatchObject({
      state: "CLEANUP_FAILED",
      bindingEpoch: "2",
      previousBindingEpoch: "1",
    })
    runtime.failRebind = false
    await manager.register(VIEW_A, "3", workspaceA, runtime)
    expect(manager.openBinding(VIEW_A, "3")?.previousBindingEpoch).toBe("2")
  })

  test("registering again after close starts without a previous binding epoch", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    await manager.register(VIEW_A, "2", workspaceA, runtime)
    expect((await manager.close(VIEW_A, "2", "discard", runtime)).state).toBe("CLOSED")
    await manager.register(VIEW_A, "3", workspaceA, runtime)
    expect(manager.openBinding(VIEW_A, "3")).toEqual({ workspacePath: workspaceA, previousBindingEpoch: undefined })
  })

  test("a local rebind cleanup failure can be retried after the resource exits", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    const resource = new FakeResource(false)
    expect(manager.trackHttp(VIEW_A, "1", resource)).toBe(true)

    await expect(manager.register(VIEW_A, "2", workspaceA, runtime)).rejects.toMatchObject({
      code: "REBIND_CLEANUP_FAILED",
    })
    expect((await manager.inspect(VIEW_A, "1", runtime)).state).toBe("CLEANUP_FAILED")

    resource.emit("close")
    const retried = await manager.register(VIEW_A, "2", workspaceA, runtime)
    expect(retried.state).toBe("OPEN")
    expect(retried.bindingEpoch).toBe("2")
  })

  test("inspect exposes resource facts and never claims a clean draft state", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    const inspected = await manager.inspect(VIEW_A, "1", runtime)
    expect(inspected.dirty).toBe("unknown")
    expect(inspected.draftBackup.supported).toBe(false)
    expect(inspected.resources.extensionHosts).toEqual([{ id: "extension-1", pid: 1234 }])
    expect(inspected.resources.terminals).toEqual([{ id: 7, pid: 1235 }])
  })

  test("close waits for local close events and keeps the other view alive", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    await manager.register(VIEW_B, "2", workspaceB, runtime)
    const resourceA = new FakeResource()
    const resourceB = new FakeResource()
    expect(manager.trackHttp(VIEW_A, "1", resourceA)).toBe(true)
    expect(manager.trackHttp(VIEW_B, "2", resourceB)).toBe(true)

    const closed = await manager.close(VIEW_A, "1", "discard", runtime)
    expect(closed.cleanup.complete).toBe(true)
    expect(closed.resources.http).toBe(0)
    expect(resourceA.destroyed).toBe(true)
    expect(resourceB.destroyed).toBe(false)
    expect(manager.isOpen(VIEW_B, "2")).toBe(true)
    expect(runtime.closes).toEqual([VIEW_A])
  })

  test("a resource without a close event fails closed and leaves a retryable record", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    const resource = new FakeResource(false)
    expect(manager.trackHttp(VIEW_A, "1", resource)).toBe(true)

    const failed = await manager.close(VIEW_A, "1", "discard", runtime)
    expect(failed.state).toBe("CLEANUP_FAILED")
    expect(failed.cleanup.complete).toBe(false)
    expect(failed.failures.join(" ")).toContain("did not close")
    const failedRecord = await manager.inspect(VIEW_A, "1", runtime)
    expect(failedRecord.state).toBe("CLEANUP_FAILED")

    resource.emit("close")
    const retried = await manager.close(VIEW_A, "1", "expired", runtime)
    expect(retried.state).toBe("CLOSED")
    expect(retried.cleanup.complete).toBe(true)
    expect(manager.hasView(VIEW_A)).toBe(true)
    await expect(manager.inspect(VIEW_A, "1", runtime)).resolves.toMatchObject({ state: "CLOSED" })
  })

  test("runtime cleanup failure is reported and never maps to success", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    runtime.failClose = true
    const failed = await manager.close(VIEW_A, "1", "discard", runtime)
    expect(failed.state).toBe("CLEANUP_FAILED")
    expect(failed.cleanup.complete).toBe(false)
    expect(failed.failures).toContain("extension host did not exit")
    expect(manager.isOpen(VIEW_A, "1")).toBe(false)
  })

  test("close and inspect are idempotent for the same identity", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    const first = await manager.close(VIEW_A, "1", "discard", runtime)
    const second = await manager.close(VIEW_A, "1", "discard", runtime)
    expect(second.cleanup).toEqual(first.cleanup)
    expect(second.state).toBe("CLOSED")
    expect(runtime.closes).toEqual([VIEW_A])
    const inspected = await manager.inspect(VIEW_A, "1", runtime)
    expect(inspected.state).toBe("CLOSED")
  })

  test("forgets only the oldest closed identities outside the retention window", async () => {
    manager.dispose()
    manager = new ManagedViewManager({
      managementToken: "token",
      resourceExitTimeoutMs: 25,
      closedViewLimit: 2,
    })
    for (const viewId of [VIEW_A, VIEW_B, VIEW_C]) {
      await manager.register(viewId, "1", workspaceA, runtime)
      await manager.close(viewId, "1", "expired", runtime)
    }

    expect(manager.hasView(VIEW_A)).toBe(false)
    expect(manager.hasView(VIEW_B)).toBe(true)
    expect(manager.hasView(VIEW_C)).toBe(true)
    await expect(manager.inspect(VIEW_A, "1", runtime)).rejects.toMatchObject({ code: "VIEW_NOT_FOUND" })
    await expect(manager.inspect(VIEW_C, "1", runtime)).resolves.toMatchObject({ state: "CLOSED" })
    await expect(manager.close(VIEW_C, "1", "discard", runtime)).resolves.toMatchObject({ state: "CLOSED" })
  })

  test("serializes queued operations and releases only the current lock tail", async () => {
    const registerGate = deferred()
    const rebindGate = deferred()
    runtime.registerGate = registerGate.promise
    runtime.rebindGate = rebindGate.promise

    const first = manager.register(VIEW_A, "1", workspaceA, runtime)
    const second = manager.register(VIEW_A, "2", workspaceA, runtime)
    registerGate.resolve()
    expect((await first).bindingEpoch).toBe("1")

    await waitFor(() => runtime.rebinds.length === 1)
    const third = manager.register(VIEW_A, "3", workspaceA, runtime)
    await new Promise((resolve) => setTimeout(resolve, 10))
    // A completed predecessor must not drop the queued operation's tail lock.
    expect(runtime.rebinds).toEqual([`${VIEW_A}:1->2`])

    rebindGate.resolve()
    const [secondResult, thirdResult] = await Promise.all([second, third])
    expect(secondResult.bindingEpoch).toBe("2")
    expect(thirdResult.bindingEpoch).toBe("3")
    expect(runtime.rebinds).toEqual([`${VIEW_A}:1->2`, `${VIEW_A}:2->3`])
    await waitFor(() => lockCount(manager) === 0)
  })

  test("releases a failed view lock for later attempts", async () => {
    runtime.failRegister = true
    await expect(manager.register(VIEW_A, "1", workspaceA, runtime)).rejects.toThrow("register failed")
    await waitFor(() => lockCount(manager) === 0)

    runtime.failRegister = false
    await expect(manager.register(VIEW_A, "1", workspaceA, runtime)).resolves.toMatchObject({ state: "OPEN" })
    await waitFor(() => lockCount(manager) === 0)
  })

  test("normal close is rejected while dirty is unknown", async () => {
    await manager.register(VIEW_A, "1", workspaceA, runtime)
    await expect(manager.close(VIEW_A, "1", "normal", runtime)).rejects.toMatchObject({
      code: "DRAFT_STATE_UNKNOWN",
    })
    expect(runtime.closes).toEqual([])
    expect(manager.isOpen(VIEW_A, "1")).toBe(true)
  })

  test("a closed view cannot be reopened at the same or an older epoch", async () => {
    await manager.register(VIEW_A, "2", workspaceA, runtime)
    await manager.close(VIEW_A, "2", "expired", runtime)
    await expect(manager.register(VIEW_A, "1", workspaceA, runtime)).rejects.toMatchObject({
      code: "VIEW_EPOCH_ROLLBACK",
    })
    const same = await manager.register(VIEW_A, "2", workspaceA, runtime)
    expect(same.state).toBe("CLOSED")
    const next = await manager.register(VIEW_A, "3", workspaceA, runtime)
    expect(next.state).toBe("OPEN")
    expect(next.bindingEpoch).toBe("3")
  })

  test("a fresh manager has no active views", async () => {
    await expect(manager.list(runtime)).resolves.toEqual([])
    expect(manager.hasView(VIEW_A)).toBe(false)
  })

  test("requires a workspace file and refuses directories", async () => {
    await expect(canonicalWorkspacePath(workspaceA)).resolves.toBe(workspaceA)
    await expect(canonicalWorkspacePath(root)).rejects.toMatchObject({ code: "INVALID_WORKSPACE_PATH" })
    await expect(canonicalWorkspacePath(path.join(root, "missing"))).rejects.toMatchObject({
      code: "WORKSPACE_NOT_FOUND",
    })
    const plainFile = path.join(root, "plain.txt")
    await fs.writeFile(plainFile, "x")
    await expect(canonicalWorkspacePath(plainFile)).rejects.toMatchObject({ code: "INVALID_WORKSPACE_PATH" })
  })
})
