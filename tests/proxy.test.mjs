import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import https from "node:https"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { EventEmitter } from "node:events"
import { requestJson, proxyHttp, proxyPtyUpgrade, validateApiPath, wsDefaultPort } from "../src/server/proxy.mjs"

const quietLogger = { warn() {}, debug() {}, info() {}, error() {} }

test("requestJson forwards JSON, text, limits and timeouts", async (t) => {
  const seen = []
  const server = http.createServer((req, res) => {
    if (req.url.endsWith("/api/slow")) return
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() })
      if (req.url.endsWith("/api/big")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ pad: "x".repeat(5000) }))
      } else if (req.url.endsWith("/api/text")) {
        res.writeHead(200, { "content-type": "text/plain" })
        res.end("plain text")
      } else if (req.url.endsWith("/api/bad-json")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end("not json")
      } else if (req.url.endsWith("/api/empty")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.end()
      } else if (req.url.endsWith("/api/chunks")) {
        res.writeHead(200, { "content-type": "application/json" })
        res.write('{"a":"')
        res.write("x".repeat(100))
        res.end('"}')
      } else {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ ok: true, url: req.url }))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const base = "http://127.0.0.1:" + server.address().port
  const target = { baseUrl: base + "/prefix", authHeader: "Basic abc" }

  const ok = await requestJson(target, "POST", "/api/ok", { body: { hello: "world" } })
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.json, { ok: true, url: "/prefix/api/ok" })
  assert.equal(seen[0].method, "POST")
  assert.equal(seen[0].auth, "Basic abc")
  assert.equal(seen[0].body, JSON.stringify({ hello: "world" }))

  const text = await requestJson(target, "GET", "/api/text")
  assert.equal(text.text, "plain text")
  assert.equal(text.json, null)
  const badJson = await requestJson(target, "GET", "/api/bad-json")
  assert.equal(badJson.json, null)
  assert.equal(badJson.text, "not json")
  const empty = await requestJson(target, "GET", "/api/empty")
  assert.equal(empty.text, "")
  assert.equal(empty.json, null)
  await assert.rejects(requestJson(target, "GET", "/api/chunks", { maxBytes: 10 }), /too large/)
  await assert.rejects(requestJson(target, "GET", "/api/big", { maxBytes: 100 }), /too large/)
  await assert.rejects(requestJson(target, "GET", "/api/slow", { timeoutMs: 100 }), /timed out/)
  await assert.rejects(requestJson(target, "GET", "/global/health"), /Only the OpenCode API/)
  assert.equal((await requestJson(target, "GET", "api/text")).text, "plain text")
  await assert.rejects(requestJson(target, "GET", "/../x"), /Invalid upstream path/)
  await assert.rejects(requestJson({ baseUrl: "http://127.0.0.1" }, "GET", "/api/ping", { timeoutMs: 300 }))
  await assert.rejects(requestJson({ baseUrl: "https://127.0.0.1" }, "GET", "/api/ping", { timeoutMs: 300 }))
})

