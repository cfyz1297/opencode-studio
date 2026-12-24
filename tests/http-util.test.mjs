import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { EventEmitter } from "node:events"
import { HttpError, clampString, originOf, parseCookies, readBody, readJson, redactedErrorMessage, requestIp, securityHeaders, sendError, sendJson, serializeCookie } from "../src/server/http-util.mjs"

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    server.on("error", reject)
    server.listen(0, "127.0.0.1", () => resolve(server))
  })
}

test("readBody reads a normal body and rejects oversized or aborted requests", async (t) => {
  let release
  const released = new Promise((resolve) => { release = resolve })
  let aborted = null
  const server = await listen((req, res) => {
    if (req.url === "/ok") {
      readBody(req, 1024).then((buffer) => {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end(buffer)
      }).catch((error) => {
        res.writeHead(error.status || 500)
        res.end(error.code)
      })
    } else if (req.url === "/abort") {
      readBody(req, 1024).catch((error) => { aborted = error })
      release()
    } else {
      readJson(req, 16).catch((error) => {
        res.writeHead(error.status || 500, { "content-type": "application/json" })
        res.end(JSON.stringify({ code: error.code }))
      })
    }
  })
  t.after(() => {
    server.closeAllConnections?.()
    server.close()
  })
  const port = server.address().port

  const okBody = await new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: "/ok", method: "POST" }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    })
    request.on("error", reject)
    request.end("hello body")
  })
  assert.equal(okBody, "hello body")

  const tooLarge = await new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: "/json", method: "POST", headers: { "content-type": "application/json" } }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }))
    })
    request.on("error", reject)
    request.end(JSON.stringify({ text: "x".repeat(64) }))
  })
  assert.equal(tooLarge.status, 413)
  assert.equal(tooLarge.body.code, "payload_too_large")
  const badArray = await new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path: "/json", method: "POST", headers: { "content-type": "application/json" } }, (response) => {
      const chunks = []
      response.on("data", (chunk) => chunks.push(chunk))
      response.on("end", () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }))
    })
    request.on("error", reject)
    request.end("[1,2,3]")
  })
  assert.equal(badArray.status, 400)
  assert.equal(badArray.body.code, "invalid_json")

  const client = http.request({ host: "127.0.0.1", port, path: "/abort", method: "POST", headers: { "content-length": "100" } })
  client.on("error", () => {})
  client.write("partial")
  await released
  await new Promise((resolve) => setTimeout(resolve, 20))
  client.destroy()
  const outcome = await Promise.race([
    new Promise((resolve) => { const timer = setInterval(() => { if (aborted) { clearInterval(timer); resolve(aborted) } }, 10) }),
    new Promise((resolve) => setTimeout(() => resolve(null), 1500)),
  ])
  assert.ok(outcome, "readBody did not settle after the client aborted")
  assert.equal(outcome.code, "request_aborted")
})

test("http-util helpers handle cookies headers IPs and error text edge cases", () => {
  let writes = 0
  sendJson({ headersSent: true, writeHead() { writes += 1 }, end() { writes += 1 } }, 200, {})
  sendError({ headersSent: true, writeHead() { writes += 1 }, end() { writes += 1 } }, 400, "bad", "Bad")
  assert.equal(writes, 0)
  const captured = { status: 0, body: "" }
  sendError({ headersSent: false, setHeader() {}, writeHead(status) { captured.status = status }, end(payload) { captured.body = payload } }, 400, "bad", "Bad", { field: "x" })
  assert.equal(captured.status, 400)
  assert.equal(JSON.parse(captured.body).error.details.field, "x")
  assert.deepEqual(parseCookies(""), {})
  assert.deepEqual(parseCookies("a=1; b=%E2%9C%93; bad=%E0%A4%A; =skip; plain"), { a: "1", b: "✓", bad: "%E0%A4%A" })
  const cookie = serializeCookie("sid", "value with space", { maxAge: 60, secure: true, path: "/x", sameSite: "Lax" })
  assert.match(cookie, /^sid=value%20with%20space; Max-Age=60; Path=\/x; HttpOnly; SameSite=Lax; Secure$/)
  assert.match(serializeCookie("sid", "v"), /Path=\/; HttpOnly; SameSite=Strict/)
  assert.equal(requestIp({ socket: { remoteAddress: "::ffff:127.0.0.1" } }), "127.0.0.1")
  assert.equal(requestIp({}), "unknown")
  assert.equal(clampString("abcdef", 3), "abc")
  assert.equal(clampString(42, 3), "")
  assert.equal(originOf({ headers: { origin: "https://a.test" } }), "https://a.test")
  assert.equal(originOf({ headers: { referer: "https://b.test" } }), "https://b.test")
  assert.equal(originOf({ headers: {} }), "")
  assert.equal(securityHeaders({ "x-test": "1" })["x-test"], "1")
  assert.match(securityHeaders()["content-security-policy"], /default-src 'self'/)
  assert.equal(redactedErrorMessage(new HttpError(400, "bad_input", "Clear message")), "Clear message")
  assert.ok(!redactedErrorMessage(new Error("failed with Bearer secret-token-123456")).includes("secret-token-123456"))
})

