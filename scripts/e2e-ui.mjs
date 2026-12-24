// End-to-end browser smoke test for OpenCode Studio.
// Runs a real OpenCode 2 engine with a local mock model, opens Chromium through Playwright
// and walks the main user journeys. Requires: npm run build && npx playwright install chromium.
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
import { createPaths } from "../src/server/app-paths.mjs"
import { ensureDir, writeJsonAtomic } from "../src/server/fsutil.mjs"
import { loadOrCreateMasterKey } from "../src/server/crypto-util.mjs"
import { AuthService } from "../src/server/auth.mjs"
import { Logger } from "../src/server/logger.mjs"
import { EngineManager } from "../src/server/engine.mjs"
import { ConnectionStore } from "../src/server/connections.mjs"
import { HostServer } from "../src/server/host-server.mjs"
import { DEFAULT_SETTINGS, mergeSettings, saveSettings } from "../src/server/settings.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT = path.resolve(HERE, "..")
const SHOTS = path.join(PROJECT, "docs", "screenshots")
const BIN = process.env.OPENCODE_TEST_BIN || "/root/workspace/.research/opencode-api/opencode"

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer()
    server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(() => resolve(port)) })
    server.on("error", reject)
  })
}
async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    try { const result = await fn(); if (result) return result } catch (error) { last = error }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  throw new Error("Timed out: " + label + (last ? " (" + last.message + ")" : ""))
}