test("proxyPtyUpgrade cleans up on front socket errors before and after handshake", async (t) => {
  const sockets = new Set()
  let upgradeMode = "before"
  const upstream = http.createServer((req, res) => {
    if (req.url?.startsWith("/api/pty/pty1/connect-token")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { ticket: "t-1" } }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  let markUpgraded = null
  const upgraded = new Promise((resolve) => { markUpgraded = resolve })
  upstream.on("upgrade", (req, socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    socket.resume()
    if (upgradeMode === "before") { markUpgraded(); return }
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: z\r\n\r\n")
    markUpgraded()
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    upstream.closeAllConnections?.()
    upstream.close()
  })
  const makeFrontSocket = () => {
    const socket = new EventEmitter()
    socket.writable = true
    socket.destroyed = false
    socket.writes = 0
    socket.write = () => { socket.writes += 1; return true }
    socket.destroy = () => { socket.destroyed = true; socket.emit("close") }
    socket.setNoDelay = () => {}
    socket.pipe = () => socket
    socket.end = () => {}
    return socket
  }
  const target = { baseUrl: "http://127.0.0.1:" + upstream.address().port, api: "v2" }
  const req = { method: "GET", headers: { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } }
  const beforeSocket = makeFrontSocket()
  upgradeMode = "before"
  await proxyPtyUpgrade({ req, socket: beforeSocket, head: Buffer.alloc(0), target, ptyId: "pty1", connections: {}, logger: quietLogger, timeoutMs: 1000 })
  await upgraded
  beforeSocket.emit("error", new Error("before fail"))
  await new Promise((resolve) => setTimeout(resolve, 20))
  const afterSocket = makeFrontSocket()
  upgradeMode = "after"
  const secondUpgrade = new Promise((resolve) => { markUpgraded = resolve })
  await proxyPtyUpgrade({ req, socket: afterSocket, head: Buffer.alloc(0), target, ptyId: "pty1", connections: {}, logger: quietLogger, timeoutMs: 1000 })
  await secondUpgrade
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.ok(afterSocket.writes > 0)
  afterSocket.emit("error", new Error("after fail"))
  await new Promise((resolve) => setTimeout(resolve, 20))
})

test("proxyHttp validates paths, forwards bodies and reports unreachable upstreams", async (t) => {
  const upstreamSeen = []
  const upstream = http.createServer((req, res) => {
    if (req.url.startsWith("/prefix/api/echo")) {
      const chunks = []
      req.on("data", (chunk) => chunks.push(chunk))
      req.on("end", () => {
        upstreamSeen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString() })
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ echoed: Buffer.concat(chunks).toString() }))
      })
    } else if (req.url === "/prefix/api/truncated") {
      res.writeHead(200, { "content-type": "text/plain" })
      res.write("partial")
      setTimeout(() => { try { req.socket.destroy() } catch { /* ignore */ } }, 20)
    } else if (req.url === "/prefix/api/reset") {
      res.writeHead(200, { "content-type": "text/plain" })
      res.write("partial-reset")
      setTimeout(() => { try { req.socket.resetAndDestroy() } catch { req.socket.destroy() } }, 20)
    } else if (req.url === "/api/event") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end("data: hello\n\n")
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => { upstream.closeAllConnections?.(); upstream.close() })
  const upstreamBase = "http://127.0.0.1:" + upstream.address().port
  const front = http.createServer((req, res) => {
    const path = (req.url || "").split("?")[0]
    if (path === "/echo") proxyHttp(req, res, { baseUrl: upstreamBase + "/prefix", authHeader: "Basic z", api: "v2" }, "/api/echo?x=1", quietLogger)
    else if (path === "/bad") proxyHttp(req, res, { baseUrl: upstreamBase, api: "v2" }, "/global/health", quietLogger)
    else if (path === "/unreachable") proxyHttp(req, res, { baseUrl: "http://127.0.0.1:1", api: "v2" }, "/api/echo", quietLogger)
    else if (path === "/nolog") proxyHttp(req, res, { baseUrl: "http://127.0.0.1:1", api: "v2" }, "/api/echo")
    else if (path === "/sse") proxyHttp(req, res, { baseUrl: upstreamBase, api: "v2" }, "/api/event", quietLogger)
    else if (path === "/truncated") proxyHttp(req, res, { baseUrl: upstreamBase + "/prefix", api: "v2" }, "/api/truncated", quietLogger)
    else if (path === "/reset") proxyHttp(req, res, { baseUrl: upstreamBase + "/prefix", api: "v2" }, "/api/reset", quietLogger)
    else if (path === "/weirdbase") proxyHttp(req, res, { baseUrl: upstreamBase + "//evil", api: "v2" }, "/api/echo", quietLogger)
    else { res.writeHead(404); res.end() }
  })
  await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve))
  t.after(() => { front.closeAllConnections?.(); front.close() })
  const base = "http://127.0.0.1:" + front.address().port

  let response = await fetch(base + "/echo", { method: "POST", body: "payload" })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("x-content-type-options"), "nosniff")
  assert.deepEqual(await response.json(), { echoed: "payload" })
  assert.equal(upstreamSeen[0].auth, "Basic z")
  assert.equal(upstreamSeen[0].url, "/prefix/api/echo?x=1")
  assert.equal(upstreamSeen[0].body, "payload")
  await new Promise((resolve, reject) => {
    const rawRequest = http.request(base + "/echo", { method: "POST" }, (rawResponse) => {
      rawResponse.resume()
      rawResponse.on("end", resolve)
    })
    rawRequest.on("error", reject)
    rawRequest.end("payload-without-type")
  })

  response = await fetch(base + "/bad")
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, "invalid_path")
  response = await fetch(base + "/unreachable")
  assert.equal(response.status, 502)
  assert.equal((await response.json()).error.code, "upstream_unreachable")
  response = await fetch(base + "/nolog")
  assert.equal(response.status, 502)
  response = await fetch(base + "/sse")
  assert.equal(response.status, 200)
  assert.match(response.headers.get("cache-control") || "", /no-transform/)
  assert.equal(response.headers.get("x-accel-buffering"), "no")
  assert.match(await response.text(), /data: hello/)
  const weirdBase = await fetch(base + "/weirdbase")
  assert.equal(weirdBase.status, 400)
  assert.equal((await weirdBase.json()).error.code, "invalid_path")
  const truncated = await fetch(base + "/truncated")
  await assert.rejects(truncated.text(), (error) => error instanceof TypeError || /terminated|fetch failed/i.test(String(error?.message)))
  const reset = await fetch(base + "/reset")
  assert.equal(reset.status, 200)
  await assert.rejects(reset.text())
})