test("http-util body readers guard done/aborted/closed streams and errors", async () => {
  class MockReq extends EventEmitter {
    constructor(headers = {}) {
      super()
      this.headers = headers
      this.complete = false
      this.resumed = false
      this.destroyed = false
    }
    resume() { this.resumed = true }
    destroy() { this.destroyed = true }
  }
  const tooLarge = new MockReq({ "content-length": "50" })
  await assert.rejects(readBody(tooLarge, 10), (error) => error.status === 413)
  assert.equal(tooLarge.resumed, true)
  const ended = new MockReq()
  const endedPromise = readBody(ended, 10)
  ended.emit("data", Buffer.from("hi"))
  ended.complete = true
  ended.emit("end")
  assert.equal((await endedPromise).toString(), "hi")
  ended.emit("error", new Error("late"))
  ended.emit("aborted")
  ended.emit("close")
  ended.emit("data", Buffer.from("late data"))
  ended.emit("end")
  const aborted = new MockReq()
  const abortedPromise = readBody(aborted, 10)
  aborted.emit("aborted")
  await assert.rejects(abortedPromise, (error) => error.code === "request_aborted")
  const closed = new MockReq()
  const closedPromise = readBody(closed, 10)
  closed.emit("close")
  await assert.rejects(closedPromise, (error) => error.code === "request_aborted")
  const errored = new MockReq()
  const erroredPromise = readBody(errored, 10)
  errored.emit("error", new Error("stream fail"))
  await assert.rejects(erroredPromise, /stream fail/)
  const streaming = new MockReq()
  const streamingPromise = readBody(streaming, 2)
  streaming.emit("data", Buffer.from("too much"))
  await assert.rejects(streamingPromise, (error) => error.status === 413)
  assert.equal(streaming.destroyed, true)
  const empty = new MockReq()
  const emptyPromise = readJson(empty)
  empty.emit("end")
  assert.deepEqual(await emptyPromise, {})
  const badJson = new MockReq()
  const badPromise = readJson(badJson, 10)
  badJson.emit("data", Buffer.from("{bad"))
  badJson.complete = true
  badJson.emit("end")
  await assert.rejects(badPromise, (error) => error.code === "invalid_json")
  const nullJson = new MockReq()
  const nullPromise = readJson(nullJson, 10)
  nullJson.emit("data", Buffer.from("null"))
  nullJson.complete = true
  nullJson.emit("end")
  await assert.rejects(nullPromise, (error) => error.code === "invalid_json")
  const arrayJson = new MockReq()
  const arrayPromise = readJson(arrayJson, 10)
  arrayJson.emit("data", Buffer.from("[]"))
  arrayJson.complete = true
  arrayJson.emit("end")
  await assert.rejects(arrayPromise, (error) => error.code === "invalid_json")
  assert.doesNotThrow(() => sendJson({ headersSent: true, writeHead() { throw new Error("writeHead called") }, end() { throw new Error("end called") } }, 200, { ok: true }))
  assert.equal(new HttpError(400, "only_code").message, "only_code")
  assert.equal(redactedErrorMessage(null), "null")
  assert.equal(redactedErrorMessage(new Error()), "Error")
  const captured = {}
  sendError({ headersSent: false, writeHead() {}, end(payload) { captured.body = JSON.parse(payload) } }, 400, "code", "")
  assert.equal(captured.body.error.message, "code")
  assert.match(serializeCookie("a", "b", { maxAge: 0, path: "/p", sameSite: "None" }), /SameSite=None/)
})
