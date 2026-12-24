import test from "node:test"
import assert from "node:assert/strict"
import { redactText, redactUrl, redactValue, redactHeaders } from "../src/shared/redact.mjs"
import { SseParser, parseSseText } from "../src/shared/sse.mjs"
import { compareVersions, parseVersion, extractOpencodeVersion } from "../src/shared/versions.mjs"
import { validateFormAnswer, isFieldVisible, initialFormAnswer, withCustomMultiselect, safeExternalUrl } from "../src/shared/forms.mjs"
import { parseUnifiedDiff, diffStats } from "../src/shared/diff.mjs"
import { applyAssistantContentEvent, applyTranscriptEvent, createTranscriptState, mergeMessages, sortMessages } from "../src/shared/transcript.mjs"

test("redaction hides secrets in text, URLs, values and headers", () => {
  const text = "Authorization: Bearer abcdef123456 password=supersecret https://user:pass@example.com/x?token=xyz key=sk-1234567890abcdef"
  const redacted = redactText(text)
  assert.match(redacted, /Bearer \[redacted\]/)
  assert.match(redacted, /password=\[redacted\]/)
  assert.ok(!redacted.includes("supersecret"))
  assert.ok(!redacted.includes("pass@"))
  assert.ok(!redacted.includes("sk-1234567890abcdef"))
  assert.ok(!redacted.includes("token=xyz"))
  assert.equal(redactText("secret-value-here", ["secret-value-here"]), "[redacted]")
  assert.ok(!redactUrl("https://u:p@example.com/path?token=secret&x=1").includes("secret"))
  const value = redactValue({ password: "hunter2", nested: { apiKey: "abc", note: "Bearer zzzzzzzz" }, list: ["sk-abcdefghijkl"] })
  assert.equal(value.password, "[redacted]")
  assert.equal(value.nested.apiKey, "[redacted]")
  assert.ok(!JSON.stringify(value).includes("zzzzzzzz"))
  assert.ok(!JSON.stringify(value).includes("sk-abcdefghijkl"))
  const headers = redactHeaders({ authorization: "Basic abc", cookie: "s=1", accept: "text/plain" })
  assert.equal(headers.authorization, "[redacted]")
  assert.equal(headers.cookie, "[redacted]")
  assert.equal(headers.accept, "text/plain")
  const json = redactText(JSON.stringify({ password: "json-hunter2", apiKey: "json-key-value", nested: { OPENAI_API_KEY: "json-provider-secret" }, pwd: "json-pwd" }))
  assert.equal(JSON.parse(json).password, "[redacted]")
  assert.equal(JSON.parse(json).apiKey, "[redacted]")
  assert.equal(JSON.parse(json).nested.OPENAI_API_KEY, "[redacted]")
  assert.equal(JSON.parse(json).pwd, "[redacted]")
  assert.ok(!json.includes("json-hunter2") && !json.includes("json-key-value") && !json.includes("json-provider-secret"))
})

test("SSE parser handles chunk splitting, multi-line data, comments and JSON payloads", () => {
  const events = []
  const parser = new SseParser((event) => events.push(event))
  parser.push(": heartbeat\n\ndata: {\"type\":\"a\",")
  parser.push("\"x\":1}\n\n")
  parser.push("data: line1\ndata: line2\n\nevent: custom\ndata: plain\n\n")
  parser.flush()
  assert.equal(events.length, 3)
  assert.deepEqual(events[0].data, { type: "a", x: 1 })
  assert.equal(events[1].data, "line1\nline2")
  assert.equal(events[2].event, "custom")
  assert.equal(parseSseText("data: 1\n\n").length, 1)
})

test("version helpers compare prereleases and parse opencode output", () => {
  assert.equal(compareVersions("2.6.6", "2.6.5"), 1)
  assert.equal(compareVersions("2.6.6", "2.6.6"), 0)
  assert.equal(compareVersions("2.6.6", "2.10.0"), -1)
  assert.equal(compareVersions("2.6.6", "2.6.6-rc.1"), 1)
  assert.equal(compareVersions("2.6.6-rc.1", "2.6.6-rc.2"), -1)
  assert.deepEqual(parseVersion("opencode v2.6.6"), { major: 2, minor: 6, patch: 6, prerelease: "" })
  assert.equal(extractOpencodeVersion("opencode v2.6.6"), "2.6.6")
  assert.equal(parseVersion("nope"), null)
})

