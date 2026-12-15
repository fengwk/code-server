import assert from "node:assert/strict"
import { once } from "node:events"
import { test } from "node:test"
import { StudioSocket } from "../../lib/vscode/src/vs/code/browser/workbench/studioSocket.ts"

const chunk = 64 * 1024

function setup(t, timeout) {
  const { port1, port2 } = new MessageChannel()
  const received = []
  const socket = new StudioSocket(
    port1,
    {
      open: () => received.push("open"),
      data: (bytes) => received.push([...new Uint8Array(bytes)]),
      close: (clean) => received.push({ clean }),
      error: () => received.push("error"),
    },
    timeout,
  )
  t.after(() => {
    socket.close()
    port2.close()
  })
  return { socket, port: port1, peer: port2, received }
}

test("open gates owned chunk sends; ACK gates the next chunk and follows delivery", { timeout: 2000 }, async (t) => {
  const { socket, peer, received } = setup(t)
  const backing = new Uint8Array(chunk + 3).fill(9)
  socket.send(backing.subarray(1, -1))
  backing.fill(0)
  const first = once(peer, "message")
  peer.postMessage({ type: "open" })
  const [data] = await first
  assert.deepEqual(received, ["open"])
  assert.equal(data.type, "data")
  assert.deepEqual(new Uint8Array(data.bytes), new Uint8Array(chunk).fill(9))

  const ack = once(peer, "message")
  const incoming = new Uint8Array([42]).buffer
  peer.postMessage({ type: "data", bytes: incoming }, [incoming])
  assert.deepEqual(await ack, [{ type: "ack" }])
  assert.deepEqual(received, ["open", [42]])

  const second = once(peer, "message")
  peer.postMessage({ type: "ack" })
  assert.deepEqual(await second, [{ type: "data", bytes: new Uint8Array([9]).buffer }])
  const closed = once(peer, "close")
  peer.postMessage({ type: "close" })
  await closed
  assert.deepEqual(received, ["open", [42], { clean: true }])
})

for (const [name, fail] of [
  ["malformed open", ({ peer }) => peer.postMessage({ type: "open", extra: true })],
  ["pending overflow", ({ socket }) => socket.send(new ArrayBuffer(8 * 1024 * 1024 + 1))],
  ["open timeout", () => {}],
]) {
  test(`${name} aborts pending attach once`, { timeout: 2000 }, async (t) => {
    const state = setup(t, name === "open timeout" ? 5 : undefined)
    const messages = []
    state.peer.on("message", (message) => messages.push(message))
    const closed = once(state.peer, "close")
    fail(state)
    await closed
    assert.deepEqual(messages, [{ type: "close" }])
    assert.deepEqual(state.received, ["error", { clean: false }])
  })
}

test(
  "oversized peer data after open closes abnormally without delivering or acknowledging it",
  { timeout: 2000 },
  async (t) => {
    const { peer, received } = setup(t)
    const messages = []
    peer.on("message", (message) => messages.push(message))
    const closed = once(peer, "close")
    peer.postMessage({ type: "open" })
    const bytes = new ArrayBuffer(chunk + 1)
    peer.postMessage({ type: "data", bytes }, [bytes])
    await closed
    assert.deepEqual(messages, [{ type: "close" }])
    assert.deepEqual(received, ["open", { clean: false }])
  },
)

test("a vanished peer aborts attach and tears down port listeners", { timeout: 2000 }, async (t) => {
  const { peer, port, received } = setup(t)
  const closed = once(port, "close")
  peer.close()
  await closed
  assert.deepEqual(received, ["error", { clean: false }])
  assert.equal(port.onmessage, null)
  assert.equal(port.onmessageerror, null)
})

test("notification failure cannot prevent local port cleanup", { timeout: 2000 }, async (t) => {
  const { socket, port, peer, received } = setup(t)
  const closed = once(peer, "close")
  port.postMessage = () => {
    throw new Error("unavailable")
  }
  socket.close()
  await closed
  assert.deepEqual(received, ["error", { clean: false }])
  assert.equal(port.onmessage, null)
})

test("pending peer close rejects attach without echoing", { timeout: 2000 }, async (t) => {
  const { peer, received } = setup(t)
  const messages = []
  peer.on("message", (message) => messages.push(message))
  const closed = once(peer, "close")
  peer.postMessage({ type: "close" })
  await closed
  assert.deepEqual(messages, [])
  assert.deepEqual(received, ["error", { clean: true }])
})

test("pending peer error rejects attach immediately without echoing", { timeout: 2000 }, async (t) => {
  const { port1, port2 } = new MessageChannel()
  const errors = []
  const closes = []
  const socket = new StudioSocket(port1, {
    open: () => assert.fail("should not open"),
    data: () => assert.fail("should not receive data"),
    close: (clean) => closes.push(clean),
    error: (err) => errors.push(err.message),
  })
  t.after(() => {
    socket.close()
    port2.close()
  })
  const messages = []
  port2.on("message", (message) => messages.push(message))
  const closed = once(port2, "close")
  port2.postMessage({ type: "error" })
  await closed
  assert.deepEqual(messages, [])
  assert.deepEqual(errors, ["Studio could not attach the IDE socket"])
  assert.deepEqual(closes, [false])
})
