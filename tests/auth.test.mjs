import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir } from "../src/server/fsutil.mjs"
import { AuthService, RateLimiter, SESSION_COOKIE } from "../src/server/auth.mjs"
import { HttpError } from "../src/server/http-util.mjs"

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-auth-"))
  const paths = createPaths(root)
  ensureDir(paths.root, 0o700)
  ensureDir(paths.logsDir, 0o700)
  const logger = { info() {}, warn() {}, error() {}, debug() {}, recent() { return [] } }
  return { root, paths, logger, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}
const req = (extra = {}) => ({ headers: {}, socket: { remoteAddress: "127.0.0.1" }, ...extra })

test("host token is persisted and accepted as bearer", () => {
  const ctx = setup()
  const auth = new AuthService(ctx.paths, ctx.logger)
  const again = new AuthService(ctx.paths, ctx.logger)
  assert.equal(auth.hostToken, again.hostToken)
  assert.equal(auth.authenticate(req({ headers: { authorization: "Bearer " + auth.hostToken } })).via, "bearer")
  assert.equal(auth.authenticate(req({ headers: { authorization: "Bearer wrong" } })).ok, false)
  assert.equal(fs.statSync(ctx.paths.hostToken).mode & 0o777, 0o600)
  ctx.cleanup()
})

test("login codes are single-use, grant a cookie session and revoke cleanly", () => {
  const ctx = setup()
  const auth = new AuthService(ctx.paths, ctx.logger)
  const code = auth.issueLoginCode()
  const { token } = auth.loginWithCode(code, req())
  const cookieReq = req({ headers: { cookie: SESSION_COOKIE + "=" + token } })
  const auth1 = auth.authenticate(cookieReq)
  assert.equal(auth1.ok, true)
  assert.equal(auth1.via, "cookie")
  assert.throws(() => auth.loginWithCode(code, req()), (error) => error instanceof HttpError && error.status === 401)
  auth.logout(cookieReq)
  assert.equal(auth.authenticate(cookieReq).ok, false)
  // sessions survive a restart because only their hashes are stored
  const code2 = auth.issueLoginCode()
  const second = auth.loginWithCode(code2, req())
  const restarted = new AuthService(ctx.paths, ctx.logger)
  assert.equal(restarted.authenticate(req({ headers: { cookie: SESSION_COOKIE + "=" + second.token } })).ok, true)
  assert.ok(!fs.readFileSync(ctx.paths.sessions, "utf8").includes(second.token))
  auth.issueLoginCode({ ttlMs: -1 })
  auth.issueLoginCode()
  assert.equal([...auth.codes.values()].some((entry) => entry.expiresAt <= Date.now()), false)
  ctx.cleanup()
})

test("pairing creates a revocable device and rate limits bad attempts", () => {
  const ctx = setup()
  const auth = new AuthService(ctx.paths, ctx.logger)
  const code = auth.createPairingCode({ deviceHint: "Phone" })
  assert.throws(() => auth.loginWithCode(code, req()), (error) => error instanceof HttpError && error.status === 401)
  const code2 = auth.createPairingCode({ deviceHint: "Phone" })
  const paired = auth.pairDevice(code2, req({ headers: { "user-agent": "TestBrowser" } }), { name: "My phone" })
  assert.equal(paired.device.name, "My phone")
  assert.equal(auth.listDevices().length, 1)
  const cookieReq = req({ headers: { cookie: SESSION_COOKIE + "=" + paired.token } })
  assert.equal(auth.authenticate(cookieReq).ok, true)
  auth.revokeDevice(paired.device.id)
  assert.equal(auth.authenticate(req({ headers: { cookie: SESSION_COOKIE + "=" + paired.token } })).ok, false)
  assert.equal(auth.listDevices().length, 0)
  // One earlier attempt already counted against the 12/minute login limit.
  for (let i = 0; i < 11; i++) assert.throws(() => auth.loginWithCode("bad-code-0000000000000000" + i, req()), (error) => error.status === 401)
  assert.throws(() => auth.loginWithCode("bad-code-0000000000000000000", req()), (error) => error.status === 429)
  const limiter = new RateLimiter({ windowMs: 1000, max: 2 })
  assert.equal(limiter.check("a").allowed, true)
  limiter.hit("a"); limiter.hit("a")
  assert.equal(limiter.check("a").allowed, false)
  ctx.cleanup()
})

test("expired sessions are pruned from memory and storage", async () => {
  const ctx = setup()
  const auth = new AuthService(ctx.paths, ctx.logger, { sessionTtlMs: 30 })
  const code = auth.issueLoginCode()
  auth.loginWithCode(code, req())
  assert.equal(auth.listSessions().length, 1)
  await new Promise((resolve) => setTimeout(resolve, 70))
  assert.equal(auth.listSessions().length, 0)
  assert.equal(JSON.parse(fs.readFileSync(ctx.paths.sessions, "utf8")).sessions.length, 0)
  ctx.cleanup()
})