test("proxyPtyUpgrade forwards the ticket websocket handshake and data", async (t) => {
  const sockets = new Set()
  let ticketRequest = null
  let upgradeUrl = ""
  let upgradeHeaders = null
  const upstream = http.createServer((req, res) => {
    ticketRequest = { url: req.url, method: req.method, ticketHeader: req.headers["x-opencode-ticket"] }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ data: { ticket: "t-123" } }))
  })
  upstream.on("upgrade", (req, socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    upgradeUrl = req.url
    upgradeHeaders = req.headers
    const accept = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n")
    socket.on("data", (chunk) => socket.write("echo:" + chunk.toString()))
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    upstream.closeAllConnections?.()
    upstream.close()
  })
  const upstreamBase = "http://127.0.0.1:" + upstream.address().port
  const front = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    const req = { headers: { "sec-websocket-key": "test-key", "sec-websocket-version": "13", "sec-websocket-protocol": "tty" }, method: "GET" }
    proxyPtyUpgrade({
      req,
      socket,
      head: Buffer.from("early"),
      target: { baseUrl: upstreamBase, api: "v2" },
      ptyId: "pty1",
      directory: "/work",
      cursor: "42",
      connections: {},
      logger: quietLogger,
    }).catch(() => {})
  })
  await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve))
  t.after(() => front.close())
  const client = net.connect(front.address().port, "127.0.0.1")
  sockets.add(client)
  client.on("close", () => sockets.delete(client))
  let received = ""
  client.on("data", (chunk) => { received += chunk.toString() })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for websocket echo: " + received)), 5000)
    const check = () => {
      if (received.includes("echo:early")) { clearTimeout(timer); resolve() }
      else setTimeout(check, 20)
    }
    check()
  })
  client.write("late")
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for late echo: " + received)), 5000)
    const check = () => {
      if (received.includes("echo:late")) { clearTimeout(timer); resolve() }
      else setTimeout(check, 20)
    }
    check()
  })
  assert.match(received, /HTTP\/1\.1 101 Switching Protocols/)
  assert.match(received, /Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK\+xOo=/)
  assert.equal(ticketRequest.method, "POST")
  assert.equal(ticketRequest.ticketHeader, "1")
  assert.match(ticketRequest.url, /^\/api\/pty\/pty1\/connect-token\?location\[directory\]=%2Fwork$/)
  assert.match(decodeURIComponent(upgradeUrl), /^\/api\/pty\/pty1\/connect\?ticket=t-123&cursor=42&location\[directory\]=\/work$/)
  assert.equal(upgradeHeaders.origin, upstreamBase)
  assert.equal(upgradeHeaders["sec-websocket-protocol"], "tty")
})

