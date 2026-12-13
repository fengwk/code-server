import * as cp from "child_process"
import { EventEmitter } from "events"
import { DefaultedArgs, parse, setDefaults } from "../../../src/node/cli"
import { ChildProcess, ParentProcess, isChild } from "../../../src/node/wrapper"

describe("wrapper", () => {
  describe("ParentProcess", () => {
    it("should exit with 128 + signal when the child is killed by a signal", async () => {
      const parent = new ParentProcess("1")
      // A child that completes the handshake and then gets killed like the OOM
      // killer would.
      const script = `
        process.on("message", () => process.kill(process.pid, "SIGKILL"))
        process.send({ type: "handshake" })
      `
      jest
        .spyOn(parent as any, "spawn")
        .mockImplementation(() =>
          cp.spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe", "ipc"] }),
        )
      const exited = new Promise((resolve) => {
        jest.spyOn(parent, "exit").mockImplementation(resolve as any)
      })
      await parent.start({} as DefaultedArgs)
      expect(await exited).toBe(137)
    })
  })

  describe("isChild", () => {
    afterEach(() => {
      jest.useRealTimers()
    })

    it("should return false for parent process", () => {
      const p = new ParentProcess("1")
      expect(isChild(p)).toBe(false)
    })

    it("should return true for child process", () => {
      // ChildProcess starts an interval that checks if the parent process is
      // alive; use fake timers so it does not outlive the test.
      jest.useFakeTimers()
      const childProc = new ChildProcess(1)
      expect(isChild(childProc)).toBe(true)
    })
  })

  it("waits for the old child to exit and surfaces a new handshake failure", async () => {
    const args = await setDefaults(
      parse(["--config=/tmp/code-server-test-config.yaml", "--auth=none", "--user-data-dir=/tmp/code-server-test"]),
    )
    const children: any[] = []
    const makeChild = () => {
      const child = new EventEmitter() as any
      child.pid = children.length + 1
      child.stdout = null
      child.stderr = null
      child.exitCode = null
      child.signalCode = null
      child.send = jest.fn()
      child.kill = jest.fn(() => true)
      children.push(child)
      return child
    }
    const parent = new ParentProcess("1")
    const exit = jest.fn()
    ;(parent as any).exit = exit
    jest.spyOn(parent as any, "spawn").mockImplementation(makeChild)

    const initialStart = parent.start(args)
    children[0].emit("message", { type: "handshake" })
    await initialStart

    const relaunch = (parent as any).relaunch() as Promise<void>
    await new Promise((resolve) => setImmediate(resolve))
    expect(children[0].kill).toHaveBeenCalledTimes(1)
    expect(children).toHaveLength(1)
    // The old child was deliberately stopped. Its signal must not exit the parent.
    children[0].signalCode = "SIGTERM"
    children[0].emit("exit", null, "SIGTERM")
    await new Promise((resolve) => setImmediate(resolve))
    expect(children).toHaveLength(2)

    const supersedingRelaunch = (parent as any).relaunch() as Promise<void>
    // This failed handshake is stale because a newer request already owns the
    // lifecycle; it must not make the parent exit.
    children[1].emit("error", new Error("stale controlled handshake failure"))
    await relaunch
    await new Promise((resolve) => setImmediate(resolve))
    expect(children[1].kill).toHaveBeenCalledTimes(1)
    expect(children).toHaveLength(2)
    children[1].exitCode = 0
    children[1].emit("exit", 0, null)
    await new Promise((resolve) => setImmediate(resolve))
    expect(children).toHaveLength(3)
    children[2].emit("message", { type: "handshake" })
    await supersedingRelaunch
    expect(exit).not.toHaveBeenCalled()

    const failingRelaunch = (parent as any).relaunch() as Promise<void>
    await new Promise((resolve) => setImmediate(resolve))
    expect(children[2].kill).toHaveBeenCalledTimes(1)
    children[2].exitCode = 0
    children[2].emit("exit", 0, null)
    await new Promise((resolve) => setImmediate(resolve))
    expect(children).toHaveLength(4)
    // A current handshake failure must still surface as a parent exit.
    children[3].emit("error", new Error("controlled handshake failure"))
    await failingRelaunch
    expect(exit).toHaveBeenCalledWith(1)
  })
})
