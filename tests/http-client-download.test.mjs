import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import https from "node:https"
import { spawnSync } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { DownloadError, downloadFile } from "../src/server/http-client.mjs"

test("downloadFile follows redirects, reports progress and cleans up failures", async (t) => {
  const payload = Buffer.from("download payload data")
  const server = http.createServer((req, res) => {
    if (req.url === "/ok") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": payload.length })
      res.end(payload)
    } else if (req.url === "/redirect") {
      res.writeHead(302, { location: "/ok" })
      res.end()
    } else if (req.url === "/loop") {
      res.writeHead(302, { location: "/loop" })
      res.end()
    } else if (req.url === "/declared-big") {
      res.writeHead(200, { "content-length": "50000" })
      res.end("x".repeat(50000))
    } else if (req.url === "/chunked-big") {
      res.writeHead(200, { "content-type": "application/octet-stream" })
      res.write("x".repeat(600))
      res.end("y".repeat(600))
    } else if (req.url === "/error") {
      res.writeHead(500)
      res.end("fail")
    } else if (req.url === "/big-chunk") {
      res.writeHead(200, { "content-type": "application/octet-stream" })
      res.write(Buffer.alloc(1024 * 1024, 7))
      res.end()
    } else if (req.url === "/aborted") {
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": "1000" })
      res.write("part")
      setTimeout(() => { try { req.socket.destroy() } catch { /* ignore */ } }, 20)
    } else if (req.url === "/redirect-ftp") {
      res.writeHead(302, { location: "ftp://example.test/file" })
      res.end()
    } else if (req.url === "/redirect-bad") {
      res.writeHead(302, { location: "http://[" })
      res.end()
    } else {
      // Hang without sending headers to exercise the socket timeout.
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const base = "http://127.0.0.1:" + server.address().port
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-download-"))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  const dest = path.join(dir, "file.bin")
  const progress = []
  const result = await downloadFile(base + "/redirect", dest, { maxBytes: 4096, timeoutMs: 2000, onProgress: (item) => progress.push(item) })
  assert.equal(result.size, payload.length)
  assert.equal(result.sha256, crypto.createHash("sha256").update(payload).digest("hex"))
  assert.ok(result.url.endsWith("/ok"))
  assert.deepEqual(fs.readFileSync(dest), payload)
  assert.equal(fs.statSync(dest).mode & 0o777, 0o600)
  assert.ok(progress.some((item) => item.received === payload.length))

  await assert.rejects(downloadFile(base + "/loop", path.join(dir, "loop"), { maxBytes: 4096, maxRedirects: 1 }), (error) => error instanceof DownloadError && error.code === "too_many_redirects")
  await assert.rejects(downloadFile("ftp://example.test/x", path.join(dir, "ftp")), (error) => error instanceof DownloadError && error.code === "invalid_url")
  await assert.rejects(downloadFile(base + "/error", path.join(dir, "error"), { maxBytes: 4096 }), (error) => error instanceof DownloadError && error.code === "http_error")

  const declared = path.join(dir, "declared")
  await assert.rejects(downloadFile(base + "/declared-big", declared, { maxBytes: 1024 }), (error) => error instanceof DownloadError && error.code === "too_large")
  assert.equal(fs.existsSync(declared), false)
  const chunked = path.join(dir, "chunked")
  await assert.rejects(downloadFile(base + "/chunked-big", chunked, { maxBytes: 1024 }), (error) => error instanceof DownloadError && error.code === "too_large")
  assert.equal(fs.existsSync(chunked), false)

  await assert.rejects(downloadFile(base + "/hang", path.join(dir, "hang"), { timeoutMs: 100 }), (error) => error instanceof DownloadError && error.code === "timeout")
  const bigChunk = path.join(dir, "big-chunk")
  const bigResult = await downloadFile(base + "/big-chunk", bigChunk, { maxBytes: 4 * 1024 * 1024, timeoutMs: 5000 })
  assert.equal(bigResult.size, 1024 * 1024)
  assert.equal(fs.statSync(bigChunk).size, 1024 * 1024)
  const aborted = path.join(dir, "aborted")
  await assert.rejects(downloadFile(base + "/aborted", aborted, { maxBytes: 4096, timeoutMs: 2000 }), (error) => error instanceof DownloadError && (error.code === "aborted" || error.code === "network"))
  assert.equal(fs.existsSync(aborted), false)
  const fileError = path.join(dir, "missing-dir", "file.bin")
  await assert.rejects(downloadFile(base + "/ok", fileError, { maxBytes: 4096, timeoutMs: 2000 }), (error) => error instanceof DownloadError && error.code === "file")
  await assert.rejects(downloadFile("http://[bad", path.join(dir, "bad-url"), { maxBytes: 4096 }), (error) => error instanceof DownloadError && error.code === "invalid_url")
  await assert.rejects(downloadFile(base + "/redirect-ftp", path.join(dir, "ftp-redirect"), { maxBytes: 4096 }), (error) => error instanceof DownloadError && error.code === "invalid_url")
  await assert.rejects(downloadFile(base + "/redirect-bad", path.join(dir, "bad-redirect"), { maxBytes: 4096 }), (error) => error instanceof DownloadError && error.code === "invalid_url")
  await assert.rejects(downloadFile("http://127.0.0.1:1/none", path.join(dir, "network-error"), { maxBytes: 4096, timeoutMs: 500 }), (error) => error instanceof DownloadError && error.code === "network")
})

test("downloadFile supports HTTPS and rejects HTTPS-to-HTTP downgrade redirects", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-download-tls-"))
  const keyFile = path.join(dir, "key.pem")
  const certFile = path.join(dir, "cert.pem")
  const generated = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "1", "-subj", "/CN=127.0.0.1"], { encoding: "utf8" })
  assert.equal(generated.status, 0, generated.stderr)
  const server = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) }, (req, res) => {
    if (req.url === "/ok") {
      res.writeHead(200, { "content-type": "application/octet-stream" })
      res.end("secure-data")
    } else if (req.url === "/downgrade") {
      res.writeHead(302, { location: "http://127.0.0.1:1/plain" })
      res.end()
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const previousTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  t.after(() => {
    if (previousTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previousTls
    server.closeAllConnections?.()
    server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const base = "https://127.0.0.1:" + server.address().port
  const destination = path.join(dir, "secure.bin")
  const result = await downloadFile(base + "/ok", destination, { maxBytes: 4096, timeoutMs: 5000 })
  assert.equal(fs.readFileSync(destination, "utf8"), "secure-data")
  assert.equal(result.size, 11)
  await assert.rejects(downloadFile(base + "/downgrade", path.join(dir, "downgrade.bin"), { maxBytes: 4096, timeoutMs: 5000 }), (error) => error instanceof DownloadError && error.code === "invalid_redirect")
  assert.equal(fs.existsSync(path.join(dir, "downgrade.bin")), false)
})