test("form validation covers required, types, ranges, patterns and conditional visibility", () => {
  const fields = [
    { key: "name", type: "string", title: "Name", required: true, minLength: 2 },
    { key: "channel", type: "string", title: "Channel", options: [{ value: "email", label: "Email" }, { value: "web", label: "Web" }], required: true },
    { key: "email", type: "string", title: "Email", format: "email", required: true, when: [{ key: "channel", op: "eq", value: "email" }] },
    { key: "count", type: "integer", title: "Count", minimum: 1, maximum: 5 },
    { key: "topics", type: "multiselect", title: "Topics", minItems: 1, options: [{ value: "a", label: "A" }] },
  ]
  assert.equal(validateFormAnswer(fields, { name: "A", channel: "web" }).ok, false)
  assert.equal(validateFormAnswer(fields, { name: "Ada", channel: "web" }).ok, true)
  assert.equal(validateFormAnswer(fields, { name: "Ada", channel: "email" }).errors.email, "required")
  assert.equal(validateFormAnswer(fields, { name: "Ada", channel: "email", email: "bad" }).errors.email, "format")
  assert.equal(validateFormAnswer(fields, { name: "Ada", channel: "email", email: "a@b.co" }).ok, true)
  assert.equal(validateFormAnswer(fields, { name: "Ada", channel: "web", count: 9 }).errors.count, "maximum")
  assert.equal(validateFormAnswer(fields, { name: "Ada", channel: "web", count: 2.5 }).errors.count, "type")
  assert.equal(validateFormAnswer(fields, { name: "Ada", channel: "web", topics: [] }).errors.topics, "minItems")
  assert.equal(isFieldVisible(fields[2], fields, { channel: "web" }), false)
  assert.equal(isFieldVisible(fields[2], fields, { channel: "email" }), true)
  assert.deepEqual(initialFormAnswer([{ key: "a", type: "multiselect" }, { key: "b", type: "boolean" }, { key: "c", type: "string", default: "x" }]), { a: [], b: false, c: "x" })
  const hidden = [
    { key: "name", type: "string", required: true },
    { key: "token", type: "string", hidden: true, required: true },
    { key: "extra", type: "string", required: true, when: [{ key: "name", op: "eq", value: "never" }] },
  ]
  assert.equal(validateFormAnswer(hidden, { name: "Ada", extra: "not valid as a required hidden value" }).ok, true)
  assert.equal(validateFormAnswer(hidden, { name: "Ada", token: "" }).ok, true)
  const options = [{ value: "a" }, { value: "b" }]
  assert.deepEqual(withCustomMultiselect(options, ["a"], "x"), ["a", "x"])
  assert.deepEqual(withCustomMultiselect(options, ["a", "x"], "xy"), ["a", "xy"])
  assert.deepEqual(withCustomMultiselect(options, ["a", "xy"], ""), ["a"])
  assert.equal(safeExternalUrl("https://example.com/a"), "https://example.com/a")
  assert.equal(safeExternalUrl("http://example.com"), "http://example.com/")
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "vbscript:msgbox", "not a url", ""]) {
    assert.equal(safeExternalUrl(bad), "", bad)
  }
})

test("unified diff parser parses hunks, additions, deletions and stats", () => {
  const patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1,2 +1,2 @@\n line1\n-old\n+new\n context"
  const parsed = parseUnifiedDiff(patch)
  assert.equal(parsed.additions, 1)
  assert.equal(parsed.deletions, 1)
  const add = parsed.lines.find((line) => line.type === "add")
  assert.equal(add.text, "new")
  assert.equal(add.newNo, 2)
  const del = parsed.lines.find((line) => line.type === "del")
  assert.equal(del.oldNo, 2)
  assert.deepEqual(diffStats([{ additions: 2, deletions: 1 }, { additions: 3, deletions: 4 }]), { additions: 5, deletions: 5, files: 2 })
})