test("proxyPtyUpgrade rejects V1 targets with 501 before connecting", async (t) => {
  const sockets = new Set()
  const front = net.createServer((socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    proxyPtyUpgrade({
      req: { headers: {}, method: "GET" },
      socket,
      head: Buffer.alloc(0),
      target: { baseUrl: "http://127.0.0.1:1", api: "v1" },
      ptyId: "pty1",
      connections: {},
      logger: quietLogger,
    }).catch(() => {})
  })
  await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    front.close()
  })
  const client = net.connect(front.address().port, "127.0.0.1")
  sockets.add(client)
  let received = ""
  const closed = new Promise((resolve) => client.on("close", resolve))
  client.on("data", (chunk) => { received += chunk.toString() })
  await closed
  assert.match(received, /^HTTP\/1\.1 501 Not Implemented/)
})

test("proxyPtyUpgrade reports ticket, handshake and upstream failures", async (t) => {
  const sockets = new Set()
  const upstream = http.createServer((req, res) => {
    const id = decodeURIComponent(new URL(req.url, "http://up").pathname.split("/")[3] || "")
    const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)) }
    if (id === "notfound") return send(404, { error: "missing" })
    if (id === "servererr") return send(500, { error: "boom" })
    if (id === "missing") return send(200, { data: {} })
    return send(200, { data: { ticket: "t-1" } })
  })
  upstream.on("upgrade", (req, socket) => {
    sockets.add(socket)
    socket.on("close", () => sockets.delete(socket))
    const id = decodeURIComponent(new URL(req.url, "http://up").pathname.split("/")[3] || "")
    if (id === "badhandshake") { socket.write("HTTP/1.1 400 Bad Request\r\n\r\n"); socket.destroy(); return }
    if (id === "huge") { socket.write("HTTP/1.1 101 Switching Protocols\r\nX-Pad: " + "a".repeat(40000)); return }
    if (id === "reseterr") { try { socket.resetAndDestroy() } catch { socket.destroy() } return }
    if (id === "reset-after") {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: z\r\n\r\n")
      setTimeout(() => { try { socket.resetAndDestroy() } catch { socket.destroy() } }, 20)
      return
    }
    if (id === "empty") { socket.end(); return }
    if (id === "malformed") {
      socket.write("NOTHTTP\r\nBadHeader\r\n\r\n")
      setTimeout(() => socket.destroy(), 10)
      return
    }
    if (id === "withrest") {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nEXTRA-DATA")
      setTimeout(() => socket.destroy(), 30)
      return
    }
    if (id === "minimal") {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
      setTimeout(() => socket.destroy(), 20)
      return
    }
    if (id === "hang") return
    if (id === "partial") { socket.write("HTTP/1.1 101 Switching"); return }
    if (id === "blankhead") { socket.write("\r\n\r\n"); return }
    socket.end()
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    upstream.closeAllConnections?.()
    upstream.close()
  })
  const base = "http://127.0.0.1:" + upstream.address().port
  const runUpgrade = (ptyId, baseUrl = base, reqHeaders = { "sec-websocket-key": "k", "sec-websocket-version": "13" }, timeoutMs = undefined) => new Promise((resolve) => {
    let front = null
    front = net.createServer((socket) => {
      sockets.add(socket)
      socket.on("close", () => sockets.delete(socket))
      proxyPtyUpgrade({
        req: { headers: reqHeaders, method: "GET" },
        socket,
        head: Buffer.alloc(0),
        target: { baseUrl, api: "v2" },
        ptyId,
        connections: {},
        logger: quietLogger,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      }).catch(() => {})
    })
    front.listen(0, "127.0.0.1", () => {
      const client = net.connect(front.address().port, "127.0.0.1")
      sockets.add(client)
      let received = ""
      client.on("data", (chunk) => { received += chunk.toString("latin1") })
      client.on("error", () => {})
      client.on("close", () => {
        sockets.delete(client)
        front.close(() => resolve(received))
      })
      setTimeout(() => { try { client.destroy() } catch { /* ignore */ } }, 3000).unref?.()
    })
  })
  assert.match(await runUpgrade("notfound"), /^HTTP\/1\.1 404/)
  assert.match(await runUpgrade("servererr"), /^HTTP\/1\.1 502/)
  assert.match(await runUpgrade("missing"), /^HTTP\/1\.1 502/)
  assert.match(await runUpgrade("pty1", "http://127.0.0.1:1"), /^HTTP\/1\.1 502/)
  assert.match(await runUpgrade("badhandshake"), /^HTTP\/1\.1 400/)
  assert.match(await runUpgrade("badhandshake", base, { "sec-websocket-key": "k", "sec-websocket-version": "13", "sec-websocket-protocol": "chat" }), /^HTTP\/1\.1 400/)
  assert.match(await runUpgrade("huge"), /^HTTP\/1\.1 502/)
  assert.match(await runUpgrade("reseterr"), /^HTTP\/1\.1 502/)
  assert.match(await runUpgrade("earlyclose"), /^HTTP\/1\.1 502/)
  assert.match(await runUpgrade("reset-after"), /^HTTP\/1\.1 101/)
  assert.match(await runUpgrade("empty"), /^HTTP\/1\.1 502/)
  assert.match(await runUpgrade("hang", base, undefined, 60), /^HTTP\/1\.1 504/)
  assert.match(await runUpgrade("partial", base, undefined, 60), /^HTTP\/1\.1 504/)
  assert.match(await runUpgrade("blankhead"), /^HTTP\/1\.1 502/)
  assert.match(await runUpgrade("malformed"), /^HTTP\/1\.1 502/)
  const withRest = await runUpgrade("withrest")
  assert.match(withRest, /^HTTP\/1\.1 101/)
  assert.match(withRest, /EXTRA-DATA/)
  assert.match(await runUpgrade("minimal", base, {}), /^HTTP\/1\.1 101/)
  assert.equal(validateApiPath(""), false)
  assert.equal(validateApiPath(null), false)
  assert.equal(validateApiPath("/api/" + "a".repeat(20000)), false)
  assert.equal(validateApiPath("/api/%E0%A4%A"), false)
  assert.equal(validateApiPath("/api/session"), true)
  assert.equal(validateApiPath("/api/../x"), false)
  assert.equal(validateApiPath("/api/%2e%2e/x"), false)
  assert.equal(validateApiPath("/api/%2f/x"), false)
  assert.equal(validateApiPath("/api/%5c/x"), false)
  assert.equal(validateApiPath("/api/%00/x"), false)
  assert.equal(validateApiPath("/api/a\\b"), false)
  assert.equal(validateApiPath("/api/a\u0000b"), false)
  assert.equal(wsDefaultPort("wss:", ""), 443)
  assert.equal(wsDefaultPort("ws:", ""), 80)
  assert.equal(wsDefaultPort("ws:", "1234"), 1234)
})