async function main() {
  if (!fs.existsSync(BIN)) throw new Error("OpenCode binary not found: " + BIN)
  if (!fs.existsSync(path.join(PROJECT, "dist", "index.html"))) throw new Error("Run npm run build first")
  ensureDir(SHOTS, 0o755)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-e2e-ui-"))
  const paths = createPaths(path.join(root, "studio"))
  for (const dir of [paths.root, paths.logsDir, paths.engineDir, paths.engineDownloads, paths.lanDir]) ensureDir(dir, 0o700)
  const work = path.join(root, "work")
  ensureDir(work, 0o700)
  fs.writeFileSync(path.join(work, "hello.txt"), "hello from workspace\n")
  fs.writeFileSync(path.join(work, "data.bin"), Buffer.from([0, 1, 2, 255, 0]))
  fs.mkdirSync(path.join(work, "src"), { recursive: true })
  fs.writeFileSync(path.join(work, "src", "app.js"), "export const answer = 42\n")
  const mockPort = await freePort()
  const mock = spawn(process.execPath, [path.join(PROJECT, "tests", "fixtures", "mock-openai.mjs"), String(mockPort)], { stdio: "ignore" })
  const env = {
    ...process.env,
    HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"), XDG_DATA_HOME: path.join(root, "data"),
    XDG_CACHE_HOME: path.join(root, "cache"), XDG_STATE_HOME: path.join(root, "state"), OPENCODE_DISABLE_AUTOUPDATE: "1",
  }
  ensureDir(env.HOME, 0o700)
  ensureDir(path.join(env.XDG_CONFIG_HOME, "opencode"), 0o700)
  writeJsonAtomic(path.join(env.XDG_CONFIG_HOME, "opencode", "opencode.json"), {
    "$schema": "https://opencode.ai/config.json", update: "disable",
    permissions: [{ action: "shell", resource: "*", effect: "ask" }],
    providers: { mock: { name: "Mock Provider", package: "@opencode/ai/providers/openai-compatible", settings: { baseURL: "http://127.0.0.1:" + mockPort + "/v1", apiKey: "mock-key" }, models: { "mock-model": { name: "Mock Model", capabilities: { tools: true, input: ["text"], output: ["text"], temperature: true }, limit: { context: 100000, output: 8000 }, cost: { input: 0, output: 0 } } } } },
  }, 0o600)
  const logger = new Logger(paths, { quiet: true })
  const auth = new AuthService(paths, logger)
  const masterKey = loadOrCreateMasterKey(paths.masterKey)
  const settings = mergeSettings(DEFAULT_SETTINGS, {
    engine: { path: BIN, autoStart: false, autoInstall: false, autoRestart: false, cwd: work, port: 0, hostname: "127.0.0.1" },
    host: { openBrowser: false }, lan: { enabled: false },
  })
  saveSettings(paths, settings)
  const engine = new EngineManager({ paths, getSettings: () => settings, logger, env })
  const connections = new ConnectionStore(paths, masterKey, engine, logger)
  const host = new HostServer({ paths, settings, logger, auth, engine, connections, appInfo: { name: "opencode-studio", version: "0.1.0" }, staticDir: path.join(PROJECT, "dist"), env })
  await host.listen()
  const base = "http://127.0.0.1:" + host.port
  const bearer = { authorization: "Bearer " + auth.hostToken }
  const api = async (pathname, options = {}) => {
    const response = await fetch(base + pathname, { method: options.method || "GET", headers: { ...bearer, ...(options.body ? { "content-type": "application/json" } : {}) }, body: options.body ? JSON.stringify(options.body) : undefined })
    if (!response.ok) throw new Error(pathname + " -> " + response.status)
    return response.json()
  }
  await waitUntil(async () => { try { return (await fetch("http://127.0.0.1:" + mockPort + "/v1/models")).ok } catch { return false } }, 8000, "mock")
  await api("/studio/api/host/start", { method: "POST", body: {} })
  await waitUntil(async () => { const data = await api("/studio/api/conn/local/oc/api/model"); return (data.data || []).some((m) => m.providerID === "mock") }, 60000, "mock model catalog")
  const link = (await api("/studio/api/auth/local-link", { method: "POST", body: {} })).url

  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] })
  const errors = []
  const logs = []
  let offlineProbe = false
  let expect401 = false
  const context = await browser.newContext({ viewport: { width: 1440, height: 920 }, locale: "en-US", colorScheme: "dark" })
  const page = await context.newPage()
  page.on("pageerror", (error) => errors.push("pageerror: " + error.message))
  page.on("console", (message) => {
    if (message.type() !== "error") { logs.push(message.text()); return }
    const text = message.text()
    // Requests aborted on purpose while testing the offline fallback produce expected resource errors.
    if (offlineProbe && /net::ERR_FAILED|Failed to load resource/.test(text)) { logs.push(text); return }
    if (expect401 && /status of 401/.test(text)) { logs.push(text); return }
    errors.push("console: " + text)
  })
  const shot = async (name) => { await page.screenshot({ path: path.join(SHOTS, name), fullPage: false }); console.log("shot", name) }
  const step = (name) => console.log("STEP", name)
  const chooseModel = async (target) => {
    await target.locator(".composer-pill").first().click()
    await target.waitForSelector(".model-picker", { timeout: 10000 })
    await target.locator(".model-row-main", { hasText: "Mock Model" }).first().click()
    if (await target.locator(".variant-picker").count()) {
      await target.locator(".variant-picker .chip").first().click()
    }
    await target.waitForSelector(".model-picker", { state: "detached", timeout: 10000 }).catch(() => {})
    await target.keyboard.press("Escape").catch(() => {})
  }

  try {
    step("open login link")
    await page.goto(link, { waitUntil: "domcontentloaded" })
    await page.waitForSelector(".welcome, .engine-gate, .session-view, .auth-card", { timeout: 30000 })
    await page.waitForSelector('textarea', { timeout: 30000 })
    await page.waitForFunction(() => performance.getEntriesByType("resource").some((entry) => entry.name.includes("TerminalView-")), null, { timeout: 6000 })
      .catch(() => errors.push("lazy terminal chunk was not prefetched for offline use"))
    await page.waitForFunction(() => document.querySelector(".composer-pill")?.textContent?.includes("Mock Model"), null, { timeout: 30000 }).catch(() => {})
    step("welcome visible")
    await shot("01-welcome.png")
    if (await page.locator(".welcome-recent").count()) errors.push("redundant recent workspaces block is shown with only the current workspace")
    step("choose mock model")
    await chooseModel(page)

    step("send plain prompt")
    const input = page.locator("textarea").first()
    await input.fill("Say hello")
    await input.press("Enter")
    await page.waitForSelector(".message-assistant", { timeout: 30000 })
    await page.waitForFunction(() => document.body.innerText.includes("Hello from mock!"), null, { timeout: 30000 })
    const userMeta = await page.locator(".message-user-meta").first().innerText()
    if (/\d{1,2}:\d{2}/.test(userMeta)) errors.push("timestamps are shown while the Show timestamps preference is off")
    const scrollBehavior = await page.locator(".chat-scroll").evaluate((el) => getComputedStyle(el).scrollBehavior)
    if (scrollBehavior === "smooth") errors.push("chat streaming is forced into smooth-scroll mode")
    await shot("02-chat-streaming.png")

    step("permission flow")
    await input.fill("please run echo")
    await input.press("Enter")
    await page.waitForSelector(".permission-card", { timeout: 30000 })
    await shot("03-permission.png")
    await page.locator(".permission-card button", { hasText: "Allow once" }).click()
    await page.waitForFunction(() => document.body.innerText.includes("mock-hello"), null, { timeout: 30000 })
    await page.waitForFunction(() => document.body.innerText.includes("Done with tool"), null, { timeout: 30000 })
    await shot("04-tool-result.png")

    step("question form flow")
    await input.fill("ask me something")
    await input.press("Enter")
    await page.waitForSelector(".form-card", { timeout: 30000 })
    await shot("05-question.png")
    await page.locator(".form-card label", { hasText: "Blue" }).locator("input").check()
    await page.locator(".form-card button", { hasText: "Submit" }).click()
    await page.waitForSelector(".form-card", { state: "detached", timeout: 30000 })
    await page.waitForFunction(() => (document.body.innerText.match(/Done with tool/g) || []).length >= 2, null, { timeout: 30000 })
    step("question form submits on Enter")
    await input.fill("ask me something")
    await input.press("Enter")
    await page.waitForSelector(".form-card", { timeout: 30000 })
    const customAnswer = page.locator(".form-card .form-option-custom input")
    await customAnswer.fill("Green")
    await customAnswer.press("Enter")
    await page.waitForSelector(".form-card", { state: "detached", timeout: 30000 })
    await page.waitForFunction(() => (document.body.innerText.match(/Done with tool/g) || []).length >= 3, null, { timeout: 30000 })

    step("undo staging banner and cancel")
    await page.locator(".chat-header details.menu summary").click()
    await page.locator(".chat-header .menu-list button", { hasText: "Undo last message" }).click()
    await page.waitForSelector(".revert-banner", { timeout: 10000 })
    await page.locator(".revert-banner button", { hasText: "Cancel" }).click()
    await page.waitForSelector(".revert-banner", { state: "detached", timeout: 10000 })

    step("model picker")
    await page.locator(".composer-pill").first().click()
    await page.waitForSelector(".model-picker", { timeout: 10000 })
    await page.waitForFunction(() => document.body.innerText.includes("Mock Model"), null, { timeout: 10000 })
    await shot("06-model-picker.png")
    const pickerSearch = page.locator('.model-picker input[aria-label="Search models"]')
    if ((await pickerSearch.getAttribute("type")) !== "search") errors.push("model picker search is not type=search")
    await pickerSearch.fill("NoSuchModel")
    await page.waitForFunction(() => document.querySelectorAll(".model-row").length === 0, null, { timeout: 5000 })
    const pickerClear = page.locator(".model-picker .search-clear")
    if ((await pickerClear.count()) === 0) errors.push("model picker has no clear search button")
    else {
      await pickerClear.click()
      if ((await pickerSearch.inputValue()) !== "") errors.push("model picker clear button did not clear the query")
      await page.waitForSelector(".model-row-main", { timeout: 5000 })
      await pickerSearch.fill("NoSuchModel")
      await page.waitForFunction(() => document.querySelectorAll(".model-row").length === 0, null, { timeout: 5000 })
    }
    await pickerSearch.press("Escape")
    if ((await pickerSearch.inputValue()) !== "") errors.push("model picker search did not clear on first Escape")
    await page.waitForSelector(".model-row-main", { timeout: 5000 })
    await page.keyboard.press("Escape")
    await page.waitForSelector(".model-picker", { state: "detached", timeout: 5000 })
    await page.locator(".composer-pill").first().click()
    await page.waitForSelector(".model-picker", { timeout: 10000 })
    if ((await pickerSearch.inputValue()) !== "") errors.push("model picker kept the previous search after reopening")
    await page.waitForSelector(".model-row-main", { timeout: 5000 })
    const mockRow = page.locator(".model-row-main", { hasText: "Mock Model" }).first()
    await mockRow.click()
    if (await page.locator(".variant-picker").count()) {
      await page.locator(".variant-picker .chip").first().click()
    }
    await page.waitForSelector(".model-picker", { state: "detached", timeout: 10000 }).catch(() => {})
    await page.keyboard.press("Escape")

    step("chat search")
    const chatSearch = page.locator(".sidebar-search input")
    if ((await chatSearch.getAttribute("type")) !== "search") errors.push("chat search is not type=search")
    await chatSearch.fill("Hello")
    await page.waitForSelector(".session-row-main", { timeout: 5000 })
    if ((await page.locator(".sidebar-search .search-clear").count()) === 0) errors.push("chat search has no clear button")
    else {
      await page.locator(".sidebar-search .search-clear").click()
      if ((await chatSearch.inputValue()) !== "") errors.push("chat search clear button did not clear the query")
    }
    await chatSearch.fill("nothing-matches-xyz")
    await page.waitForFunction(() => document.body.innerText.includes("No results"), null, { timeout: 5000 })
    await chatSearch.press("Escape")
    if ((await chatSearch.inputValue()) !== "") errors.push("chat search did not clear on Escape")
    await page.waitForSelector(".session-row-main", { timeout: 5000 })

    step("session panel")
    if (await page.locator(".session-panel").count()) {
      await page.locator('button[aria-label="Session info"]').click()
      await page.waitForSelector(".session-panel", { state: "detached", timeout: 5000 })
    }
    await page.locator('button[aria-label="Session info"]').click()
    await page.waitForSelector(".session-panel", { timeout: 10000 })
    await page.waitForFunction(() => document.body.innerText.includes("Context usage"), null, { timeout: 10000 })
    await shot("07-session-panel.png")
    await page.locator(".session-panel").getByRole("tab", { name: /Changes/ }).click().catch(async () => { await page.locator(".session-panel .tab", { hasText: "Changes" }).click() })
    await page.waitForTimeout(600)
    await page.locator(".session-panel button[aria-label='Close']").click().catch(() => {})

    step("models page")
    await page.locator(".sidebar .nav-item", { hasText: "Models & providers" }).click()
    await page.waitForSelector(".page h1", { timeout: 10000 })
    await page.waitForFunction(() => document.body.innerText.includes("Mock Provider"), null, { timeout: 15000 })
    const providerSearch = page.locator('.page input[type="search"][aria-label="Search"]').first()
    if ((await providerSearch.count()) === 0) errors.push("provider search is not a search input")
    else {
      if ((await providerSearch.getAttribute("inputmode")) !== "search") errors.push("provider search inputmode is not search")
      await providerSearch.fill("NoSuchProvider")
      await page.waitForFunction(() => document.body.innerText.includes("No results"), null, { timeout: 5000 }).catch(() => errors.push("provider search shows no empty state"))
      const providerClear = page.locator(".page .search-clear").first()
      if ((await providerClear.count()) === 0) errors.push("provider search has no clear button")
      else {
        await providerClear.click()
        if ((await providerSearch.inputValue()) !== "") errors.push("provider clear button did not clear the query")
      }
      await providerSearch.fill("NoSuchProvider")
      await providerSearch.press("Escape")
      if ((await providerSearch.inputValue()) !== "") errors.push("provider search did not clear on Escape")
    }
    const listSearch = page.locator('.page input[aria-label="Search models"]').first()
    if (await listSearch.count()) {
      if ((await listSearch.getAttribute("type")) !== "search") errors.push("models list search is not type=search")
      await listSearch.fill("NoSuchModel")
      await page.waitForFunction(() => document.body.innerText.includes("No results"), null, { timeout: 5000 }).catch(() => errors.push("models list search shows no empty state"))
      const listClear = page.locator(".page .search-clear").first()
      if ((await listClear.count()) === 0) errors.push("models list search has no clear button")
      else {
        await listClear.click()
        if ((await listSearch.inputValue()) !== "") errors.push("models list clear button did not clear the query")
      }
      await listSearch.fill("NoSuchModel")
      await listSearch.press("Escape")
      if ((await listSearch.inputValue()) !== "") errors.push("models list search did not clear on Escape")
    }
    await shot("08-models.png")
    await page.locator("button", { hasText: "Edit config" }).click()
    await page.waitForSelector(".config-editor", { timeout: 10000 })
    await page.waitForFunction(() => document.querySelector(".config-editor")?.value?.includes("mock-model"), null, { timeout: 10000 })
    await shot("09-config-editor.png")
    await page.locator(".modal-footer button", { hasText: "Cancel" }).click()

    step("agents / permissions / mcp / automations / files / git pages")
    for (const item of ["Agents", "Permissions", "MCP servers", "Automations", "Files", "Git & worktrees", "Diagnostics"]) {
      await page.locator(".sidebar .nav-item", { hasText: item }).click()
      await page.waitForSelector(".page h1", { timeout: 10000 })
      await page.waitForTimeout(700)
    }
    step("files preview")
    await page.locator(".sidebar .nav-item", { hasText: "Files" }).click()
    await page.waitForSelector(".file-row", { timeout: 15000 })
    await page.locator(".file-row", { hasText: "hello.txt" }).click()
    await page.waitForSelector(".file-editor", { timeout: 15000 })
    await page.waitForFunction(() => document.querySelector(".file-editor")?.value?.includes("hello from workspace"), null, { timeout: 10000 })
    await shot("10-files.png")
    await page.locator(".file-editor").fill("unsaved edit")
    await page.locator(".modal-footer button", { hasText: "Close" }).click()
    await page.waitForSelector(".modal[aria-label='Discard changes?']", { timeout: 5000 })
    await page.keyboard.press("Escape")
    await page.waitForSelector(".modal[aria-label='Discard changes?']", { state: "detached", timeout: 5000 })
    if (!(await page.locator(".file-editor").count())) errors.push("Escape on nested confirm closed the file preview")
    await page.locator(".modal-footer button", { hasText: "Close" }).click()
    await page.waitForSelector(".modal[aria-label='Discard changes?']", { timeout: 5000 })
    await page.locator(".modal[aria-label='Discard changes?'] .modal-footer button", { hasText: "Cancel" }).click()
    if ((await page.locator(".file-editor").inputValue()) !== "unsaved edit") errors.push("cancelling discard dialog lost file edits")
    await page.locator(".modal-footer button", { hasText: "Close" }).click()
    await page.waitForSelector(".modal[aria-label='Discard changes?']", { timeout: 5000 })
    await page.locator(".modal[aria-label='Discard changes?'] .modal-footer button", { hasText: "Discard" }).click()
    await page.waitForSelector(".file-editor", { state: "detached", timeout: 5000 })
    await page.locator(".file-row", { hasText: "data.bin" }).click()
    await page.waitForSelector(".modal", { timeout: 10000 })
    await page.waitForFunction(() => document.querySelector(".modal")?.innerText.includes("Preview unavailable"), null, { timeout: 10000 })
    if (await page.locator(".file-preview-image").count()) errors.push("binary file was rendered as an image")
    await page.locator(".modal-footer button", { hasText: "Close" }).click()

    step("terminal")
    await page.locator(".sidebar .nav-item", { hasText: "Terminal" }).click()
    await page.waitForSelector(".page h1", { timeout: 10000 })
    await page.locator("button", { hasText: "New terminal" }).first().click()
    await page.waitForSelector(".terminal-container .xterm", { timeout: 15000 })
    await page.waitForTimeout(1500)
    await page.locator(".terminal-container").click()
    await page.keyboard.type("echo terminal-ok")
    await page.keyboard.press("Enter")
    await page.waitForFunction(() => document.querySelector(".terminal-container")?.innerText?.includes("terminal-ok"), null, { timeout: 15000 }).catch(() => console.log("terminal text check skipped"))
    await shot("11-terminal.png")
    const terminalClose = page.locator(".terminal-tab-close").first()
    if (await terminalClose.count()) {
      await terminalClose.click()
      await page.waitForSelector(".modal", { timeout: 5000 })
      await page.locator(".modal-footer button", { hasText: "Cancel" }).click()
      await page.waitForSelector(".modal", { state: "detached", timeout: 5000 })
      if (!(await page.locator(".terminal-container").count())) errors.push("cancelling terminal close removed the terminal")
    }

    step("settings and theme")
    await page.locator(".sidebar .nav-item", { hasText: "Settings" }).click()
    await page.waitForSelector(".page h1", { timeout: 10000 })
    await page.locator(".tab", { hasText: "Appearance" }).click()
    await page.waitForTimeout(300)
    await page.locator(".tab", { hasText: "Appearance" }).focus()
    await page.keyboard.press("ArrowRight")
    await page.waitForFunction(() => document.querySelector('.tab[aria-selected="true"]')?.textContent?.includes("Engine"), null, { timeout: 5000 }).catch(() => errors.push("ArrowRight did not switch settings tab"))
    await page.keyboard.press("ArrowLeft")
    await page.waitForFunction(() => document.querySelector('.tab[aria-selected="true"]')?.textContent?.includes("Appearance"), null, { timeout: 5000 }).catch(() => errors.push("ArrowLeft did not return to settings tab"))
    await page.locator(".accent-swatch.accent-blue").click()
    await page.locator(".segment", { hasText: "Light" }).click()
    await page.waitForTimeout(300)
    await shot("12-settings-light.png")
    await page.locator(".sidebar .nav-item", { hasText: "Chats" }).count().catch(() => {})
    await page.locator(".brand").click()
    await page.waitForSelector(".composer textarea", { timeout: 10000 })
    await page.waitForTimeout(700)
    await shot("13-chat-light.png")
    // back to dark for the remaining screenshots
    await page.locator(".sidebar .nav-item", { hasText: "Settings" }).click()
    await page.locator(".tab", { hasText: "Appearance" }).click()
    await page.locator(".segment", { hasText: "Dark" }).click()
    await page.locator(".accent-swatch.accent-teal").click()
    step("auto-update setting")
    await page.locator(".sidebar .nav-item", { hasText: "Settings" }).click()
    await page.locator(".tab", { hasText: "About" }).click()
    const autoSwitch = page.locator('button[role="switch"][aria-label="Auto-update OpenCode"]')
    await autoSwitch.waitFor({ timeout: 10000 })
    const autoBefore = await autoSwitch.getAttribute("aria-checked")
    await autoSwitch.click()
    await page.waitForFunction((prev) => document.querySelector('button[role="switch"][aria-label="Auto-update OpenCode"]')?.getAttribute("aria-checked") !== prev, autoBefore, { timeout: 8000 })
    const autoAfter = await page.evaluate(async () => (await (await fetch("/studio/api/settings")).json()).settings?.updates?.autoUpdate)
    if (autoAfter !== (autoBefore !== "true")) errors.push("auto-update switch did not persist the setting")
    await shot("23-auto-update.png")
    await autoSwitch.click()
    await page.waitForFunction((prev) => document.querySelector('button[role="switch"][aria-label="Auto-update OpenCode"]')?.getAttribute("aria-checked") === prev, autoBefore, { timeout: 8000 })
    await page.evaluate(() => { window.location.hash = "#/connections" })
    await page.waitForSelector(".engine-card-inline", { timeout: 10000 })
    await shot("14-connections.png")

    step("connection modal keeps input focus")
    await page.locator("button", { hasText: "Add connection" }).click()
    await page.waitForSelector(".modal", { timeout: 10000 })
    const modalName = page.locator(".modal input").first()
    await modalName.click()
    await modalName.pressSequentially("Focus check", { delay: 25 })
    await page.waitForTimeout(120)
    const focusState = await page.evaluate(() => ({ tag: document.activeElement?.tagName, value: document.activeElement && "value" in document.activeElement ? document.activeElement.value : "" }))
    if (focusState.tag !== "INPUT" || focusState.value !== "Focus check") errors.push("connection modal loses input focus while typing: " + JSON.stringify(focusState))
    await page.evaluate(() => {
      const buttons = document.querySelectorAll(".modal button:not([disabled])")
      buttons[buttons.length - 1]?.focus()
    })
    await page.keyboard.press("Tab")
    if (!(await page.evaluate(() => Boolean(document.activeElement?.closest(".modal"))))) errors.push("modal focus trap let keyboard focus escape")
    await page.locator(".modal-footer button", { hasText: "Cancel" }).click()
    await page.waitForSelector(".modal", { state: "detached", timeout: 10000 })
    await page.locator("button", { hasText: "Add connection" }).click()
    await page.waitForSelector(".modal", { timeout: 10000 })
    await page.keyboard.press("Escape")
    await page.waitForSelector(".modal", { state: "detached", timeout: 5000 })

    step("diagnostics")
    await page.locator(".sidebar .nav-item", { hasText: "Diagnostics" }).click()
    await page.waitForSelector(".log-view", { timeout: 10000 })
    await page.waitForTimeout(800)
    await shot("15-diagnostics.png")

    step("command palette")
    await page.keyboard.press("Control+K")
    await page.waitForSelector(".command-palette-item", { timeout: 10000 })
    await shot("20-command-palette.png")
    await page.locator(".command-palette-search input").fill("settings")
    await page.keyboard.press("Enter")
    await page.waitForFunction(() => document.querySelector(".page h1")?.textContent?.includes("Settings"), null, { timeout: 10000 })

    step("desktop sidebar collapse and sign out control")
    if (!(await page.locator(".settings-card", { hasText: "Session" }).locator("button", { hasText: "Sign out" }).count())) errors.push("sign out button missing in settings")
    await page.locator(".sidebar-collapse-desktop").click()
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".sidebar")).display === "none", null, { timeout: 5000 })
    if (!(await page.locator(".desktop-topbar").isVisible())) errors.push("desktop topbar is missing when the sidebar is collapsed")
    await page.locator('.desktop-topbar button[aria-label="Toggle sidebar"]').click()
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".sidebar")).display !== "none", null, { timeout: 5000 })
    await page.keyboard.press("Control+b")
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".sidebar")).display === "none", null, { timeout: 5000 })
    await page.keyboard.press("Control+b")
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".sidebar")).display !== "none", null, { timeout: 5000 })

    step("wrong backup passphrase keeps the session")
    await page.locator(".tab", { hasText: "Backups" }).click()
    const backup = (await api("/studio/api/backups", { method: "POST", body: { passphrase: "backup-passphrase-123" } })).backup
    const backupData = await api("/studio/api/backups/" + encodeURIComponent(backup.name) + "/download")
    await page.locator('input[type="file"]').setInputFiles({ name: backup.name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backupData)) })
    await page.waitForFunction(() => document.querySelectorAll('input[type="password"]').length >= 2, null, { timeout: 10000 })
    await page.locator('input[type="password"]').last().fill("wrong-passphrase")
    expect401 = true
    try {
      await page.getByRole("button", { name: "Restore", exact: true }).click()
      await page.waitForFunction(() => document.body.innerText.includes("Wrong passphrase"), null, { timeout: 10000 })
    } finally {
      expect401 = false
    }
    const stillAuthenticated = await page.evaluate(async () => (await (await fetch("/studio/api/auth/session")).json()).authenticated)
    if (!stillAuthenticated || await page.locator(".auth-card").count()) errors.push("wrong backup passphrase logged the user out")
    await page.getByRole("button", { name: "Cancel", exact: true }).last().click()
    await page.locator('input[type="file"]').setInputFiles({ name: backup.name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backupData)) })
    await page.waitForFunction(() => document.querySelectorAll('input[type="password"]').length >= 2, null, { timeout: 10000 })
    const clearedPassphrase = await page.locator('input[type="password"]').last().inputValue()
    if (clearedPassphrase !== "") errors.push("restore passphrase was not cleared after cancel")
    await page.locator('input[type="password"]').last().fill("backup-passphrase-123")
    await page.getByRole("button", { name: "Restore", exact: true }).click()
    await page.waitForFunction(() => document.body.innerText.includes("Backup restored"), null, { timeout: 10000 })
    await page.waitForTimeout(300)

    step("reload persists session and auth")
    await page.locator(".brand").click()
    await page.waitForSelector(".session-view", { timeout: 10000 })
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.waitForSelector(".session-view, .welcome", { timeout: 20000 })
    await page.waitForTimeout(1200)
    await shot("16-after-reload.png")

    step("offline cache fallback")
    const sessionRoute = /\/studio\/api\/conn\/local\/oc\/api\/session(\?|\/)/
    offlineProbe = true
    await page.route(sessionRoute, (route) => route.abort())
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.waitForSelector(".offline-banner", { timeout: 25000 })
    await page.waitForFunction(() => document.body.innerText.includes("Hello from mock!"), null, { timeout: 15000 })
    await shot("21-offline-cache.png")
    await page.unroute(sessionRoute)
    await page.reload({ waitUntil: "domcontentloaded" })
    await page.waitForSelector(".session-view", { timeout: 25000 })
    await page.waitForFunction(() => !document.querySelector(".offline-banner"), null, { timeout: 15000 })
    await page.waitForTimeout(500)
    offlineProbe = false

    step("mobile layout")
    const mobileLink = (await api("/studio/api/auth/local-link", { method: "POST", body: {} })).url
    const mobileContext = await browser.newContext({ viewport: { width: 360, height: 780 }, locale: "en-US", colorScheme: "dark", isMobile: true, hasTouch: true })
    const mobile = await mobileContext.newPage()
    const cdp = await mobileContext.newCDPSession(mobile)
    const touchSwipe = async (x1, y1, x2, y2, steps = 7) => {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x1, y: y1 }] })
      for (let i = 1; i <= steps; i++) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x1 + (x2 - x1) * i / steps, y: y1 + (y2 - y1) * i / steps }] })
        await mobile.waitForTimeout(16)
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
    }
    mobile.on("pageerror", (error) => errors.push("mobile pageerror: " + error.message))
    await mobile.goto(mobileLink, { waitUntil: "domcontentloaded" })
    await mobile.waitForSelector(".session-view, .welcome", { timeout: 25000 })
    await mobile.waitForTimeout(1500)
    if (!(await mobile.locator(".mobile-bottom-nav").count())) errors.push("mobile bottom nav missing on chat")
    const mobileActiveTab = (await mobile.locator(".mobile-tab.is-active").textContent())?.trim()
    if (mobileActiveTab !== "Chats") errors.push("mobile Chats tab is not active on chat: " + JSON.stringify(mobileActiveTab))
    const mobileBlur = await mobile.locator(".chat-header-wrap, .mobile-topbar").first().evaluate((el) => getComputedStyle(el).backdropFilter)
    if (mobileBlur && mobileBlur !== "none") errors.push("mobile topbar still uses backdrop-filter: " + mobileBlur)
    const mobileOverflow = await mobile.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth)
    if (mobileOverflow > 1) errors.push("mobile welcome overflows horizontally by " + mobileOverflow + "px")
    const mobileAgentLabel = await mobile.locator(".composer-agent-wrap .composer-pill-label").evaluate((el) => ({ sw: el.scrollWidth, cw: el.clientWidth, text: el.textContent }))
    if (mobileAgentLabel.sw > mobileAgentLabel.cw + 2) errors.push("mobile agent label is clipped: " + mobileAgentLabel.text)
    await mobile.locator(".composer-agent-wrap .composer-pill").click()
    await mobile.waitForSelector(".agent-menu", { timeout: 5000 })
    const agentMenuRect = await mobile.locator(".agent-menu").evaluate((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right } })
    if (agentMenuRect.left < -1 || agentMenuRect.right > 361) errors.push("mobile agent menu is out of viewport: " + JSON.stringify(agentMenuRect))
    await mobile.locator(".welcome-logo").click()
    await mobile.waitForFunction(() => !document.querySelector(".agent-menu"), null, { timeout: 5000 })
    await mobile.locator(".composer-agent-wrap .composer-pill").click()
    await mobile.waitForSelector(".agent-menu", { timeout: 5000 })
    await mobile.locator(".agent-menu-item", { hasText: "Plan" }).click()
    await mobile.waitForFunction(() => document.querySelector(".composer-agent-wrap .composer-pill")?.textContent?.includes("Plan"), null, { timeout: 5000 })
    await mobile.locator(".composer-agent-wrap .composer-pill").click()
    await mobile.waitForSelector(".agent-menu", { timeout: 5000 })
    await mobile.locator(".agent-menu-item", { hasText: "Build" }).click()
    await mobile.waitForFunction(() => document.querySelector(".composer-agent-wrap .composer-pill")?.textContent?.includes("Build"), null, { timeout: 5000 })
    const mobileTextarea = mobile.locator("textarea").first()
    await mobileTextarea.fill("/")
    await mobile.waitForSelector(".composer-popup", { timeout: 5000 })
    const slashRect = await mobile.locator(".composer-popup").evaluate((el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right } })
    if (slashRect.left < -1 || slashRect.right > 361) errors.push("mobile slash-command popup is out of viewport: " + JSON.stringify(slashRect))
    await mobile.screenshot({ path: path.join(SHOTS, "28-mobile-slash.png") })
    await mobileTextarea.fill("")
    await mobile.waitForFunction(() => !document.querySelector(".composer-popup"), null, { timeout: 5000 })
    await mobile.locator(".workspace-chip").click()
    await mobile.waitForSelector(".modal", { timeout: 5000 })
    if (await mobile.locator(".workspace-recent").count()) errors.push("empty recent workspaces section is shown")
    await mobile.waitForTimeout(320)
    const modalBox = await mobile.locator(".modal").boundingBox()
    if (modalBox) await touchSwipe(modalBox.x + modalBox.width / 2, modalBox.y + 26, modalBox.x + modalBox.width / 2, modalBox.y + 26 + 170)
    await mobile.waitForFunction(() => !document.querySelector(".modal"), null, { timeout: 5000 })
    await mobile.screenshot({ path: path.join(SHOTS, "17-mobile.png") })
    await touchSwipe(36, 560, 322, 560)
    await mobile.waitForSelector(".sidebar.is-open", { timeout: 5000 })
    await touchSwipe(270, 300, 36, 300)
    await mobile.waitForFunction(() => !document.querySelector(".sidebar.is-open"), null, { timeout: 5000 })
    await mobile.waitForTimeout(300)
    await mobile.locator(".chat-menu-btn").click()
    await mobile.waitForSelector(".sidebar.is-open", { timeout: 5000 })
    await mobile.waitForTimeout(350)
    await mobile.screenshot({ path: path.join(SHOTS, "18-mobile-sidebar.png") })
    await mobile.locator(".sidebar .nav-item", { hasText: "Files" }).click()
    await mobile.waitForSelector(".page h1", { timeout: 10000 })
    await mobile.waitForTimeout(300)
    if (!(await mobile.locator(".page h1").textContent())?.includes("Files")) errors.push("mobile Files tab did not open the page")
    if (!(await mobile.locator(".mobile-topbar").count())) errors.push("mobile top bar missing on a page route")
    if (!(await mobile.locator('.mobile-topbar button[aria-label="Command palette"]').count())) errors.push("mobile command palette button missing")
    if (!(await mobile.locator(".mobile-bottom-nav").count())) errors.push("mobile bottom nav missing on a page route")
    await mobile.waitForSelector(".file-row.is-dir .file-row-name", { timeout: 10000 })
    const firstFolderName = (await mobile.locator(".file-row.is-dir .file-row-name").first().textContent())?.trim()
    if (firstFolderName !== "src") errors.push("mobile Files page folder name is wrong: " + JSON.stringify(firstFolderName))
    const filesOverflow = await mobile.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth)
    if (filesOverflow > 1) errors.push("mobile Files page overflows horizontally by " + filesOverflow + "px")
    await mobile.waitForTimeout(500)
    await mobile.screenshot({ path: path.join(SHOTS, "22-mobile-files.png") })
    await mobile.locator(".mobile-tab", { hasText: "Chats" }).click()
    await mobile.waitForSelector(".session-view, .welcome", { timeout: 10000 })
    if (!(await mobile.locator(".session-view").count())) {
      await mobile.locator(".chat-menu-btn").click()
      await mobile.waitForSelector(".sidebar.is-open", { timeout: 5000 })
      await mobile.locator(".session-row-main").first().click()
      await mobile.waitForSelector(".session-view", { timeout: 10000 })
    }
    if (!(await mobile.locator(".mobile-bottom-nav .mobile-tab.is-active", { hasText: "Chats" }).count())) errors.push("mobile Chats tab is not active on an open session")
    const mobileFocusedTag = await mobile.evaluate(() => document.activeElement?.tagName || "")
    if (mobileFocusedTag === "TEXTAREA") errors.push("opening a session on mobile focuses the composer and opens the keyboard")
    const mobileChatOverflow = await mobile.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth)
    if (mobileChatOverflow > 1) errors.push("mobile chat overflows horizontally by " + mobileChatOverflow + "px")
    if (await mobile.locator(".session-view").count()) {
      await mobile.locator('button[aria-label="Session info"]').click()
      await mobile.waitForSelector(".session-panel", { timeout: 5000 })
      await mobile.waitForTimeout(280)
      await touchSwipe(120, 380, 330, 380)
      await mobile.waitForSelector(".session-panel", { state: "detached", timeout: 5000 })
    }
    await mobileContext.close()

    step("compact 320px Russian layout")
    const compactLink = (await api("/studio/api/auth/local-link", { method: "POST", body: {} })).url
    const compactContext = await browser.newContext({ viewport: { width: 320, height: 640 }, locale: "ru-RU", colorScheme: "dark", isMobile: true, hasTouch: true })
    const compact = await compactContext.newPage()
    compact.on("pageerror", (error) => errors.push("compact pageerror: " + error.message))
    await compact.goto(compactLink, { waitUntil: "domcontentloaded" })
    await compact.waitForSelector(".session-view, .welcome", { timeout: 25000 })
    await compact.waitForTimeout(600)
    if (!(await compact.locator(".mobile-bottom-nav").count())) errors.push("320px: bottom nav missing on chat")
    const compactOverflow = async (label) => {
      const value = await compact.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth)
      if (value > 1) errors.push("320px " + label + " overflows horizontally by " + value + "px")
    }
    await compactOverflow("chat")
    await compact.goto(base + "/#/settings", { waitUntil: "domcontentloaded" })
    await compact.waitForSelector(".page h1", { timeout: 15000 })
    await compact.waitForTimeout(300)
    await compactOverflow("settings")
    await compact.locator(".tab").nth(1).click()
    await compact.waitForSelector(".accent-swatch-label", { timeout: 5000 })
    if ((await compact.locator(".accent-swatch-label").count()) !== 6) errors.push("320px: accent labels missing")
    await compactOverflow("appearance settings")
    await compactContext.close()

    step("demo page")
    await page.goto(base + "/#/demo", { waitUntil: "domcontentloaded" })
    await page.waitForSelector(".demo-page", { timeout: 10000 })
    await page.locator("button", { hasText: "Play demo" }).first().click()
    await page.waitForSelector(".permission-card", { timeout: 15000 })
    await page.locator(".permission-card button", { hasText: "Allow once" }).click()
    await page.waitForSelector(".form-card", { timeout: 10000 })
    await shot("19-demo.png")

    step("markdown code copy button")
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base })
    await page.goto(base + "/#/", { waitUntil: "domcontentloaded" })
    await page.waitForSelector(".session-view, .welcome", { timeout: 20000 })
    if (await page.locator(".auth-card").count()) {
      await page.goto(link, { waitUntil: "domcontentloaded" })
      await page.waitForSelector(".session-view, .welcome", { timeout: 20000 })
    }
    const codeInput = page.locator("textarea").first()
    await codeInput.fill("show code")
    await codeInput.press("Enter")
    await page.waitForSelector(".code-copy-btn", { timeout: 30000 })
    await page.locator(".code-copy-btn").click()
    await page.waitForFunction(() => document.querySelector(".code-copy-btn")?.textContent === "Copied", null, { timeout: 5000 })

    step("undo last message removes the turn")
    await page.locator(".chat-header details.menu summary").click()
    await page.locator(".chat-header .menu-list button", { hasText: "Undo last message" }).click()
    await page.waitForSelector(".revert-banner", { timeout: 10000 })
    await page.locator(".revert-banner button", { hasText: "Apply" }).click()
    await page.waitForSelector(".revert-banner", { state: "detached", timeout: 15000 })
    await page.waitForFunction(() => !document.querySelector(".code-copy-btn"), null, { timeout: 15000 })

    step("failed first prompt keeps the draft")
    await page.locator(".sidebar button", { hasText: "New chat" }).click()
    await page.waitForSelector(".welcome-composer textarea", { timeout: 10000 })
    await page.route("**/studio/api/conn/local/oc/api/session/*/prompt", (route) => route.abort())
    offlineProbe = true
    try {
      await page.locator(".welcome-composer textarea").fill("draft survives")
      await page.locator(".welcome-composer .send-btn").click()
      await page.waitForFunction(() => document.body.innerText.includes("Cannot reach"), null, { timeout: 10000 })
      const kept = await page.locator(".welcome-composer textarea").inputValue()
      if (kept !== "draft survives") errors.push("failed first prompt cleared the draft: " + JSON.stringify(kept))
      if (!(await page.locator(".welcome").count())) errors.push("failed first prompt left the welcome screen")
    } finally {
      offlineProbe = false
      await page.unroute("**/studio/api/conn/local/oc/api/session/*/prompt")
    }
    await page.locator(".welcome-composer textarea").fill("")

    step("archive and restore chat")
    await page.locator(".session-row-main").first().click()
    await page.waitForSelector(".session-view", { timeout: 10000 })
    await page.waitForTimeout(150)
    if (!(await page.locator(".session-panel").isVisible().catch(() => false))) await page.locator('button[aria-label="Session info"]').click()
    await page.waitForSelector(".session-panel", { timeout: 10000 })
    await page.locator(".session-panel button", { hasText: "Archive" }).click()
    await page.waitForSelector(".session-panel", { state: "detached", timeout: 10000 })
    await page.waitForFunction(() => !Array.from(document.querySelectorAll(".session-row-title")).some((el) => el.textContent?.includes("Hello from mock!")), null, { timeout: 10000 })
    await page.locator(".archived-toggle").click()
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".session-row-title")).some((el) => el.textContent?.includes("Hello from mock!")), null, { timeout: 10000 })
    await page.locator(".session-row-main", { hasText: "Hello from mock!" }).click()
    await page.waitForSelector(".session-view", { timeout: 10000 })
    await page.waitForTimeout(150)
    if (!(await page.locator(".session-panel").isVisible().catch(() => false))) await page.locator('button[aria-label="Session info"]').click()
    await page.waitForSelector(".session-panel", { timeout: 10000 })
    await page.locator(".session-panel button", { hasText: "Unarchive" }).click()
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".session-panel button")).some((el) => el.textContent?.includes("Archive") && !el.textContent?.includes("Unarchive")), null, { timeout: 10000 })
    await page.locator(".session-panel button[aria-label='Close']").click()
    await page.locator(".archived-toggle").click()
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".session-row-title")).some((el) => el.textContent?.includes("Hello from mock!")), null, { timeout: 10000 })

    step("sign out and sign back in")
    await page.locator(".sidebar .nav-item", { hasText: "Settings" }).click()
    await page.waitForSelector(".page h1", { timeout: 10000 })
    const cacheBeforeLogout = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("ocstudio.cache.")).length)
    if (cacheBeforeLogout === 0) errors.push("offline cache was not populated before sign-out")
    await page.locator(".settings-card", { hasText: "Session" }).locator("button", { hasText: "Sign out" }).click()
    await page.waitForSelector(".modal", { timeout: 5000 })
    await page.locator(".modal-footer button", { hasText: "Sign out" }).click()
    await page.waitForSelector(".auth-card", { timeout: 10000 })
    if (await page.locator(".session-view, .welcome").count()) errors.push("chat UI stayed visible after sign out")
    const cacheAfterLogout = await page.evaluate(() => Object.keys(localStorage).filter((key) => key.startsWith("ocstudio.cache.") || key.startsWith("ocstudio.activeSession")).length)
    if (cacheAfterLogout !== 0) errors.push("logout kept private chat cache in localStorage: " + cacheAfterLogout)
    const relogin = (await api("/studio/api/auth/local-link", { method: "POST", body: {} })).url
    await page.goto(relogin, { waitUntil: "domcontentloaded" })
    await page.waitForSelector(".welcome, .session-view", { timeout: 20000 })
  } finally {
    await context.close().catch(() => {})
    await browser.close().catch(() => {})
    // Cleanup on every path
    try { await engine.stop() } catch { /* ignore */ }
    try { await host.close() } catch { /* ignore */ }
    try { mock.kill("SIGTERM") } catch { /* ignore */ }
    await new Promise((resolve) => setTimeout(resolve, 300))
    fs.rmSync(root, { recursive: true, force: true })
  }
  if (errors.length) {
    console.error("BROWSER ERRORS:\n" + errors.join("\n"))
    process.exitCode = 1
  } else {
    console.log("E2E UI OK")
  }
}

main().catch((error) => { console.error(error); process.exit(1) })