test("transcript projection handles streaming text, reasoning and tool lifecycle", () => {
  const state = createTranscriptState()
  const base = { sessionID: "s1" }
  applyTranscriptEvent(state, { type: "session.execution.started", created: 1, data: { sessionID: "s1" } })
  assert.equal(state.busy, true)
  applyTranscriptEvent(state, { type: "session.step.started", created: 10, data: { ...base, assistantMessageID: "m1", agent: "build", model: { providerID: "p", id: "x" }, started: 10 } })
  applyTranscriptEvent(state, { type: "session.reasoning.started", created: 11, data: { ...base, assistantMessageID: "m1", ordinal: 0, native: {} } })
  applyTranscriptEvent(state, { type: "session.reasoning.delta", created: 12, data: { ...base, assistantMessageID: "m1", ordinal: 0, delta: "Think " } })
  applyTranscriptEvent(state, { type: "session.reasoning.delta", created: 13, data: { ...base, assistantMessageID: "m1", ordinal: 0, delta: "hard" } })
  applyTranscriptEvent(state, { type: "session.reasoning.ended", created: 14, data: { ...base, assistantMessageID: "m1", ordinal: 0, text: "Think hard", native: {} } })
  applyTranscriptEvent(state, { type: "session.text.started", created: 15, data: { ...base, assistantMessageID: "m1", ordinal: 0 } })
  applyTranscriptEvent(state, { type: "session.text.delta", created: 16, data: { ...base, assistantMessageID: "m1", ordinal: 0, delta: "Hel" } })
  applyTranscriptEvent(state, { type: "session.text.delta", created: 17, data: { ...base, assistantMessageID: "m1", ordinal: 0, delta: "lo" } })
  applyTranscriptEvent(state, { type: "session.tool.input.started", created: 18, data: { ...base, assistantMessageID: "m1", id: "t1", name: "shell" } })
  applyTranscriptEvent(state, { type: "session.tool.input.delta", created: 18, data: { ...base, assistantMessageID: "m1", id: "t1", delta: "{\"command\":" } })
  applyTranscriptEvent(state, { type: "session.tool.input.delta", created: 18, data: { ...base, assistantMessageID: "m1", id: "t1", delta: "\"echo hi\"}" } })
  applyTranscriptEvent(state, { type: "session.tool.input.ended", created: 19, data: { ...base, assistantMessageID: "m1", id: "t1", text: "{\"command\":\"echo hi\"}" } })
  applyTranscriptEvent(state, { type: "session.tool.called", created: 20, data: { ...base, assistantMessageID: "m1", id: "t1", input: { command: "echo hi" }, executed: false } })
  applyTranscriptEvent(state, { type: "session.tool.success", created: 21, data: { ...base, assistantMessageID: "m1", id: "t1", content: [{ type: "text", text: "hi" }], metadata: { exit: 0 }, executed: false } })
  applyTranscriptEvent(state, { type: "session.step.ended", created: 22, data: { ...base, assistantMessageID: "m1", finish: "stop", rawFinish: "stop", tokens: { input: 1 }, cost: 0.01 } })
  applyTranscriptEvent(state, { type: "session.text.delta", created: 23, data: { ...base, assistantMessageID: "m1", ordinal: 0, delta: "!" } })
  applyTranscriptEvent(state, { type: "session.execution.succeeded", created: 24, data: { sessionID: "s1" } })
  assert.equal(state.busy, false)
  assert.equal(state.reload, true)
  assert.equal(state.messages.length, 1)
  const message = state.messages[0]
  assert.equal(message.content[0].type, "reasoning")
  assert.equal(message.content[0].text, "Think hard")
  assert.equal(message.content[1].text, "Hello!")
  const tool = message.content[2]
  assert.equal(tool.name, "shell")
  assert.equal(tool.state.status, "completed")
  assert.equal(tool.state.input.command, "echo hi")
  assert.equal(tool.state.content[0].text, "hi")
  assert.equal(message.finish, "stop")
})