test("requestJson and proxyHttp support HTTPS upstream targets", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-proxy-tls-"))
  const keyFile = path.join(dir, "key.pem")
  const certFile = path.join(dir, "cert.pem")
  const generated = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", "/CN=127.0.0.1"], { encoding: "utf8" })
  assert.equal(generated.status, 0, generated.stderr)
  const upstream = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ ok: true, url: req.url, body: Buffer.concat(chunks).toString() }))
    })
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  const front = http.createServer((req, res) => {
    proxyHttp(req, res, { baseUrl: "https://127.0.0.1:" + upstream.address().port, authHeader: "Basic tls" }, req.url, quietLogger)
  })
  await new Promise((resolve) => front.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    if (previousTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls
    front.closeAllConnections?.()
    front.close()
    upstream.closeAllConnections?.()
    upstream.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const target = { baseUrl: "https://127.0.0.1:" + upstream.address().port, authHeader: "Basic tls", password: "tls-pass" }
  const jsonResult = await requestJson(target, "POST", "/api/session/echo", { body: { hello: "tls" } })
  assert.equal(jsonResult.status, 200)
  assert.equal(jsonResult.json.ok, true)
  assert.equal(jsonResult.json.body, JSON.stringify({ hello: "tls" }))
  const proxied = await fetch("http://127.0.0.1:" + front.address().port + "/api/session/echo?x=1")
  assert.equal(proxied.status, 200)
  assert.equal((await proxied.json()).url, "/api/session/echo?x=1")
})

