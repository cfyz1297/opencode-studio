import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir, readJsonFile } from "../src/server/fsutil.mjs"
import { loadOrCreateMasterKey } from "../src/server/crypto-util.mjs"
import { ConnectionStore, normalizeServerUrl, probeServer } from "../src/server/connections.mjs"
import { createBackup, deleteBackup, listBackups, readBackup, restoreBackup } from "../src/server/backup.mjs"
import { DEFAULT_SETTINGS, loadSettings, mergeSettings, sanitizeSettingsPatch } from "../src/server/settings.mjs"
import { HttpError } from "../src/server/http-util.mjs"

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-store-"))
  const paths = createPaths(root)
  for (const dir of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.backupsDir]) ensureDir(dir, 0o700)
  const masterKey = loadOrCreateMasterKey(paths.masterKey)
  const engine = {
    status: () => ({ state: "stopped", baseUrl: null, version: null, pid: null, binaryPath: null, binarySource: null, lastError: null }),
    connection: () => null,
  }
  const logger = { info() {}, warn() {}, error() {}, debug() {} }
  return { root, paths, masterKey, engine, logger, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test("settings sanitization clamps ports, filters env and args", () => {
  const patch = sanitizeSettingsPatch({ engine: { port: 99999, env: { GOOD: "1", "BAD KEY": "x", LONG: "y".repeat(9000) }, extraArgs: ["ok", 5, "x".repeat(600)] }, host: { port: -4 }, lan: { port: 80 }, evil: true })
  assert.equal(patch.engine.port, 65535)
  assert.deepEqual(Object.keys(patch.engine.env), ["GOOD"])
  assert.equal(patch.host.port, 0)
  assert.equal(patch.lan.port, 1024)
  assert.equal("evil" in patch, false)
  const merged = mergeSettings(DEFAULT_SETTINGS, patch)
  assert.equal(merged.engine.env.GOOD, "1")
  assert.equal(merged.host.port, 0)
  const hardened = sanitizeSettingsPatch({
    engine: { hostname: "0.0.0.0", path: "/tmp/x", mode: "evil" },
    host: { publicUrl: "javascript:alert(1)" },
    updates: { repository: "../../evil/repo", channel: "latest", checkOnStart: true },
    bogus: { a: 1 },
  })
  assert.equal("bogus" in hardened, false)
  assert.equal("hostname" in hardened.engine, false)
  assert.equal("mode" in hardened.engine, false)
  assert.equal("publicUrl" in hardened.host, false)
  assert.equal("repository" in hardened.updates, false)
  assert.equal(hardened.updates.channel, "latest")
  assert.equal(sanitizeSettingsPatch({ engine: { hostname: "::1" }, updates: { repository: "anomalyco/opencode" } }).engine.hostname, "::1")
  assert.equal(sanitizeSettingsPatch({ host: { publicUrl: "https://studio.example.com/" } }).host.publicUrl, "https://studio.example.com")
})

test("loadSettings sanitizes invalid or hand-edited values from disk", () => {
  const ctx = setup()
  fs.writeFileSync(ctx.paths.settings, JSON.stringify({
    engine: { port: "not-a-number", autoStart: false, hostname: "0.0.0.0", env: { BAD_KEY: "x", "NO KEY": "y" } },
    host: { publicUrl: "javascript:alert(1)" },
    lan: { port: 80 },
    updates: { repository: "../../evil/repo" },
    evil: { injected: true },
  }))
  const loaded = loadSettings(ctx.paths)
  assert.equal(loaded.engine.port, 0)
  assert.equal(loaded.engine.autoStart, false)
  assert.equal(loaded.engine.hostname, "127.0.0.1")
  assert.equal(loaded.engine.env.BAD_KEY, "x")
  assert.equal("NO KEY" in loaded.engine.env, false)
  assert.equal(loaded.host.publicUrl, "")
  assert.equal(loaded.lan.port, 1024)
  assert.equal(loaded.updates.repository, "anomalyco/opencode")
  assert.equal("evil" in loaded, false)
  ctx.cleanup()
})

test("server URLs are validated against unsafe schemes and metadata targets", () => {
  assert.equal(normalizeServerUrl("https://example.com/"), "https://example.com")
  assert.equal(normalizeServerUrl("http://127.0.0.1:4096/api/"), "http://127.0.0.1:4096/api")
  assert.throws(() => normalizeServerUrl("ftp://example.com"), (error) => error.code === "invalid_url")
  assert.throws(() => normalizeServerUrl("http://user:pass@example.com"), (error) => error.code === "invalid_url")
  assert.throws(() => normalizeServerUrl("http://169.254.169.254/latest"), (error) => error.code === "blocked_target")
  assert.throws(() => normalizeServerUrl("http://metadata.google.internal"), (error) => error.code === "blocked_target")
  assert.throws(() => normalizeServerUrl("http://metadata.google.internal./"), (error) => error.code === "blocked_target")
  assert.throws(() => normalizeServerUrl("http://[fe80::1]/"), (error) => error.code === "blocked_target")
  assert.throws(() => normalizeServerUrl("http://[febf::1]/"), (error) => error.code === "blocked_target")
  assert.throws(() => normalizeServerUrl("http://[::ffff:169.254.169.254]/"), (error) => error.code === "blocked_target")
  assert.throws(() => normalizeServerUrl("http://[::ffff:100.100.100.200]/"), (error) => error.code === "blocked_target")
  assert.equal(normalizeServerUrl("http://[::1]:4096"), "http://[::1]:4096")
})

test("connection passwords are encrypted at rest, never returned and survive partial updates", async () => {
  const ctx = setup()
  const store = new ConnectionStore(ctx.paths, ctx.masterKey, ctx.engine, ctx.logger)
  assert.equal(store.localInfo().kind, "local")
  const added = await store.add({ name: "Laptop", url: "http://192.168.1.5:4096/", username: "opencode", password: "hunter2" })
  assert.equal(added.passwordSet, true)
  assert.equal("password" in added, false)
  assert.equal(store.list().length, 2)
  assert.equal(store.list()[0].id, "local")
  assert.ok(!fs.readFileSync(ctx.paths.connections, "utf8").includes("hunter2"))
  assert.equal(fs.statSync(ctx.paths.connections).mode & 0o777, 0o600)
  const resolved = store.resolve(added.id)
  assert.equal(resolved.baseUrl, "http://192.168.1.5:4096")
  assert.equal(Buffer.from(resolved.authHeader.split(" ")[1], "base64").toString(), "opencode:hunter2")
  await store.update(added.id, { name: "Laptop 2", password: "" })
  assert.equal(Buffer.from(store.resolve(added.id).authHeader.split(" ")[1], "base64").toString(), "opencode:hunter2")
  await store.update(added.id, { clearPassword: true })
  assert.equal(store.resolve(added.id).authHeader, null)
  assert.throws(() => store.resolve("local"), (error) => error instanceof HttpError && error.status === 503)
  assert.throws(() => store.resolve("missing"), (error) => error.status === 404)
  store.remove(added.id)
  assert.equal(store.list().length, 1)
  ctx.cleanup()
})

test("backups round-trip settings and encrypted connections and reject wrong passphrases", async () => {
  const ctx = setup()
  const store = new ConnectionStore(ctx.paths, ctx.masterKey, ctx.engine, ctx.logger)
  await store.add({ name: "Laptop", url: "http://192.168.1.5:4096", password: "secret-value" })
  const settings = mergeSettings(DEFAULT_SETTINGS, { engine: { path: "/opt/opencode", env: { API_TOKEN: "abc" } } })
  assert.throws(() => createBackup({ paths: ctx.paths, appVersion: "1.0.0", settings, connections: store, passphrase: "short" }), (error) => error.code === "weak_passphrase")
  const backup = createBackup({ paths: ctx.paths, appVersion: "1.0.0", settings, connections: store, passphrase: "correct horse battery" })
  const listed = listBackups(ctx.paths)
  assert.equal(listed.length, 1)
  const raw = fs.readFileSync(path.join(ctx.paths.backupsDir, backup.name), "utf8")
  assert.ok(!raw.includes("secret-value"))
  const { data } = readBackup(ctx.paths, backup.name)
  const second = createBackup({ paths: ctx.paths, appVersion: "1.0.0", settings, connections: store, passphrase: "correct horse battery" })
  assert.notEqual(second.name, backup.name)
  assert.equal(listBackups(ctx.paths).length, 2)
  assert.throws(() => restoreBackup({ paths: ctx.paths, data, passphrase: "wrong passphrase", apply() {} }), (error) => error.code === "bad_passphrase")
  let applied = null
  const result = restoreBackup({ paths: ctx.paths, data, passphrase: "correct horse battery", apply: (payload) => { applied = payload } })
  assert.equal(result.connections, 1)
  assert.equal(applied.settings.engine.path, "/opt/opencode")
  assert.equal(applied.connections[0].password, "secret-value")
  assert.throws(() => readBackup(ctx.paths, "../escape.ocs.json"), (error) => error.code === "invalid_name")
  deleteBackup(ctx.paths, backup.name)
  deleteBackup(ctx.paths, second.name)
  assert.equal(listBackups(ctx.paths).length, 0)
  ctx.cleanup()
})

test("probeServer classifies V2 and V1 JSON but not HTML fallbacks", async () => {
  const http = await import("node:http")
  const server = http.createServer((req, res) => {
    if (req.url === "/api/info") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ version: "2.6.6", urls: [] })); return }
    if (req.url === "/global/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ healthy: true, version: "1.18.3" })); return }
    res.writeHead(200, { "content-type": "text/html" }); res.end("<html>")
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const port = server.address().port
  const v2 = await probeServer({ url: "http://127.0.0.1:" + port })
  assert.equal(v2.api, "v2")
  assert.equal(v2.version, "2.6.6")
  // Only /global/health present -> V1
  const v1Server = http.createServer((req, res) => {
    if (req.url === "/global/health") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ healthy: true, version: "1.18.3" })); return }
    res.writeHead(200, { "content-type": "text/html" }); res.end("<html>")
  })
  await new Promise((resolve) => v1Server.listen(0, "127.0.0.1", resolve))
  const v1 = await probeServer({ url: "http://127.0.0.1:" + v1Server.address().port })
  assert.equal(v1.api, "v1")
  // HTML-only server must not be detected as an OpenCode API
  const htmlServer = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>") })
  await new Promise((resolve) => htmlServer.listen(0, "127.0.0.1", resolve))
  const html = await probeServer({ url: "http://127.0.0.1:" + htmlServer.address().port })
  assert.equal(html.api, null)
  assert.equal(html.error, "unreachable_or_not_opencode")
  // A server that sends an oversized probe response must be rejected without buffering it in full.
  const hugeServer = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ version: "2.6.6", urls: [], pad: "x".repeat(1_500_000) }))
  })
  await new Promise((resolve) => hugeServer.listen(0, "127.0.0.1", resolve))
  const huge = await probeServer({ url: "http://127.0.0.1:" + hugeServer.address().port })
  assert.equal(huge.api, null)
  assert.equal(huge.error, "unreachable")
  server.close(); v1Server.close(); htmlServer.close(); hugeServer.close()
})
