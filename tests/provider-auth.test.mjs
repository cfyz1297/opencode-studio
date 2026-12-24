import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { connectMethodsForIntegration } from "../src/shared/provider-auth.mjs"
import { translateFormText } from "../src/shared/form-text.mjs"

test("OpenCode Go modal gets the OpenCode account sign-in method", () => {
  const integrations = [
    { id: "opencode-go", methods: [{ type: "key" }, { type: "env", names: ["OPENCODE_API_KEY"] }] },
    { id: "opencode", methods: [{ id: "device", type: "oauth", label: "OpenCode account", form: [] }, { type: "key", label: "API key (service account)" }] },
  ]
  const methods = connectMethodsForIntegration(integrations[0], integrations)
  assert.deepEqual(methods.map((item) => item.type), ["oauth", "key", "env"])
  assert.equal(methods[0].id, "device")
  assert.equal(methods[0].integrationID, "opencode")
  assert.deepEqual(connectMethodsForIntegration({ id: "opencode-go", methods: [] }, []), [])
  assert.deepEqual(connectMethodsForIntegration({ id: "opencode-go", methods: null }, [null, { id: "opencode", methods: [null, { type: "oauth", id: "d" }] }]).map((item) => item.id), ["d"])
  assert.deepEqual(connectMethodsForIntegration({ id: "opencode-go", methods: [{ type: "oauth", id: "own" }] }, integrations).map((item) => item.id), ["own"])
  assert.deepEqual(connectMethodsForIntegration({ id: "anthropic", methods: [{ type: "key" }] }, integrations).map((item) => item.type), ["key"])
  assert.deepEqual(connectMethodsForIntegration(null, []), [])
  assert.deepEqual(connectMethodsForIntegration({ id: "opencode-go", methods: [null, { type: "key" }] }, null), [null, { type: "key" }])
  assert.deepEqual(connectMethodsForIntegration({ id: "opencode-go", methods: [{ type: "key" }] }, [{ id: "opencode" }, { id: "opencode", methods: [{ type: "key" }] }]), [{ type: "key" }])
})

test("OpenCode tool form strings are localized without touching arbitrary text", () => {
  const dictionary = { "Web Search": "Веб-поиск", choice: "Выбор", "Choose another provider": "Выбрать другого провайдера" }
  const translate = (key) => dictionary[key] ?? key
  assert.equal(translateFormText("ru", "Web Search", translate), "Веб-поиск")
  assert.equal(translateFormText("ru", "choice", translate), "Выбор")
  assert.equal(translateFormText("ru", "Choose another provider", translate), "Выбрать другого провайдера")
  assert.equal(translateFormText("ru", "Allow search via Exa, Parallel", translate), "Разрешить поиск через Exa, Parallel")
  assert.equal(translateFormText("ru", "Provide MY_SECRET", translate), "Укажите MY_SECRET")
  assert.equal(translateFormText("ru", "Choose Done once MY_SECRET is added in OpenCode Secrets.", translate), "Нажмите «Готово», когда MY_SECRET будет добавлен в OpenCode Secrets.")
  assert.equal(translateFormText("ru", "Custom user question", translate), "Custom user question")
  assert.equal(translateFormText("en", "Allow search via Exa", translate), "Allow search via Exa")
  assert.equal(translateFormText("ru", "", translate), "")
})

test("Russian i18n dictionary covers static and OpenCode form strings", () => {
  const source = fs.readFileSync(new URL("../src/client/i18n.ts", import.meta.url), "utf8")
  for (const key of [
    "Web Search",
    "choice",
    "Allow OpenCode to search the web for up-to-date information?",
    "Choose another provider",
    "Disable web search",
    "Choose a web search provider",
    "Choose a provider for web search.",
    "Done, it is added",
    "Not now",
    "Backup file is too large",
    "Permission rules are managed per project. Saved \"Allow always\" decisions appear here.",
    "OpenCode account",
    "API key (service account)",
    "Signs in with your OpenCode Console account and enables OpenCode Go models.",
  ]) {
    assert.ok(source.includes(JSON.stringify(key) + ":"), "missing Russian translation key: " + key)
  }
})

test("reduced motion preference is honored in styles", () => {
  const source = fs.readFileSync(new URL("../src/client/styles.css", import.meta.url), "utf8")
  assert.match(source, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(source, /transition-duration: 0\.01ms !important/)
  assert.match(source, /:where\(button, a, input, select, textarea, \[tabindex\]\):focus-visible/)
})
