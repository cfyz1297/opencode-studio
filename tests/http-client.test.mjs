import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { fetchJson, fetchText, readTextLimited } from "../src/server/http-client.mjs"

test("readTextLimited enforces byte limits for chunked and declared bodies", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/small") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
      res.end("привет")
    } else if (req.url === "/chunked") {
      res.writeHead(200, { "content-type": "text/plain" })
      res.write("x".repeat(600))
      res.end("y".repeat(600))
    } else {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "2048" })
      res.end("z".repeat(2048))
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const base = "http://127.0.0.1:" + server.address().port

  assert.equal(await readTextLimited(await fetch(base + "/small"), 1024), "привет")
  await assert.rejects(readTextLimited(await fetch(base + "/chunked"), 1024), (error) => error.code === "response_too_large")
  await assert.rejects(readTextLimited(await fetch(base + "/declared"), 1024), (error) => error.code === "response_too_large")
})

test("fetchJson and fetchText enforce timeouts and size limits while reading bodies", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/ok") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end('{"ok":true}')
    } else if (req.url === "/text") {
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("checksum 123")
    } else if (req.url === "/stall") {
      res.writeHead(200, { "content-type": "application/json" })
      res.write('{"partial":')
    } else if (req.url === "/error") {
      res.writeHead(503, { "content-type": "text/plain" })
      res.end("down")
    } else if (req.url === "/slow-text") {
      res.writeHead(200, { "content-type": "text/plain" })
      res.write("partial")
    } else if (req.url === "/empty") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end()
    } else if (req.url === "/bad-json") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end("{not json")
    } else {
      res.writeHead(200, { "content-type": "text/plain" })
      res.end("x".repeat(3 * 1024 * 1024))
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const base = "http://127.0.0.1:" + server.address().port

  assert.deepEqual(await fetchJson(base + "/ok", { timeoutMs: 1000 }), { ok: true })
  assert.equal(await fetchText(base + "/text", { timeoutMs: 1000 }), "checksum 123")
  const started = Date.now()
  await assert.rejects(fetchJson(base + "/stall", { timeoutMs: 120 }), (error) => error.name === "AbortError")
  assert.ok(Date.now() - started < 2000)
  await assert.rejects(fetchText(base + "/big", { timeoutMs: 3000 }), (error) => error.code === "response_too_large")
  await assert.rejects(fetchText(base + "/error", { timeoutMs: 1000 }), /HTTP 503/)
  await assert.rejects(fetchJson(base + "/error", { timeoutMs: 1000 }), /HTTP 503/)
  await assert.rejects(fetchText(base + "/slow-text", { timeoutMs: 120 }), (error) => error.name === "AbortError")
  assert.equal(await fetchJson(base + "/empty"), null)
  assert.equal(await fetchText(base + "/empty"), "")
  assert.equal(await fetchText(base + "/empty", { headers: { "x-test": "1" } }), "")
  assert.deepEqual(await fetchJson(base + "/ok", { headers: { "x-test": "1" }, maxBytes: 100 }), { ok: true })
  await assert.rejects(fetchJson(base + "/bad-json"), SyntaxError)
  assert.equal(await readTextLimited(new Response(null, { status: 200 }), 10), "")
  await assert.rejects(readTextLimited({ headers: { get: () => "99" }, body: { cancel: async () => { throw new Error("cancel failed") } } }, 10), (error) => error.code === "response_too_large")
  await assert.rejects(readTextLimited({ headers: { get: () => "99" }, body: null }, 10), (error) => error.code === "response_too_large")
  let fakeReads = 0
  const fakeReader = {
    async read() {
      fakeReads += 1
      return fakeReads === 1 ? { value: null, done: false } : { value: new Uint8Array(10), done: false }
    },
    async cancel() { throw new Error("reader cancel failed") },
    releaseLock() { throw new Error("release failed") },
  }
  await assert.rejects(readTextLimited({ headers: { get: () => null }, body: { getReader: () => fakeReader } }, 5), (error) => error.code === "response_too_large")
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => ({ ok: false, status: 500, body: { cancel: async () => { throw new Error("cancel failed") } } })
    await assert.rejects(fetchJson("http://example.test/fail"), /HTTP 500/)
    await assert.rejects(fetchText("http://example.test/fail"), /HTTP 500/)
    globalThis.fetch = async () => ({ ok: false, status: 503, body: null })
    await assert.rejects(fetchJson("http://example.test/fail"), /HTTP 503/)
    await assert.rejects(fetchText("http://example.test/fail"), /HTTP 503/)
  } finally {
    globalThis.fetch = originalFetch
  }
})