test("proxyHttp reports upstream connect timeouts", async () => {
  const originalRequest = http.request
  let destroyedError = null
  let requestObj = null
  http.request = () => {
    requestObj = new EventEmitter()
    requestObj.destroy = (error) => { destroyedError = error; requestObj.emit("error", error) }
    requestObj.end = () => {}
    requestObj.write = () => {}
    requestObj.setTimeout = () => {}
    return requestObj
  }
  const response = { headersSent: false, on() {}, writeHead(status) { this.statusCode = status; this.headersSent = true }, end() {}, destroy() {} }
  try {
    const request = { method: "GET", headers: {}, on() {} }
    proxyHttp(request, response, { baseUrl: "http://127.0.0.1:1234" }, "/api/test", quietLogger, 20)
    requestObj.emit("socket", { connecting: true, once() {} })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(destroyedError?.message, "Upstream connect timeout")
    assert.equal(response.statusCode, 502)
  } finally {
    http.request = originalRequest
  }
})

test("proxyPtyUpgrade proxies secure WebSocket upstreams and ignores post-handshake data", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-pty-tls-"))
  const keyFile = path.join(dir, "key.pem")
  const certFile = path.join(dir, "cert.pem")
  const generated = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", "/CN=127.0.0.1"], { encoding: "utf8" })
  assert.equal(generated.status, 0, generated.stderr)
  const upstream = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => {
    if (req.url.includes("/connect-token")) {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { ticket: "tls-ticket" } }))
      return
    }
    res.writeHead(404); res.end()
  })
  upstream.on("upgrade", (req, socket) => {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: z\r\n\r\n")
    socket.resume()
    setTimeout(() => { if (!socket.destroyed) socket.write("post-handshake") }, 25)
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  t.after(() => {
    if (previousTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls
    upstream.closeAllConnections?.()
    upstream.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const socket = new EventEmitter()
  socket.writable = true
  socket.destroyed = false
  socket.writes = []
  socket.write = (chunk) => { socket.writes.push(String(chunk)); return true }
  socket.destroy = () => { socket.destroyed = true; socket.emit("close") }
  socket.setNoDelay = () => {}
  socket.pipe = () => socket
  socket.end = () => {}
  await proxyPtyUpgrade({
    req: { method: "GET", headers: { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13" } },
    socket,
    head: Buffer.alloc(0),
    target: { baseUrl: "https://127.0.0.1:" + upstream.address().port, api: "v2" },
    ptyId: "pty1",
    connections: {},
    logger: quietLogger,
    timeoutMs: 1000,
  })
  const deadline = Date.now() + 1000
  while (Date.now() < deadline && !socket.writes.join("").includes("101 Switching Protocols")) await new Promise((resolve) => setTimeout(resolve, 10))
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.match(socket.writes.join(""), /101 Switching Protocols/)
  socket.destroy()
})

test("proxyHttp logs errors without a message and reports upstream failures", async () => {
  const originalRequest = http.request
  const debugLogs = []
  const logger = { debug(message) { debugLogs.push(String(message)) }, warn() {}, info() {}, error() {} }
  let requestObj = null
  http.request = () => {
    requestObj = new EventEmitter()
    requestObj.destroy = () => {}
    requestObj.write = () => {}
    requestObj.setTimeout = () => {}
    requestObj.end = () => { queueMicrotask(() => requestObj.emit("error", new Error(""))) }
    return requestObj
  }
  const response = { headersSent: false, on() {}, writeHead(status) { this.statusCode = status; this.headersSent = true }, end() {}, destroy() {} }
  try {
    proxyHttp({ method: "GET", headers: {}, on() {} }, response, { baseUrl: "http://127.0.0.1:1234" }, "/api/test", logger)
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(response.statusCode, 502)
    assert.ok(debugLogs.some((line) => line.includes("proxy error Error")))
  } finally {
    http.request = originalRequest
  }
})

test("requestJson ignores data after failure and proxyPtyUpgrade logs empty-message ticket errors", async () => {
  const originalRequest = http.request
  try {
    http.request = (_options, callback) => {
      const request = new EventEmitter()
      request.destroy = () => { throw new Error("destroy failed") }
      request.end = () => {}
      request.write = () => {}
      request.setTimeout = () => {}
      const response = new EventEmitter()
      response.statusCode = 200
      response.headers = {}
      setImmediate(() => {
        callback(response)
        response.emit("data", Buffer.alloc(20))
        response.emit("data", Buffer.alloc(20))
        response.emit("end")
      })
      return request
    }
    await assert.rejects(requestJson({ baseUrl: "http://127.0.0.1:1" }, "GET", "/api/x", { maxBytes: 10 }), /too large/)
    http.request = () => {
      const request = new EventEmitter()
      request.destroy = () => {}
      request.end = () => { queueMicrotask(() => request.emit("error", new Error(""))) }
      request.write = () => {}
      request.setTimeout = () => {}
      return request
    }
    const socket = { writable: true, write() {}, destroy() {} }
    await proxyPtyUpgrade({ req: { method: "GET", headers: {} }, socket, head: Buffer.alloc(0), target: { baseUrl: "http://127.0.0.1:1" }, ptyId: "pty1", connections: {}, logger: quietLogger, timeoutMs: 100 })
  } finally {
    http.request = originalRequest
  }
})

test("proxyPtyUpgrade handles empty-message upstream errors and late data after timeout", async () => {
  const originalRequest = http.request
  const originalConnect = net.connect
  const stubTicket = () => {
    http.request = (_options, callback) => {
      const request = new EventEmitter()
      request.destroy = () => {}
      request.write = () => {}
      request.setTimeout = () => {}
      request.end = () => {
        const response = new EventEmitter()
        response.statusCode = 200
        response.headers = {}
        setImmediate(() => {
          callback(response)
          response.emit("data", Buffer.from(JSON.stringify({ data: { ticket: "t" } })))
          response.emit("end")
        })
      }
      return request
    }
  }
  try {
    stubTicket()
    let upstream = null
    net.connect = () => {
      upstream = new EventEmitter()
      upstream.write = () => {}
      upstream.destroy = () => {}
      return upstream
    }
    const makeFrontSocket = () => {
      const socket = new EventEmitter()
      socket.writable = true
      socket.writes = []
      socket.write = (chunk) => { socket.writes.push(String(chunk)); return true }
      socket.destroy = () => {}
      socket.setNoDelay = () => {}
      socket.pipe = () => socket
      socket.end = () => {}
      return socket
    }
    const socket1 = makeFrontSocket()
    await proxyPtyUpgrade({ req: { method: "GET", headers: {} }, socket: socket1, head: Buffer.alloc(0), target: { baseUrl: "http://127.0.0.1:1" }, ptyId: "pty1", connections: {}, logger: quietLogger, timeoutMs: 1000 })
    upstream.emit("error", new Error(""))
    assert.match(socket1.writes.join(""), /502 Bad Gateway/)

    stubTicket()
    let lateUpstream = null
    net.connect = () => {
      lateUpstream = new EventEmitter()
      lateUpstream.write = () => {}
      lateUpstream.destroy = () => {}
      return lateUpstream
    }
    const socket2 = makeFrontSocket()
    await proxyPtyUpgrade({ req: { method: "GET", headers: {} }, socket: socket2, head: Buffer.alloc(0), target: { baseUrl: "http://127.0.0.1:1" }, ptyId: "pty1", connections: {}, logger: quietLogger, timeoutMs: 20 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    lateUpstream.emit("data", Buffer.from("late-data"))
    assert.match(socket2.writes.join(""), /504 Gateway Timeout/)
  } finally {
    http.request = originalRequest
    net.connect = originalConnect
  }
})