test("transcript projection handles inbox, errors and failed tools", () => {
  const state = createTranscriptState()
  applyTranscriptEvent(state, { type: "session.inbox.enqueued", created: 5, data: { sessionID: "s1", inboxID: "i1", item: { type: "user", payload: { text: "queued" }, delivery: "queue" } } })
  assert.equal(state.inbox.length, 1)
  assert.equal(state.inbox[0].id, "i1")
  applyTranscriptEvent(state, { type: "session.inbox.delivery.changed", created: 6, data: { sessionID: "s1", inboxID: "i1", delivery: "steer" } })
  assert.equal(state.inbox[0].delivery, "steer")
  applyTranscriptEvent(state, { type: "session.inbox.delivered", created: 7, data: { sessionID: "s1", inboxID: "i1" } })
  assert.equal(state.inbox.length, 0)
  applyTranscriptEvent(state, { type: "session.step.started", created: 8, data: { sessionID: "s1", assistantMessageID: "m2", started: 8 } })
  applyTranscriptEvent(state, { type: "session.tool.input.started", created: 9, data: { sessionID: "s1", assistantMessageID: "m2", id: "t2", name: "read" } })
  applyTranscriptEvent(state, { type: "session.tool.failed", created: 10, data: { sessionID: "s1", assistantMessageID: "m2", id: "t2", error: { type: "denied", message: "no" }, content: [], metadata: {} } })
  const tool = state.messages[0].content[0]
  assert.equal(tool.state.status, "error")
  assert.equal(tool.state.error.message, "no")
  applyTranscriptEvent(state, { type: "session.execution.failed", created: 11, data: { sessionID: "s1", error: { message: "boom" } } })
  assert.equal(state.lastError.message, "boom")
  applyTranscriptEvent(state, { type: "session.compaction.started", created: 12, data: { sessionID: "s1", reason: "auto", inputID: "x" } })
  assert.equal(state.compaction.status, "running")
  applyTranscriptEvent(state, { type: "session.compaction.delta", created: 13, data: { sessionID: "s1", text: "sum" } })
  assert.equal(state.compaction.text, "sum")
  state.reload = false
  applyTranscriptEvent(state, { type: "session.compaction.ended", created: 14, data: { sessionID: "s1" } })
  assert.equal(state.compaction, null)
  assert.equal(state.reload, true)
})

test("message sorting and merging keep chronological order with incoming wins", () => {
  const messages = sortMessages([{ id: "b", time: { created: 2 } }, { id: "a", time: { created: 1 } }])
  assert.deepEqual(messages.map((message) => message.id), ["a", "b"])
  const merged = mergeMessages([{ id: "a", time: { created: 1 }, text: "old" }, { id: "c", time: { created: 3 }, text: "keep" }], [{ id: "a", time: { created: 1 }, text: "new" }, { id: "b", time: { created: 2 }, text: "add" }])
  assert.deepEqual(merged.map((message) => message.id), ["a", "b", "c"])
  assert.equal(merged.find((message) => message.id === "a").text, "new")
})

test("shared helpers cover defensive redaction, form, diff and transcript branches", () => {
  assert.equal(redactUrl("http://["), "http://[")
  assert.equal(redactValue(null), null)
  assert.equal(redactValue(undefined), undefined)
  assert.equal(redactValue(7, "token"), "[redacted]")
  assert.equal(redactValue(false, "note"), false)
  const undefinedPassword = redactValue({ password: undefined })
  assert.equal("password" in undefinedPassword, true)
  assert.equal(undefinedPassword.password, undefined)
  assert.equal(redactValue(Symbol("sym")), "Symbol(sym)")
  assert.equal(redactValue("x", "", [], 9), "[truncated]")
  assert.equal(validateFormAnswer([{ key: "h", type: "string", hidden: true, required: true }], {}).ok, true)
  const hiddenByWhen = validateFormAnswer([
    { key: "a", type: "string" },
    { key: "b", type: "string", required: true, when: [{ key: "a", op: "eq", value: "yes" }] },
  ], { a: "no" })
  assert.equal(hiddenByWhen.ok, true)
  assert.equal(isFieldVisible({ when: [{ key: "missing", op: "eq", value: 1 }] }, [], {}), false)
  assert.deepEqual(initialFormAnswer([{ key: "ext", type: "external" }]), {})
  assert.equal(safeExternalUrl("http://["), "")
  const parsedEmpty = parseUnifiedDiff(null)
  assert.deepEqual({ lines: parsedEmpty.lines.length, additions: parsedEmpty.additions, deletions: parsedEmpty.deletions }, { lines: 1, additions: 0, deletions: 0 })
  const parsedRaw = parseUnifiedDiff("\\ No newline at end of file\nplain line\n")
  assert.equal(parsedRaw.lines[0].type, "meta")
  assert.equal(parsedRaw.lines[1].type, "context")
  assert.deepEqual(diffStats(null), { additions: 0, deletions: 0, files: 0 })
  assert.deepEqual(diffStats([{ additions: "2" }, { deletions: 3 }, { additions: null }]), { additions: 2, deletions: 3, files: 3 })
  const state = createTranscriptState()
  const message = { id: "m1", type: "assistant", content: [{ id: "r", type: "reasoning" }] }
  state.messages.push(message)
  applyTranscriptEvent(state, { type: "session.step.ended", created: 1, data: { assistantMessageID: "m1" } })
  assert.equal(message.time.completed, 1)
  const failedMessage = { id: "m2", type: "assistant", content: [] }
  state.messages.push(failedMessage)
  applyTranscriptEvent(state, { type: "session.step.failed", created: 2, data: { assistantMessageID: "m2" } })
  assert.equal(failedMessage.time.completed, 2)
  applyTranscriptEvent(state, { type: "session.step.failed", created: 3, data: { assistantMessageID: "m2" } })
  assert.equal(failedMessage.time.completed, 2)
  const failedWithTime = { id: "m4", type: "assistant", content: [], time: { created: 5 } }
  state.messages.push(failedWithTime)
  applyTranscriptEvent(state, { type: "session.step.failed", created: 7, data: { assistantMessageID: "m4" } })
  assert.deepEqual(failedWithTime.time, { created: 5, completed: 7 })
  applyTranscriptEvent(state, { type: "session.retry.scheduled", created: 8, data: { assistantMessageID: "missing" } })
  applyTranscriptEvent(state, { type: "session.text.delta", created: 9, data: { assistantMessageID: "m4", delta: "suffix" } })
  applyTranscriptEvent(state, { type: "session.reasoning.ended", created: 3, data: { assistantMessageID: "m1", ordinal: 0, text: "done" } })
  assert.equal(message.content[0].time.completed, 3)
  const toolMessage = { id: "m3", type: "assistant", content: [] }
  state.messages.push(toolMessage)
  toolMessage.content.push({ id: "tp", type: "tool", state: { status: "running", input: {}, metadata: undefined }, time: undefined, native: { a: 1 } })
  applyTranscriptEvent(state, { type: "session.tool.progress", created: 4, data: { assistantMessageID: "m3", id: "tp", metadata: { x: 1 } } })
  assert.deepEqual(toolMessage.content[0].state.metadata, { x: 1 })
  toolMessage.content.push({ id: "tnone", type: "tool", state: { status: "running", input: {}, metadata: undefined }, time: undefined })
  applyTranscriptEvent(state, { type: "session.tool.progress", created: 4, data: { assistantMessageID: "m3", id: "tnone" } })
  assert.deepEqual(toolMessage.content[1].state.metadata, {})
  applyTranscriptEvent(state, { type: "session.tool.success", created: 4, data: { assistantMessageID: "m3", id: "tnone", native: { fresh: true } } })
  assert.deepEqual(toolMessage.content[1].native, { fresh: true })
  applyTranscriptEvent(state, { type: "session.tool.success", created: 5, data: { assistantMessageID: "m3", id: "tp", native: { b: 2 }, metadata: { y: 2 } } })
  assert.deepEqual(toolMessage.content[0].native, { a: 1, b: 2 })
  assert.equal(toolMessage.content[0].time.completed, 5)
  toolMessage.content.push({ id: "tf", type: "tool", state: { status: "running", input: {}, metadata: {} }, time: undefined, native: { old: true } })
  applyTranscriptEvent(state, { type: "session.tool.failed", created: 6, data: { assistantMessageID: "m3", id: "tf", native: { new: 1 }, error: { message: "bad" }, content: ["x"], metadata: { m: 1 } } })
  assert.deepEqual(toolMessage.content[2].native, { old: true, new: 1 })
  assert.equal(toolMessage.content[2].time.completed, 6)
  toolMessage.content.push({ id: "tcall", type: "tool", state: { status: "running", input: {}, metadata: {} }, time: undefined })
  applyTranscriptEvent(state, { type: "session.tool.called", created: 7, data: { assistantMessageID: "m3", id: "tcall", executed: true, native: { n: 1 }, input: { a: 1 } } })
  assert.equal(toolMessage.content[3].time.ran, 7)
  applyTranscriptEvent(state, { type: "session.tool.input.delta", created: 8, data: { assistantMessageID: "m3", id: "tcall", delta: "x" } })
  applyTranscriptEvent(state, { type: "session.tool.input.ended", created: 9, data: { assistantMessageID: "m3", id: "tcall", text: "done" } })
  applyTranscriptEvent(state, { type: "session.tool.input.started", created: 10, data: { assistantMessageID: "m3", id: "tstream", name: "bash" } })
  applyTranscriptEvent(state, { type: "session.tool.input.delta", created: 11, data: { assistantMessageID: "m3", id: "tstream", delta: "ls" } })
  applyTranscriptEvent(state, { type: "session.tool.input.ended", created: 12, data: { assistantMessageID: "m3", id: "tstream", text: "ls -la" } })
  const streamTool = toolMessage.content.find((part) => part.id === "tstream")
  assert.equal(streamTool.state.input, "ls -la")
  applyTranscriptEvent(state, { type: "session.text.started", created: 13, data: { assistantMessageID: "m3", ordinal: 1 } })
  applyTranscriptEvent(state, { type: "session.text.delta", created: 14, data: { assistantMessageID: "m3", ordinal: 1, delta: "hi" } })
  applyTranscriptEvent(state, { type: "session.text.ended", created: 15, data: { assistantMessageID: "m3", ordinal: 1, text: "hi!" } })
  applyTranscriptEvent(state, { type: "session.execution.failed", created: 16, data: {} })
  assert.equal(state.lastError, null)
  assert.equal(validateFormAnswer([{ key: "n", type: "number", maximum: 2 }], { n: 3 }).errors.n, "maximum")
  assert.equal(validateFormAnswer([{ key: "m", type: "multiselect" }], { m: ["a", 1] }).errors.m, "type")
  assert.deepEqual(initialFormAnswer([{ key: "m", type: "multiselect" }, { key: "b", type: "boolean" }]), { m: [], b: false })
  assert.deepEqual(withCustomMultiselect([], ["x"], undefined), [])
  assert.equal(safeExternalUrl("http://["), "")
  assert.equal(extractOpencodeVersion("nope"), null)
  assert.equal(extractOpencodeVersion("v2.6.6-rc.1"), "2.6.6-rc.1")
  const ordinalMessage = { id: "ord", content: [] }
  assert.equal(applyAssistantContentEvent(ordinalMessage, { type: "session.text.started", data: {} }, 1), true)
  assert.equal(applyAssistantContentEvent(ordinalMessage, { type: "session.text.delta", data: { delta: "x" } }, 1), true)
  assert.equal(applyAssistantContentEvent(ordinalMessage, { type: "session.text.ended", data: { text: "done" } }, 2), true)
  assert.equal(ordinalMessage.content[0].text, "done")
  assert.equal(applyAssistantContentEvent(ordinalMessage, { type: "session.tool.durable", data: { id: "missing" } }, 3), true)
  assert.equal(applyAssistantContentEvent(ordinalMessage, { type: "session.tool.success", data: { id: "missing" } }, 4), false)
  assert.equal(applyTranscriptEvent(state, { type: "session.step.ended", data: { assistantMessageID: "missing" } }), false)
  assert.equal(applyTranscriptEvent(state, { type: "session.step.failed", data: { assistantMessageID: "missing" } }), false)
  assert.equal(applyTranscriptEvent(state, { type: "session.retry.scheduled", data: { assistantMessageID: "missing" } }), false)
  const failedStreamMessage = { id: "fstream", type: "assistant", content: [{ id: "ft", type: "tool", state: { status: "streaming", input: "" } }] }
  state.messages.push(failedStreamMessage)
  assert.equal(applyAssistantContentEvent(failedStreamMessage, { type: "session.tool.failed", data: { id: "ft", native: { x: 1 }, content: [], metadata: {} } }, 5), true)
})
