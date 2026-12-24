import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { handleV1Request, translateV1Event, v1Fetch } from "../src/server/v1-adapter.mjs"

function eventContext() {
  return { busy: new Map(), messages: new Map(), parts: new Map(), tools: new Map(), permissions: new Set(), messageSessions: new Map(), endedSteps: new Set() }
}
const kinds = (events) => events.map((event) => event.type)

test("translateV1Event covers session, message, part, tool, permission and question events", () => {
  const ctx = eventContext()
  assert.deepEqual(translateV1Event(null, ctx), [])
  assert.deepEqual(translateV1Event({ type: 42 }, ctx), [])
  const payload = translateV1Event({ payload: { type: "session.idle", properties: { sessionID: "s1" } } }, ctx)
  assert.deepEqual(kinds(payload), ["session.execution.succeeded"])
  assert.deepEqual(translateV1Event({ type: "session.status", properties: {} }, ctx), [])
  ctx.busy.set("s1", true)
  assert.deepEqual(kinds(translateV1Event({ type: "session.status", properties: { sessionID: "s1", status: "idle" } }, ctx)), ["session.execution.succeeded"])
  assert.deepEqual(kinds(translateV1Event({ type: "session.status", properties: { sessionID: "s2", status: { type: "busy" } } }, ctx)), ["session.execution.started"])
  assert.deepEqual(kinds(translateV1Event({ type: "session.status", properties: { sessionID: "s3", status: { type: "retry", attempt: 2, next: 123, message: "wait" } } }, ctx)), ["session.execution.started", "session.retry.scheduled"])
  assert.deepEqual(kinds(translateV1Event({ type: "session.status", properties: { sessionID: "s4", status: "retry" } }, ctx)), ["session.execution.started"])
  assert.deepEqual(translateV1Event({ type: "session.idle", properties: {} }, ctx), [])
  assert.deepEqual(kinds(translateV1Event({ type: "session.idle", properties: { sessionID: "s1" } }, ctx)), ["session.execution.succeeded"])
  assert.deepEqual(translateV1Event({ type: "session.error", properties: {} }, ctx), [])
  assert.deepEqual(kinds(translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: "boom" } }, ctx)), ["session.execution.failed"])
  assert.deepEqual(translateV1Event({ type: "session.created", properties: {} }, ctx), [])
  assert.deepEqual(kinds(translateV1Event({ type: "session.created", properties: { info: { id: "s2" } } }, ctx)), ["session.created"])
  assert.deepEqual(translateV1Event({ type: "session.updated", properties: {} }, ctx), [])
  assert.deepEqual(kinds(translateV1Event({ type: "session.updated", properties: { info: { id: "s2", title: "Renamed", time: { archived: 5 } } } }, ctx)), ["session.renamed", "session.archived"])
  assert.deepEqual(kinds(translateV1Event({ type: "session.updated", properties: { id: "s2" } }, ctx)), [])
  assert.deepEqual(translateV1Event({ type: "session.deleted", properties: {} }, ctx), [])
  assert.deepEqual(kinds(translateV1Event({ type: "session.deleted", properties: { info: { id: "s2" } } }, ctx)), ["session.deleted"])

  assert.deepEqual(translateV1Event({ type: "message.updated", properties: { info: {} } }, ctx), [])
  assert.deepEqual(translateV1Event({ type: "message.updated", properties: { info: { id: "m1", sessionID: "s1", role: "user" } } }, ctx), [])
  const started = translateV1Event({ type: "message.updated", properties: { info: { id: "m1", sessionID: "s1", role: "assistant", agent: "build", providerID: "p", modelID: "x", cost: 1, tokens: { input: 2 }, time: { created: 10 } } } }, ctx)
  assert.deepEqual(kinds(started), ["session.step.started"])
  assert.equal(started[0].data.model.id, "x")
  assert.deepEqual(translateV1Event({ type: "message.updated", properties: { info: { id: "m1", sessionID: "s1" } } }, ctx), [])
  const ended = translateV1Event({ type: "message.updated", properties: { info: { id: "m1", sessionID: "s1", finish: "stop", time: { completed: 20 } } } }, ctx)
  assert.deepEqual(kinds(ended), ["session.step.ended"])
  const failed = translateV1Event({ type: "message.updated", properties: { info: { id: "m2", sessionID: "s1", error: "nope" } } }, ctx)
  assert.deepEqual(kinds(failed), ["session.step.started", "session.step.ended", "session.execution.failed"])
  assert.deepEqual(translateV1Event({ type: "message.updated", properties: { info: { id: "m2", sessionID: "s1", finish: "error", error: { message: "bad" } } } }, ctx), [])

  assert.deepEqual(translateV1Event({ type: "message.part.updated", properties: {} }, ctx), [])
  ctx.messageSessions.set("m1", "s1")
  const noSession = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m_none", type: "text", text: "no session?" } } }, ctx)
  assert.deepEqual(noSession.length, 0)
  const textStart = translateV1Event({ type: "message.part.updated", properties: { part: { id: "p1", messageID: "m1", sessionID: "s1", type: "text", text: "hello" } } }, ctx)
  assert.deepEqual(kinds(textStart), ["session.text.started", "session.text.delta"])
  assert.equal(textStart[1].data.delta, "hello")
  assert.deepEqual(translateV1Event({ type: "message.part.updated", properties: { part: { id: "p1", messageID: "m1", sessionID: "s1", type: "text", text: "hello" } } }, ctx), [])
  const hint = translateV1Event({ type: "message.part.updated", properties: { delta: " world", part: { id: "p1", messageID: "m1", sessionID: "s1", type: "text", text: "hello world" } } }, ctx)
  assert.deepEqual(kinds(hint), ["session.text.delta"])
  assert.equal(hint[0].data.delta, " world")
  const mismatch = translateV1Event({ type: "message.part.updated", properties: { delta: "wrong", part: { id: "p1", messageID: "m1", sessionID: "s1", type: "text", text: "hello world!" } } }, ctx)
  assert.equal(mismatch[0].data.delta, "!")
  const rewrite = translateV1Event({ type: "message.part.updated", properties: { part: { id: "p1", messageID: "m1", sessionID: "s1", type: "text", text: "hi" } } }, ctx)
  assert.deepEqual(kinds(rewrite), ["session.text.started", "session.text.delta"])
  assert.equal(rewrite[1].data.delta, "hi")
  const endedText = translateV1Event({ type: "message.part.updated", properties: { part: { id: "p1", messageID: "m1", sessionID: "s1", type: "text", text: "hi", time: { end: 9 } } } }, ctx)
  assert.deepEqual(kinds(endedText), ["session.text.ended"])
  assert.deepEqual(translateV1Event({ type: "message.part.updated", properties: { part: { id: "p1", messageID: "m1", sessionID: "s1", type: "text", text: "hi", time: { end: 10 } } } }, ctx), [])
  const reasoning = translateV1Event({ type: "message.part.updated", properties: { part: { id: "r1", messageID: "m1", sessionID: "s1", type: "reasoning", text: "think" } } }, ctx)
  assert.deepEqual(kinds(reasoning), ["session.reasoning.started", "session.reasoning.delta"])
  const reasoningEnded = translateV1Event({ type: "message.part.updated", properties: { part: { id: "r2", messageID: "m1", sessionID: "s1", type: "reasoning", text: "deep", time: { end: 11 } } } }, ctx)
  assert.deepEqual(kinds(reasoningEnded), ["session.reasoning.started", "session.reasoning.delta", "session.reasoning.ended"])
  assert.deepEqual(kinds(translateV1Event({ type: "session.status", properties: { sessionID: "s5", status: "idle" } }, ctx)), ["session.execution.succeeded"])
  assert.deepEqual(kinds(translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: { data: { message: "inner" } } } }, ctx)), ["session.execution.failed"])

  const toolPending = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "tool", callID: "c1", tool: "bash" } } }, ctx)
  assert.deepEqual(kinds(toolPending), ["session.tool.input.started", "session.tool.input.ended", "session.tool.called"])
  const toolRunning = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "tool", callID: "c1", state: { status: "running", input: { cmd: "ls" } } } } }, ctx)
  assert.deepEqual(toolRunning, [])
  const toolDone = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "tool", callID: "c1", state: { status: "completed", output: "ok", metadata: { code: 0 } } } } }, ctx)
  assert.deepEqual(kinds(toolDone), ["session.tool.success"])
  const toolDoneNoMeta = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "tool", callID: "c-nometa", state: { status: "completed", metadata: null } } } }, ctx).at(-1)
  assert.deepEqual(toolDoneNoMeta.data.metadata, {})
  assert.deepEqual(translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "tool", callID: "c1", state: { status: "completed" } } } }, ctx), [])
  const toolErr = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "tool", callID: "c2", name: "custom", state: { status: "error", error: { message: "fail" }, input: "raw" } } } }, ctx)
  assert.deepEqual(kinds(toolErr), ["session.tool.input.started", "session.tool.input.ended", "session.tool.called", "session.tool.failed"])
  const toolErrMeta = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "tool", callID: "c-err-meta", state: { status: "error", error: { message: "bad" }, metadata: { code: 2 } } } } }, ctx).at(-1)
  assert.equal(toolErrMeta.data.metadata.code, 2)
  const toolOutput = (id, output) => translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "tool", callID: id, name: "out", state: { status: "completed", output } } } }, ctx).at(-1)
  const outputArray = toolOutput("o-array", ["line", { type: "text", text: "object" }, 9])
  assert.equal(outputArray.data.content.length, 3)
  assert.equal(outputArray.data.content[0].text, "line")
  assert.equal(outputArray.data.content[2].text, "9")
  assert.equal(toolOutput("o-output", { output: "stdout" }).data.content[0].text, "stdout")
  assert.equal(toolOutput("o-content", { content: "body" }).data.content[0].text, "body")
  assert.match(toolOutput("o-json", { weird: true }).data.content[0].text, /"weird": true/)
  assert.equal(toolOutput("o-number", 42).data.content[0].text, "42")
  assert.equal(toolOutput("o-string", "plain-string").data.content[0].text, "plain-string")
  assert.equal(toolOutput("o-array-mixed", ["first", null, 3]).data.content[2].text, "3")
  assert.deepEqual(toolOutput("o-null", null).data.content ?? [], [])
  assert.deepEqual(translateV1Event({ type: "message.part.updated", properties: { part: { type: "unknown", messageID: "m1", sessionID: "s1" } } }, ctx), [])

  assert.deepEqual(kinds(translateV1Event({ type: "message.removed", properties: { sessionID: "s1" } }, ctx)), ["session.execution.succeeded"])
  assert.deepEqual(kinds(translateV1Event({ type: "message.removed", properties: { messageID: "m1" } }, ctx)), ["session.execution.succeeded"])
  assert.deepEqual(translateV1Event({ type: "message.removed", properties: {} }, ctx), [])

  const permission = { id: "perm1", sessionID: "s1", type: "bash", title: "Run", metadata: {}, time: { created: 1 } }
  const asked = translateV1Event({ type: "permission.asked", properties: permission }, ctx)
  assert.deepEqual(kinds(asked), ["permission.asked"])
  assert.deepEqual(translateV1Event({ type: "permission.asked", properties: permission }, ctx), [])
  assert.deepEqual(translateV1Event({ type: "permission.asked", properties: {} }, ctx), [])
  assert.deepEqual(kinds(translateV1Event({ type: "permission.replied", properties: { sessionID: "s1", requestID: "perm1" } }, ctx)), ["permission.replied"])
  assert.deepEqual(kinds(translateV1Event({ type: "permission.v2.replied", properties: { sessionID: "s1", id: "perm1" } }, ctx)), ["permission.replied"])
  assert.deepEqual(kinds(translateV1Event({ type: "permission.replied", properties: { sessionID: "s1", permissionID: "perm1" } }, ctx)), ["permission.replied"])
  assert.deepEqual(translateV1Event({ type: "permission.replied", properties: { sessionID: "s1" } }, ctx), [])
  assert.deepEqual(translateV1Event({ type: "question.asked", properties: {} }, ctx), [])
  const questionProps = { id: "q1", sessionID: "s1", questions: [{ question: "Which?", header: "Choice", options: [{ label: "A", description: "aa" }, { label: "B" }] }] }
  const askedForm = translateV1Event({ type: "question.asked", properties: questionProps }, ctx)
  assert.deepEqual(kinds(askedForm), ["form.created"])
  assert.deepEqual(translateV1Event({ type: "question.asked", properties: { question: { id: "q2", sessionID: "s2", questions: [{ question: "Q?" }] } } }, ctx).length, 1)
  assert.deepEqual(kinds(translateV1Event({ type: "question.replied", properties: { sessionID: "s1", requestID: "q1" } }, ctx)), ["form.replied"])
  assert.deepEqual(kinds(translateV1Event({ type: "question.rejected", properties: { sessionID: "s1", id: "q1" } }, ctx)), ["form.cancelled"])
  assert.deepEqual(translateV1Event({ type: "question.rejected", properties: { sessionID: "s1" } }, ctx), [])
  const toolCallID = translateV1Event({ type: "message.part.updated", properties: { part: { id: "p_call", messageID: "m1", sessionID: "s1", type: "tool", callID: "call_9", state: { status: "pending" } } } }, ctx)
  assert.equal(toolCallID.find((event) => event.type === "session.tool.input.started").data.id, "call_9")
  const toolNameID = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m_toolname", sessionID: "s1", type: "tool", tool: "bash", state: { status: "completed", metadata: null, output: null } } } }, ctx)
  assert.ok(toolNameID.some((event) => event.type === "session.tool.input.started" && event.data.id === "bash"))
  assert.ok(toolNameID.some((event) => event.type === "session.tool.success" && event.data.id === "bash"))
  assert.deepEqual(translateV1Event({ type: "session.idle", properties: null }, ctx), [])
  assert.deepEqual(translateV1Event({ type: "session.idle", properties: "bad" }, ctx), [])
  assert.deepEqual(translateV1Event({ type: "message.part.updated", properties: {} }, ctx), [])
  assert.deepEqual(translateV1Event({ type: "session.retry", properties: {} }, ctx), [])
  assert.deepEqual(translateV1Event({ type: "unknown.event", properties: {} }, ctx), [])
  assert.deepEqual(kinds(translateV1Event({ type: "session.status", properties: { sessionID: "s1", status: { type: "retry", attempt: 2, next: 100, message: "again" } } }, ctx)), ["session.execution.started", "session.retry.scheduled"])
  assert.deepEqual(kinds(translateV1Event({ type: "session.status", properties: { sessionID: "s1", status: "busy" } }, ctx)), ["session.execution.started"])
  assert.equal(translateV1Event({ type: "session.status", properties: {} }, ctx).length, 0)
  assert.equal(translateV1Event({ type: "session.idle", properties: {} }, ctx).length, 0)
  assert.equal(translateV1Event({ type: "session.error", properties: {} }, ctx).length, 0)
  assert.equal(translateV1Event({ type: "session.created", properties: { info: {} } }, ctx).length, 0)
  assert.equal(translateV1Event({ type: "session.updated", properties: { info: {} } }, ctx).length, 0)
  assert.equal(translateV1Event({ type: "session.deleted", properties: { info: {} } }, ctx).length, 0)
  assert.equal(translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "file" } } }, ctx).length, 0)
  assert.equal(translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "patch" } } }, ctx).length, 0)
  assert.equal(translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "compaction" } } }, ctx).length, 0)
  const errorNamed = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: { name: "NamedError", detail: 1 } } }, ctx)
  assert.equal(errorNamed[0].data.error.type, "NamedError")
  const errorNull = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: null } }, ctx)
  assert.equal(errorNull[0].data.error.message, "Unknown error")
  const errorData = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: { data: { error: "data-error" } } } }, ctx)
  assert.equal(errorData[0].data.error.message, "data-error")
  const errorEmpty = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: {} } }, ctx)
  assert.equal(errorEmpty[0].data.error.message, "{}")
  const errorNumber = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: 5 } }, ctx)
  assert.equal(errorNumber[0].data.error.message, "5")
  const dataMessage = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: { data: { message: "dm" } } } }, ctx)
  assert.equal(dataMessage[0].data.error.message, "dm")
  const innerError = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: { error: { message: "em" } } } }, ctx)
  assert.equal(innerError[0].data.error.message, "em")
  const typedError = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: { type: "E", message: "m" } } }, ctx)
  assert.equal(typedError[0].data.error.type, "E")
  const messageUpdated = translateV1Event({ type: "message.updated", properties: { sessionID: "s1", info: { id: "m10", sessionID: "s1", role: "assistant", finish: "tool-calls" } } }, ctx)
  const messageEnded = messageUpdated.find((event) => event.type === "session.step.ended")
  assert.equal(messageEnded.data.finish, "tool-calls")
  assert.equal(messageEnded.data.rawFinish, "tool-calls")
  const providerOnly = translateV1Event({ type: "message.updated", properties: { sessionID: "s1", info: { id: "m11", sessionID: "s1", providerID: "p" } } }, ctx)
  assert.deepEqual(providerOnly[0].data.model, { providerID: "p", id: "" })
  const modelOnly = translateV1Event({ type: "message.updated", properties: { sessionID: "s1", info: { id: "m12", sessionID: "s1", modelID: "m" } } }, ctx)
  assert.deepEqual(modelOnly[0].data.model, { providerID: "", id: "m" })
  const errorInfo = translateV1Event({ type: "message.updated", properties: { sessionID: "s1", info: { id: "m13", sessionID: "s1", error: { name: "N" }, cost: 0 } } }, ctx)
  assert.equal(errorInfo[0].data.model, undefined)
  assert.equal(errorInfo.find((event) => event.type === "session.step.ended").data.finish, "error")
  assert.equal(errorInfo.find((event) => event.type === "session.execution.failed").data.error.type, "N")
  const costInfo = translateV1Event({ type: "message.updated", properties: { sessionID: "s1", info: { id: "m14", sessionID: "s1", finish: "stop", tokens: { input: 1 }, cost: 2 } } }, ctx)
  const costEnded = costInfo.find((event) => event.type === "session.step.ended")
  assert.equal(costEnded.data.cost, 2)
  assert.deepEqual(costEnded.data.tokens, { input: 1 })
  const retryNoNext = translateV1Event({ type: "session.status", properties: { sessionID: "s1", status: { type: "retry", attempt: 3, message: "r" } } }, ctx)
  assert.equal(retryNoNext.find((event) => event.type === "session.retry.scheduled").data.at >= 0, true)
  const toolById = translateV1Event({ type: "message.part.updated", properties: { part: { id: "tid", messageID: "m1", sessionID: "s1", type: "tool", tool: "bash", state: { status: "completed", metadata: "bad", title: "T" } } } }, ctx)
  assert.ok(kinds(toolById).includes("session.tool.success"))
  const textNoId = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "text" } } }, ctx)
  assert.ok(kinds(textNoId).includes("session.text.started"))
  const textHintEmpty = translateV1Event({ type: "message.part.updated", properties: { delta: "", part: { id: "p_empty", messageID: "m1", sessionID: "s1", type: "text", text: "new" } } }, ctx)
  assert.ok(kinds(textHintEmpty).includes("session.text.started"))
  const textNoIdWithText = translateV1Event({ type: "message.part.updated", properties: { part: { messageID: "m1", sessionID: "s1", type: "text", text: "abc" } } }, ctx)
  assert.deepEqual(kinds(textNoIdWithText), ["session.text.started", "session.text.delta"])
  const suffixHint = translateV1Event({ type: "message.part.updated", properties: { delta: "world", part: { id: "p_suffix", messageID: "m1", sessionID: "s1", type: "text", text: "hello world" } } }, ctx)
  assert.deepEqual(kinds(suffixHint), ["session.text.started", "session.text.delta"])
  assert.equal(suffixHint[1].data.delta, "world")
  const retryNoMessage = translateV1Event({ type: "session.status", properties: { sessionID: "s1", status: { type: "retry", attempt: 2 } } }, ctx)
  assert.equal(retryNoMessage.find((event) => event.type === "session.retry.scheduled").data.error.message, "Retrying")
  const completedInfo = translateV1Event({ type: "message.updated", properties: { sessionID: "s1", info: { id: "m15", sessionID: "s1", time: { completed: 5 } } } }, ctx)
  const completedEnded = completedInfo.find((event) => event.type === "session.step.ended")
  assert.equal(completedEnded.data.finish, "stop")
  assert.equal(completedEnded.data.rawFinish, "stop")
  const symbolError = translateV1Event({ type: "session.error", properties: { sessionID: "s1", error: Symbol("sym") } }, ctx)
  assert.equal("message" in symbolError[0].data.error, false)
  const updated = translateV1Event({ type: "session.updated", properties: { info: { id: "s1", title: "Renamed", time: { archived: 4 } } } }, ctx)
  assert.deepEqual(kinds(updated), ["session.renamed", "session.archived"])
  assert.deepEqual(translateV1Event({ type: "session.updated", properties: { info: { id: "s1" } } }, ctx), [])
  assert.deepEqual(kinds(translateV1Event({ type: "session.updated", properties: { info: { id: "s1", time: { archived: 0 } } } }, ctx)), [])
  assert.deepEqual(translateV1Event({ type: "message.updated", properties: { info: {} } }, ctx), [])
  ctx.busy.set("s1", true)
  assert.deepEqual(kinds(translateV1Event({ type: "session.status", properties: { sessionID: "s1", status: "idle" } }, ctx)), ["session.execution.succeeded"])
  const retryNoAttempt = translateV1Event({ type: "session.status", properties: { sessionID: "s1", status: { type: "retry" } } }, ctx)
  assert.deepEqual(kinds(retryNoAttempt), ["session.execution.started"])
})

test("v1Fetch aborts slow upstream responses", async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === "/big") { res.writeHead(200, { "content-type": "text/plain" }); res.end("x".repeat(100)); return }
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => { server.closeAllConnections?.(); server.close() })
  const target = { baseUrl: "http://127.0.0.1:" + server.address().port }
  await assert.rejects(v1Fetch(target, "/slow", { timeoutMs: 30 }), (error) => error.status === 504 && error.code === "upstream_timeout")
  await assert.rejects(v1Fetch(target, "/big", { maxBytes: 10 }), (error) => error.status === 502 && error.code === "response_too_large")
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => { throw new Error("") }
  try {
    await assert.rejects(v1Fetch(target, "/offline"), (error) => error.status === 502 && error.code === "upstream_unreachable" && /network error/.test(error.message))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("handleV1Request adapts the V1 API surface using a fake upstream", async (t) => {
  let failureMode = ""
  const upstream = http.createServer((req, res) => {
    const url = new URL(req.url, "http://up.local")
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString()
      req.resume()
      const send = (status, json) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)) }
      if (failureMode === "path404" && url.pathname === "/path") { send(404, { error: "missing" }); return }
      if (failureMode === "project-fail" && url.pathname === "/project/current") { send(500, {}); return }
      if (failureMode === "path-empty" && url.pathname === "/path") { send(200, {}); return }
      if (failureMode === "html" && url.pathname === "/config") { res.writeHead(200, { "content-type": "text/html" }); res.end("<html>v1 fallback</html>"); return }
      if (failureMode === "unauthorized") { send(401, { data: { message: "bad credentials" } }); return }
      if (failureMode === "event-fail" && url.pathname === "/global/event") { send(500, { error: "stream down" }); return }
      if (failureMode === "event-hang" && url.pathname === "/global/event") { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": open\n\n"); return }
      if (failureMode === "err-data" && url.pathname === "/config") { send(500, { data: { message: "data-error" } }); return }
      if (failureMode === "err-top" && url.pathname === "/config") { send(500, { message: "top-error" }); return }
      if (failureMode === "err-nested" && url.pathname === "/config") { send(500, { error: { message: "nested-error" } }); return }
      if (failureMode === "err-plain" && url.pathname === "/config") { res.writeHead(500, { "content-type": "text/plain" }); res.end("plain-error"); return }
      if (failureMode === "invalid-json" && url.pathname === "/config") { res.writeHead(200, { "content-type": "text/plain" }); res.end("not json"); return }
      if (failureMode === "huge-response" && url.pathname === "/session/huge/message") { res.writeHead(200, { "content-type": "application/json", "content-length": String(40 * 1024 * 1024) }); res.end(); return }
      if (failureMode === "experimental-list" && url.pathname === "/experimental/session") {
        send(200, [
          { id: "l1", title: "Alpha One", time: { updated: 1 } },
          { id: "l2", title: "Beta", time: { archived: 2, updated: 5 } },
          { id: "l3", title: "Child", parentID: "l1", time: { updated: 9 } },
          { id: "l4", title: "Alpha Two", time: { updated: 7 } },
        ])
        return
      }
      if (failureMode === "catalog-weird") {
        if (url.pathname === "/provider") { send(200, {}); return }
        if (url.pathname === "/agent" || url.pathname === "/command" || url.pathname === "/path") { send(200, {}); return }
      }
      if (failureMode === "vcs-weird") {
        if (url.pathname === "/vcs" || url.pathname === "/vcs/status" || url.pathname === "/vcs/diff") { send(200, {}); return }
      }
      if (failureMode === "form-reject-500" && url.pathname.startsWith("/question/") && url.pathname.endsWith("/reject")) { send(500, { error: "boom" }); return }
      if (url.pathname === "/question/q_ok/reject") { send(200, []); return }
      if (failureMode === "client-error" && url.pathname === "/config") { send(400, { error: { message: "bad config" } }); return }
      if (failureMode === "status-600" && url.pathname === "/config") { res.writeHead(600, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message: "odd status" } })); return }
      if (failureMode === "empty-error" && url.pathname === "/config") { res.writeHead(500); res.end(); return }
      if (failureMode === "redirect-config" && url.pathname === "/config") { res.writeHead(302, { location: "https://other.example/" }); res.end(); return }
      if (failureMode === "experimental-500" && url.pathname === "/experimental/session") { send(500, { error: "list failed" }); return }
      if (failureMode === "path-fail" && url.pathname === "/path") { send(500, { error: "path failed" }); return }
      if (failureMode === "path-null" && url.pathname === "/path") { send(200, null); return }
      if (failureMode === "path-worktree" && url.pathname === "/path") { send(200, { worktree: "/wt" }); return }
      if (failureMode === "catalog-null") {
        if (url.pathname === "/provider" || url.pathname === "/agent" || url.pathname === "/command") { send(200, null); return }
      }
      if (failureMode === "session-weird" && url.pathname === "/experimental/session") { send(200, {}); return }
      if (failureMode === "session-fallback-weird" && url.pathname === "/session") { send(200, {}); return }
      if (failureMode === "experimental-list-edge" && url.pathname === "/experimental/session") { send(200, [{ id: "e1" }, { id: "e2", title: "Edge" }]); return }
      if (failureMode === "catalog-min") {
        if (url.pathname === "/provider") { send(200, { all: [{ id: "p" }] }); return }
        if (url.pathname === "/agent") { send(200, [{ name: "minimal" }]); return }
        if (url.pathname === "/command") { send(200, [{ name: "cmd" }]); return }
      }
      if (failureMode === "health-null" && url.pathname === "/global/health") { send(200, null); return }
      if (failureMode === "permission-weird" && url.pathname === "/permission") { send(200, {}); return }
      if (failureMode === "question-weird" && url.pathname === "/question") { send(200, {}); return }
      if (failureMode === "foreign-list" && url.pathname === "/permission") { send(200, [{ id: "p_foreign", sessionID: "s_other", title: "Other" }]); return }
      if (failureMode === "foreign-list" && url.pathname === "/question") { send(200, [{ id: "q_foreign", sessionID: "s_other", questions: [{ question: "Other" }] }]); return }
      if (failureMode === "files-weird" && url.pathname === "/file") { send(200, {}); return }
      if (failureMode === "messages-weird" && url.pathname.includes("/message")) { send(200, {}); return }
      if (failureMode === "session-diff-object" && url.pathname.endsWith("/diff")) { send(200, {}); return }
      if (failureMode === "vcs-null" && url.pathname === "/vcs") { send(200, null); return }
      if (failureMode === "mcp-null" && url.pathname === "/mcp") { send(200, null); return }
      if (failureMode === "event-weird" && url.pathname === "/global/event") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write("data: text-frame\n\n")
        res.write("data: [1]\n\n")
        res.end()
        return
      }
      if (url.pathname === "/experimental/session") { send(404, { error: "not found" }); return }
      if (url.pathname === "/project/current" && url.searchParams.get("fail") === "1") { send(500, {}); return }
      if (url.pathname === "/global/health") { send(200, { version: "1.18.3", healthy: true }); return }
      if (url.pathname === "/path") { send(200, { directory: "/work", worktree: "/work", home: "/home/u", state: "running", config: "/cfg" }); return }
      if (url.pathname === "/project/current") { send(200, { id: "prj_1", name: "Project" }); return }
      if (url.pathname === "/config") { send(200, { theme: "dark" }); return }
      if (url.pathname === "/provider") {
        if (failureMode === "provider-weird") {
          send(200, { all: [{ id: "p3", models: { m1: { variants: { fast: true }, limit: null, cost: null, reasoning: false, tool_call: false, status: "beta" }, bad: null } }, { id: "p4", models: [] }], connected: "bad", default: "bad" })
          return
        }
        if (failureMode === "default-fallback") {
          send(200, { all: [{ id: "p1", name: "Provider 1", models: { m1: { name: "Model 1", reasoning: false, tool_call: false } } }, { id: "p2" }], connected: ["p2"], default: { p1: "m1" } })
          return
        }
        if (failureMode === "default-none") {
          send(200, { all: [{ id: "p1", name: "Provider 1", models: { m1: { name: "Model 1" } } }], connected: [], default: { p9: "m9" } })
          return
        }
        send(200, { all: [{ id: "p1", name: "Provider 1", models: { m1: { name: "Model 1", reasoning: true, tool_call: true, variants: { fast: { level: 1 } }, limit: { context: 100 }, cost: { input: 1, output: 2 }, capabilities: { x: true } }, bad: null }, source: "api", env: ["KEY"] }, { id: "p2" }], connected: ["p1"], default: { p1: "m1" } })
        return
      }
      if (url.pathname === "/agent") { send(200, [{ name: "build", description: "Builder", mode: "primary", native: true, color: "blue" }, { name: "hidden", hidden: true }]); return }
      if (url.pathname === "/command") { send(200, [{ name: "cmd", description: "Command", agent: "build", source: "user" }]); return }
      if (url.pathname === "/session" && req.method === "GET") { send(200, [{ id: "s1", title: "One", directory: "/work", time: { created: 1, updated: 2 } }, { id: "s2", title: "Two", time: { archived: 3, updated: 4 } }, { id: "s3", parentID: "s1", time: { updated: 1 } }, { id: "s4", title: "Four", directory: "/work", time: { updated: 5 } }]); return }
      if (url.pathname === "/session" && req.method === "POST") { send(200, { id: "s_new", title: "Created", directory: "/work" }); return }
      if (url.pathname === "/session/s_files/message") {
        send(200, [
          {
            info: { id: "u_file", sessionID: "s_files", role: "user", time: { created: 1 }, agent: "build", model: { providerID: "p1", modelID: "m1" } },
            parts: [
              { type: "text", text: "look at these" },
              { type: "file", filename: "shot.png", mime: "image/png", url: "data:image/png;base64,AAAA" },
              { type: "file", name: "remote.txt", mime: "text/plain", url: "https://example.test/remote.txt" },
            ],
          },
          {
            info: { id: "a_file", sessionID: "s_files", role: "assistant", time: { created: 2, completed: 3 }, agent: "build", providerID: "p1", modelID: "m1", finish: "stop", cost: 2, tokens: { input: 1 } },
            parts: [
              { type: "text", text: "answer", time: { start: 1, end: 2 } },
              { type: "text", text: "" },
              { type: "reasoning", text: "why" },
              { type: "tool", callID: "call_text", tool: "bash", state: { status: "completed", input: { cmd: "ls" }, metadata: { exit: 0 }, time: { start: 1, end: 2 }, output: { content: "stdout" } } },
              { type: "tool", id: "call_array", name: "weird", state: { status: "completed", output: ["line", { type: "text", text: "object" }, 7], time: { start: 1 } } },
              { type: "tool", callID: "call_output", tool: "raw", state: { status: "completed", output: { output: "plain" } } },
              { type: "tool", callID: "call_json", tool: "json", state: { status: "completed", output: { alpha: 1 } } },
              { type: "tool", callID: "call_number", tool: "num", state: { status: "error", output: 42, error: "bad tool" } },
              { type: "file", filename: "image.png", mime: "image/png", url: "data:image/png;base64,BBBB" },
              { type: "file", mime: "image/png" },
              { type: "file", mime: "text/plain", url: "https://example.test/no.txt" },
              { type: "patch" },
              { type: "compaction" },
            ],
          },
        ])
        return
      }
      if (url.pathname === "/session/s_plain/message") {
        send(200, [
          {},
          { info: { id: "u_min", sessionID: "s_plain", role: "user" }, parts: [{ type: "file", url: "data:x", mime: "" }] },
          {
            info: { id: "a_min", sessionID: "s_plain", role: "assistant", mode: "plan" },
            parts: [
              { type: "reasoning" },
              { type: "file", mime: "text/plain", url: "https://example.test/plain.txt" },
              { type: "patch" },
              { type: "compaction" },
              { type: "text", text: "", time: { start: 1, end: 2 } },
              { type: "tool", tool: "mystery", state: {} },
            ],
          },
          { info: { id: "a_plain", sessionID: "s_plain", role: "assistant" }, parts: null },
          { info: { id: "u_text", sessionID: "s_plain", role: "user" }, parts: [{ type: "text", text: "hello" }] },
          { info: { id: "u_model", sessionID: "s_plain", role: "user", model: { providerID: "p", modelID: "m" } }, parts: [] },
          {
            info: { id: "a_edge", sessionID: "s_plain", role: "assistant", error: { message: "bad" }, time: { created: 5 } },
            parts: [
              { type: "text", text: "timed", time: { start: 1, end: 2 } },
              { type: "reasoning", text: "r", time: { start: 1, end: 2 } },
              { type: "tool" },
              { type: "tool", name: "named", state: { title: "Title", status: "completed", time: { start: 1 }, metadata: "bad" } },
              { type: "text", text: "no-time" },
            ],
          },
          { info: { id: "u_edge", sessionID: "s_plain", role: "user", model: { providerID: "p", id: "legacy" } }, parts: [{ type: "text" }, { type: "text", text: "x" }] },
        ])
        return
      }
      if (url.pathname.startsWith("/session/") && url.pathname.endsWith("/message")) { send(200, []); return }
      if (url.pathname.startsWith("/session/") && url.pathname.endsWith("/diff")) { send(200, [{ file: "a.txt" }]); return }
      if (url.pathname.endsWith("/fork") || url.pathname.endsWith("/revert")) { send(200, { id: "ses_1", title: "Forked", directory: "/work" }); return }
      if (url.pathname.includes("/revert")) { send(200, { id: "ses_1", title: "Forked", directory: "/work" }); return }
      if (url.pathname.startsWith("/question/") && url.pathname.endsWith("/reject") && url.pathname.includes("gone")) { send(404, { error: "gone" }); return }
      if (url.pathname === "/session/s_plain" && req.method === "GET") { send(200, { id: "s_plain", project: { id: "proj_1" }, title: "Plain", location: { directory: "/plain" }, parentID: "parent_1", time: { created: 1, updated: 2 } }); return }
      if (url.pathname === "/session/s_wrapped" && req.method === "GET") { send(200, { info: { id: "s_wrapped", title: "Wrapped", directory: "/wrapped", time: { created: 5, updated: 6 } } }); return }
      if (url.pathname === "/session/s_null" && req.method === "GET") { send(200, null); return }
      if (url.pathname.startsWith("/session/")) {
        let parsed = null
        try { parsed = body ? JSON.parse(body) : null } catch { parsed = null }
        if (req.method === "GET") send(200, { id: decodeURIComponent(url.pathname.split("/").pop()), title: "Session", directory: "/work", time: { created: 1, updated: 2 } })
        else if (req.method === "PATCH") send(200, { id: "s_new", title: parsed?.title || "Renamed", directory: "/work", time: { archived: parsed?.archived ? 5 : null } })
        else send(200, { ok: true })
        return
      }
      if (url.pathname === "/permission" && req.method === "GET") {
        send(200, [
          null,
          "bad",
          { id: "p1", sessionID: "s_new", type: "bash", title: "Run", metadata: {}, time: { created: 1 } },
          { id: "p2", sessionID: "s_new", permission: { patterns: "bad", metadata: null, message: "m" }, pattern: "x" },
          { id: "p3", sessionID: "s_new", resources: ["a", 4, "b"], message: "hi" },
          { sessionID: "s_new" },
          { id: "p4" },
          { id: "p4", sessionID: "s_new", patterns: ["x", 2, "y"] },
          { id: "p5", sessionID: "s_new", resources: ["z"], metadata: "bad", title: "Title" },
          { id: "p6", sessionID: "s_new", pattern: "glob" },
          { id: "p7", sessionID: "s_new", metadata: { a: 1 } },
          { id: "p8", sessionID: "s_new", metadata: { x: 1 }, permission: { metadata: null } },
        ])
        return
      }
      if (url.pathname === "/question" && req.method === "GET") {
        send(200, [
          null,
          { id: "q1", sessionID: "s_new", questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "first" }, { label: "B" }] }] },
          { id: "q2", sessionID: "s_new", questions: [{ question: "Multi?", multiple: true, options: [{ label: "X", description: "x" }, { bad: true }, { label: "Y" }] }] },
          { id: "q3", questions: [{ question: "No session" }] },
          { id: "q4", sessionID: "s_new", questions: "bad" },
          { id: "q5", question: { id: "q5", sessionID: "s_new", questions: [{ options: [{ label: "A" }] }] } },
        ])
        return
      }
      if (url.pathname === "/question") { send(200, []); return }
      if (url.pathname === "/file" || url.pathname === "/file/content") {
        if (url.pathname === "/file/content") {
          if (url.searchParams.get("path")?.endsWith(".png")) send(200, { type: "binary", content: Buffer.from("png").toString("base64"), mime: "image/png" })
          else if (url.searchParams.get("path")?.endsWith(".bin")) send(200, { type: "binary", content: Buffer.from("bin").toString("base64"), mime: "text/html" })
          else if (url.searchParams.get("path")?.endsWith(".raw")) send(200, { type: "binary", content: Buffer.from("raw").toString("base64"), mime: "" })
          else if (url.searchParams.get("path")?.endsWith(".weird")) send(200, { type: "weird", content: 5 })
          else if (url.searchParams.get("path")?.endsWith(".notype")) send(200, { content: "plain" })
          else if (url.searchParams.get("path")?.endsWith(".textonly")) send(200, { text: "text-only" })
          else if (url.searchParams.get("path")?.endsWith(".rawempty")) send(200, { type: "binary", content: null, mime: "image/png" })
          else send(200, { type: "text", content: "hello file" })
        } else {
          send(200, [{ name: "file.txt" }, { path: "/work/dir/", type: "directory" }, { name: "" }])
        }
        return
      }
      if (url.pathname === "/vcs") { send(200, { branch: "main", default_branch: "master" }); return }
      if (url.pathname === "/vcs/status") { send(200, [{ file: "a" }]); return }
      if (url.pathname === "/vcs/diff") { send(200, [{ file: "a" }]); return }
      if (url.pathname === "/mcp") { send(200, { one: { status: "connected" }, two: "raw" }); return }
      if (url.pathname === "/global/event") {
        res.writeHead(200, { "content-type": "text/event-stream" })
        res.write("data: {\"type\":\"session.created\",\"properties\":{\"info\":{\"id\":\"s1\"}}}\n\n")
        res.end()
        return
      }
      send(200, { ok: true, url: req.url, body })
    })
  })
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  let target = { baseUrl: "http://127.0.0.1:" + upstream.address().port, authHeader: "Basic test" }
  const adapter = http.createServer((req, res) => {
    handleV1Request(req, res, target, req.url, { debug() {}, warn() {}, error() {}, info() {} }).catch((error) => {
      res.writeHead(500, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: String(error?.message || error) }))
    })
  })
  await new Promise((resolve) => adapter.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    adapter.closeAllConnections?.()
    adapter.close()
    upstream.closeAllConnections?.()
    upstream.close()
  })
  const base = "http://127.0.0.1:" + adapter.address().port
  const call = async (method, path, body) => {
    const response = await fetch(base + path, { method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body: body !== undefined ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined })
    const text = await response.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch { json = text }
    return { status: response.status, json, text, headers: response.headers }
  }

  assert.equal((await call("GET", "/api/info")).json.version, "1.18.3")
  const location = await call("GET", "/api/location")
  assert.equal(location.json.directory, "/work")
  assert.equal(location.json.state, "running")
  assert.equal(location.json.config, "/cfg")
  failureMode = "project-fail"
  const locationWithoutProject = await call("GET", "/api/location")
  assert.equal(locationWithoutProject.status, 200)
  assert.equal(locationWithoutProject.json.project, undefined)
  failureMode = "path-empty"
  const emptyLocation = await call("GET", "/api/location")
  assert.equal(emptyLocation.status, 200)
  assert.equal(emptyLocation.json.directory, "")
  assert.equal(emptyLocation.json.worktree, "")
  assert.equal(emptyLocation.json.home, "")
  assert.equal(emptyLocation.json.state, "")
  assert.equal(emptyLocation.json.config, "")
  failureMode = null
  assert.equal(location.json.project.id, "prj_1")
  assert.equal((await call("GET", "/api/config")).json.data.theme, "dark")
  const models = await call("GET", "/api/model")
  assert.equal(models.json.data[0].variants[0].id, "fast")
  assert.equal((await call("GET", "/api/model/default")).json.data.id, "m1")
  const providers = await call("GET", "/api/provider")
  assert.equal(providers.json.data[0].connected, true)
  assert.equal((await call("GET", "/api/agent")).json.data.length, 1)
  assert.equal((await call("GET", "/api/agent")).json.data[0].color, "blue")
  assert.equal((await call("GET", "/api/command")).json.data[0].name, "cmd")
  assert.deepEqual((await call("GET", "/api/skill")).json.data, [])
  assert.equal((await call("GET", "/api/integration")).json.data[0].methods[0].id, "key")
  assert.equal((await call("POST", "/api/integration/p1/connect/key", {})).status, 400)
  assert.equal((await call("POST", "/api/integration/p1/connect/key", { key: "secret" })).json.data.integrationID, "p1")
  assert.equal((await call("POST", "/api/integration/p1/connect/oauth")).json.data.status, "unsupported")
  assert.equal((await call("GET", "/api/credential")).json.data[0].id, "p1")
  assert.equal((await call("DELETE", "/api/credential/p1")).json.ok, true)
  assert.equal((await call("POST", "/api/credential/p1/activate", {})).json.ok, true)
  assert.equal((await call("GET", "/api/credential/p1")).json.data.id, "p1")
  const permissions = (await call("GET", "/api/permission/request")).json.data
  assert.equal(permissions.length, 8)
  assert.equal(permissions[1].message, "m")
  assert.deepEqual(permissions[2].resources, ["a", "b"])
  assert.deepEqual(permissions[3].resources, ["x", "y"])
  assert.equal(permissions[4].action, "Title")
  assert.deepEqual(permissions[5].resources, ["glob"])
  assert.deepEqual(permissions[6].metadata, { a: 1 })
  assert.deepEqual(permissions[7].metadata, { x: 1 })
  assert.deepEqual((await call("GET", "/api/permission/saved")).json.data, [])
  assert.equal((await call("GET", "/api/permission/saved/p1")).json.ok, true)
  assert.equal((await call("GET", "/api/form")).json.data.length, 4)

  const sessions = await call("GET", "/api/session")
  assert.equal(sessions.json.data.length, 2)
  assert.equal((await call("GET", "/api/session?archived=true")).json.data[0].id, "s2")
  assert.equal((await call("GET", "/api/session?parentID=s1")).json.data.length, 1)
  assert.equal((await call("GET", "/api/session?search=one")).json.data.length, 1)
  const created = await call("POST", "/api/session", { title: "Created", location: { directory: "/work" }, model: { providerID: "p1", id: "m1" }, agent: "build" })
  assert.equal(created.json.data.id, "s_new")
  assert.equal((await call("GET", "/api/session/s_new")).json.data.id, "s_new")
  assert.equal((await call("PATCH", "/api/session/s_new", { title: "Renamed", archived: true })).json.data.title, "Renamed")
  assert.deepEqual((await call("GET", "/api/session/s_new/message")).json.data, [])
  assert.equal((await call("POST", "/api/session/s_new/prompt", {})).status, 400)
  await call("POST", "/api/session/s_new/prompt", { text: "Hello", files: [{ uri: "data:image/png;base64,AA", name: "x.png" }, { url: "http://example.test/f", filename: "f.bin" }, { mime: "text/plain" }] })
  await call("POST", "/api/session/s_new/command", { name: "cmd", text: "arg", files: [{ uri: "data:text/plain;base64,QQ==" }] })
  await call("POST", "/api/session/s_new/interrupt", {})
  await call("POST", "/api/session/s_new/compact", {})
  assert.equal((await call("POST", "/api/session/s_new/fork", {})).json.data.id, "ses_1")
  assert.equal((await call("POST", "/api/session/s_new/revert/stage", { messageID: "m1", partID: "p1" })).json.data.id, "ses_1")
  assert.equal((await call("POST", "/api/session/s_new/revert/commit", {})).json.ok, true)
  assert.equal((await call("DELETE", "/api/session/s_new/revert")).json.ok, true)
  assert.deepEqual((await call("GET", "/api/session/s_new/diff?messageID=m1")).json.data, [{ file: "a.txt" }])
  assert.equal((await call("POST", "/api/session/s_new/model", { model: { providerID: "p1", id: "m1" } })).json.data.model.id, "m1")
  assert.equal((await call("POST", "/api/session/s_new/agent", { agent: "build" })).json.data.agent, "build")
  assert.equal((await call("GET", "/api/session/s_new/permission")).json.data.length, 8)
  const fixtureMessages = await call("GET", "/api/session/s_files/message")
  assert.equal(fixtureMessages.json.data.length, 2)
  const [userFixture, assistantFixture] = fixtureMessages.json.data
  assert.equal(userFixture.type, "user")
  assert.equal(userFixture.files.length, 2)
  assert.equal(userFixture.files[0].data, "data:image/png;base64,AAAA")
  assert.equal(userFixture.files[1].name, "remote.txt")
  assert.equal(userFixture.files[1].data, undefined)
  assert.equal(assistantFixture.type, "assistant")
  const assistantTypes = assistantFixture.content.map((part) => part.type)
  assert.ok(assistantTypes.includes("text"))
  assert.ok(assistantTypes.includes("reasoning"))
  assert.ok(assistantTypes.includes("tool"))
  assert.ok(assistantTypes.includes("image"))
  assert.equal(assistantFixture.content.filter((part) => part.type === "tool").length, 5)
  const firstTool = assistantFixture.content.find((part) => part.type === "tool" && part.id === "call_text")
  assert.equal(firstTool.state.content[0].text, "stdout")
  const errorTool = assistantFixture.content.find((part) => part.type === "tool" && part.id === "call_number")
  assert.equal(errorTool.state.status, "error")
  assert.equal(errorTool.state.error.message, "bad tool")
  const plainMessages = await call("GET", "/api/session/s_plain/message")
  assert.equal(plainMessages.json.data.length, 8)
  const [emptyMessage, userMinimal, assistantMinimal, assistantPlain] = plainMessages.json.data
  assert.equal(emptyMessage.type, "assistant")
  assert.equal(userMinimal.type, "user")
  assert.equal(userMinimal.files.length, 1)
  assert.equal(userMinimal.files[0].name, "file")
  assert.equal(userMinimal.files[0].data, "data:x")
  assert.equal(assistantMinimal.agent, "plan")
  assert.equal(assistantMinimal.content.some((part) => part.type === "tool"), true)
  assert.equal(assistantPlain.content.length, 0)
  assert.equal(plainMessages.json.data[4].type, "user")
  assert.equal(plainMessages.json.data[4].files, undefined)
  assert.deepEqual(plainMessages.json.data[5].model, { providerID: "p", id: "m" })
  const edgeMessage = plainMessages.json.data.find((message) => message.id === "a_edge")
  const edgeUser = plainMessages.json.data.find((message) => message.id === "u_edge")
  assert.equal(edgeMessage.error.message, "bad")
  assert.equal(edgeMessage.content[0].time.completed, 2)
  assert.equal(edgeMessage.content[1].time.completed, 2)
  assert.equal(edgeMessage.content[2].name, "tool")
  assert.equal(edgeMessage.content[3].name, "named")
  assert.equal(edgeMessage.content[3].state.title, "Title")
  assert.equal(edgeMessage.content[3].time.created, 1)
  assert.equal(edgeMessage.content[3].state.time.start, 1)
  assert.equal(edgeMessage.content[4].text, "no-time")
  assert.equal(edgeUser.text, "\n\nx")
  assert.deepEqual(edgeUser.model, { providerID: "p", id: "legacy" })
  assert.deepEqual(edgeMessage.content[3].state.metadata, {})
  const plainSession = await call("GET", "/api/session/s_plain")
  assert.equal(plainSession.json.data.projectID, "proj_1")
  assert.equal(plainSession.json.data.location.directory, "/plain")
  assert.equal(plainSession.json.data.parentID, "parent_1")
  const wrappedSession = await call("GET", "/api/session/s_wrapped")
  assert.equal(wrappedSession.json.data.id, "s_wrapped")
  assert.equal(wrappedSession.json.data.location.directory, "/wrapped")
  const nullSession = await call("GET", "/api/session/s_null")
  assert.equal(nullSession.json.data.title, "")
  assert.equal(nullSession.json.data.location.directory, "")
  failureMode = "default-fallback"
  assert.equal((await call("GET", "/api/model/default")).json.data.id, "m1")
  failureMode = "default-none"
  assert.equal((await call("GET", "/api/model/default")).json.data.id, "m1")
  failureMode = "provider-weird"
  const weirdModels = (await call("GET", "/api/model")).json.data
  assert.equal(weirdModels.length, 1)
  assert.equal(weirdModels[0].name, "m1")
  assert.equal(weirdModels[0].limit.context, 0)
  assert.equal(weirdModels[0].reasoning, false)
  assert.equal(weirdModels[0].toolCall, false)
  assert.equal(weirdModels[0].status, "beta")
  assert.equal((await call("GET", "/api/model/default")).json.data.id, "m1")
  failureMode = ""
  assert.equal((await call("POST", "/api/session/s_new/permission/r1/reply", { decision: "always" })).json.ok, true)
  assert.equal((await call("POST", "/api/session/s_new/permission/r1/reply", { decision: "reject", message: "no" })).json.ok, true)
  assert.equal((await call("POST", "/api/session/s_new/permission/r1/reply", { decision: "once" })).json.ok, true)
  assert.equal((await call("GET", "/api/session/s_new/form")).json.data.length, 3)
  assert.equal((await call("POST", "/api/session/s_new/form/q1/reply", { answer: { q0: "A" } })).json.ok, true)
  assert.equal((await call("POST", "/api/session/s_new/form/q2/reply", { answer: { q0: ["a", null, "b"], q1: true, q2: null, q3: 5 } })).json.ok, true)
  assert.equal((await call("POST", "/api/session/s_new/form/q3/reply", { answer: { foo: ["x", null], bar: true } })).json.ok, true)
  assert.equal((await call("DELETE", "/api/session/s_new/form/gone")).json.ok, true)
  assert.equal((await call("DELETE", "/api/session/s_new/form/q_ok")).json.ok, true)
  assert.deepEqual((await call("GET", "/api/session/s_new/inbox")).json.data, [])
  assert.equal((await call("DELETE", "/api/session/s_new/inbox/i1")).json.ok, true)
  assert.equal((await call("PATCH", "/api/session/s_new/inbox/i1", { delivery: "queue" })).json.ok, true)
  assert.equal((await call("GET", "/api/experimental/session/s_new/context/usage")).json.data, null)
  assert.equal((await call("GET", "/api/experimental/session/s_new/export")).json.data.messagesV2.length, 0)
  assert.equal((await call("DELETE", "/api/session/s_new")).json.ok, true)
  assert.equal((await call("POST", "/api/session", {})).json.data.id, "s_new")
  assert.equal((await call("GET", "/api/session/s_nope")).json.data.id, "s_nope")

  assert.equal((await call("GET", "/api/fs/list?location[directory]=/work/src")).json.data[0].path, "file.txt")
  assert.equal((await call("GET", "/api/fs/read/notes.txt?location[directory]=/work")).text, "hello file")
  assert.equal((await call("GET", "/api/fs/read/logo.png?location[directory]=/work")).headers.get("content-type"), "image/png")
  assert.equal((await call("GET", "/api/fs/read/data.bin?location[directory]=/work")).headers.get("content-type"), "application/octet-stream")
  assert.deepEqual((await call("GET", "/api/fs/find?query=x")).json.data, [])
  assert.equal((await call("POST", "/api/experimental/fs/write")).status, 501)
  assert.equal((await call("GET", "/api/vcs")).json.data.branch.current, "main")
  assert.deepEqual((await call("GET", "/api/vcs/status")).json.data, [{ file: "a" }])
  assert.deepEqual((await call("GET", "/api/vcs/branch")).json.data, ["main"])
  assert.deepEqual((await call("GET", "/api/vcs/diff?mode=branch&context=5")).json.data, [{ file: "a" }])
  assert.deepEqual((await call("GET", "/api/worktree")).json.data, [])
  assert.equal((await call("GET", "/api/mcp")).json.data[0].status, "connected")
  assert.deepEqual((await call("GET", "/api/session/active")).json, { data: {} })
  assert.deepEqual((await call("GET", "/api/session/s_none/permission")).json.data, [])
  assert.deepEqual((await call("GET", "/api/session/s_none/form")).json.data, [])
  assert.equal((await call("GET", "/api/pty")).status, 501)
  assert.equal((await call("GET", "/api/other")).status, 501)
  const stream = await call("GET", "/api/event")
  assert.match(stream.text, /session\.created/)
  assert.match(stream.text, /server\.connected/)
  assert.match(stream.text, /provider\.updated/)
  target.heartbeatMs = 30
  failureMode = "event-hang"
  const heartbeatAbort = new AbortController()
  const heartbeatResponse = await fetch(base + "/api/event", { signal: heartbeatAbort.signal })
  assert.equal(heartbeatResponse.status, 200)
  const heartbeatReader = heartbeatResponse.body.getReader()
  const heartbeatDecoder = new TextDecoder()
  let heartbeatText = ""
  const heartbeatDeadline = Date.now() + 1000
  while (Date.now() < heartbeatDeadline && !heartbeatText.includes(": heartbeat")) {
    const { value, done } = await heartbeatReader.read()
    if (done) break
    heartbeatText += heartbeatDecoder.decode(value, { stream: true })
  }
  assert.match(heartbeatText, /: heartbeat/)
  heartbeatAbort.abort()
  delete target.heartbeatMs
  failureMode = null
  assert.equal((await call("POST", "/api/session", "not-json")).status, 400)
  assert.equal((await call("POST", "/api/session", "[1,2]")).status, 400)
  assert.equal((await call("POST", "/api/session")).json.data.id, "s_new")
  failureMode = "path404"
  assert.equal((await call("GET", "/api/location")).status, 404)
  failureMode = "html"
  assert.equal((await call("GET", "/api/config")).status, 404)
  failureMode = "unauthorized"
  assert.equal((await call("GET", "/api/config")).status, 401)
  assert.deepEqual((await call("GET", "/api/model")).json.data, [])
  assert.deepEqual((await call("GET", "/api/agent")).json.data, [])
  assert.deepEqual((await call("GET", "/api/command")).json.data, [])
  assert.deepEqual((await call("GET", "/api/provider")).json.data, [])
  failureMode = "event-fail"
  const failedStream = await call("GET", "/api/event")
  assert.match(failedStream.text, /server\.connected/)
  assert.doesNotMatch(failedStream.text, /session\.created/)
  for (const [mode, expected] of [["err-data", "data-error"], ["err-top", "top-error"], ["err-nested", "nested-error"], ["err-plain", "plain-error"]]) {
    failureMode = mode
    const failed = await call("GET", "/api/config")
    assert.equal(failed.status, 500)
    assert.equal(failed.json.error.message, expected)
  }
  failureMode = "invalid-json"
  const invalidJson = await call("GET", "/api/config")
  assert.equal(invalidJson.status, 200)
  assert.equal(invalidJson.json.data, null)
  failureMode = "huge-response"
  const huge = await call("GET", "/api/session/huge/message")
  assert.equal(huge.status, 502)
  assert.equal(huge.json.error.code, "response_too_large")
  failureMode = ""
  const originalTarget = target
  target = { baseUrl: "http://127.0.0.1:1", authHeader: "Basic test" }
  try {
    const unreachable = await call("GET", "/api/config")
    assert.equal(unreachable.status, 502)
    assert.equal(unreachable.json.error.code, "upstream_unreachable")
  } finally {
    target = originalTarget
  }
  const malformed = await call("GET", "/api/session/%E0%A4%A")
  assert.equal(malformed.status, 502)
  assert.equal(malformed.json.error.code, "upstream_error")
  const wrongMethods = [
    ["POST", "/api/form"], ["PUT", "/api/session"], ["PATCH", "/api/session"],
    ["POST", "/api/fs/list"], ["GET", "/api/experimental/fs/write"],
    ["POST", "/api/vcs"], ["POST", "/api/vcs/status"], ["POST", "/api/vcs/branch"], ["POST", "/api/vcs/diff"],
    ["POST", "/api/worktree"], ["POST", "/api/mcp"], ["POST", "/api/fs/find"],
    ["GET", "/api/session/s_new/prompt"], ["GET", "/api/session/s_new/command"],
    ["GET", "/api/session/s_new/interrupt"], ["GET", "/api/session/s_new/model"], ["GET", "/api/session/s_new/agent"],
    ["POST", "/api/session/s_new/permission"], ["POST", "/api/session/s_new/form"],
    ["GET", "/api/session/s_new/form/q1/reply"], ["POST", "/api/session/s_new/revert"],
    ["GET", "/api/session/s_new/inbox/i1"], ["PUT", "/api/session/s_new/diff"],
    ["POST", "/api/permission/request"], ["POST", "/api/session/active"],
  ]
  for (const [method, endpoint] of wrongMethods) {
    const wrong = await call(method, endpoint)
    assert.ok(wrong.status >= 400, method + " " + endpoint + " returned " + wrong.status)
  }
  const moreWrongMethods = [
    ["POST", "/api/event"], ["PUT", "/api/info"], ["PUT", "/api/location"], ["POST", "/api/config"],
    ["POST", "/api/model"], ["POST", "/api/model/default"], ["POST", "/api/provider"], ["POST", "/api/agent"],
    ["POST", "/api/command"], ["POST", "/api/skill"], ["POST", "/api/integration"], ["GET", "/api/integration/p1/connect/key"],
    ["POST", "/api/credential"], ["PUT", "/api/credential/p1"], ["PUT", "/api/credential/p1/activate"],
    ["POST", "/api/permission/saved"], ["PUT", "/api/session/s_new"], ["PUT", "/api/session/s_new/credential"],
    ["POST", "/api/session/s_new/message"], ["GET", "/api/session/s_new/interrupt"], ["GET", "/api/session/s_new/compact"],
    ["GET", "/api/session/s_new/fork"], ["POST", "/api/session/s_new/revert"], ["DELETE", "/api/session/s_new/revert/stage"],
    ["GET", "/api/session/s_new/permission/r1/reply"], ["GET", "/api/session/s_new/form/q1"], ["POST", "/api/session/s_new/inbox"],
    ["PUT", "/api/session/s_new/inbox/i1"], ["POST", "/api/experimental/session/s_new/context/usage"],
    ["POST", "/api/experimental/session/s_new/export"], ["POST", "/api/fs/read/notes.txt"],
  ]
  for (const [method, endpoint] of moreWrongMethods) {
    const wrong = await call(method, endpoint)
    assert.ok(wrong.status >= 400, method + " " + endpoint + " returned " + wrong.status)
  }
  assert.equal((await call("POST", "/api/session/s_new/model", { model: { providerID: "p1", modelID: "m2", variant: "fast" } })).status, 200)
  assert.equal((await call("POST", "/api/session/s_new/prompt", {
    text: "",
    files: [
      { uri: "data:image/png;base64,AAA", name: "a.png" },
      { url: "https://example.test/no-mime" },
      { mime: "text/plain" },
    ],
  })).status, 200)
  assert.equal((await call("POST", "/api/session/s_new/prompt", { files: [{ name: "only-name" }] })).status, 400)
  assert.equal((await call("POST", "/api/session/s_new/command", {
    name: "cmd",
    files: [
      { uri: "data:text/plain;base64,QQ==" },
      { url: "https://example.test/f", mime: "text/plain" },
      { name: "no-url" },
    ],
  })).status, 200)
  assert.equal((await call("POST", "/api/session/s_new/model", {})).json.data.model, null)
  assert.equal((await call("POST", "/api/session/s_new/agent", {})).json.data.agent, null)
  assert.equal((await call("PATCH", "/api/session/s_new", { archived: false })).status, 200)
  assert.equal((await call("POST", "/api/session/s_new/fork", { before: "m1" })).status, 200)
  assert.equal((await call("POST", "/api/session/s_new/revert/stage", { messageID: "m1" })).status, 200)
  failureMode = "experimental-list"
  assert.equal((await call("GET", "/api/session?search=alpha&limit=1")).json.data[0].id, "l4")
  assert.equal((await call("GET", "/api/session?archived=true")).json.data[0].id, "l2")
  assert.equal((await call("GET", "/api/session?parentID=l1")).json.data[0].id, "l3")
  assert.equal((await call("GET", "/api/session?parentID=null")).json.data.length, 2)
  assert.equal((await call("GET", "/api/session?parentID=true")).json.data.length, 3)
  assert.ok((await call("GET", "/api/session?limit=-1")).json.data.length >= 1)
  failureMode = "catalog-weird"
  assert.deepEqual((await call("GET", "/api/model")).json.data, [])
  assert.equal((await call("GET", "/api/model/default")).json.data, null)
  assert.deepEqual((await call("GET", "/api/provider")).json.data, [])
  assert.deepEqual((await call("GET", "/api/agent")).json.data, [])
  assert.deepEqual((await call("GET", "/api/command")).json.data, [])
  assert.deepEqual((await call("GET", "/api/integration")).json.data, [])
  assert.deepEqual((await call("GET", "/api/credential")).json.data, [])
  failureMode = "vcs-weird"
  assert.equal((await call("GET", "/api/vcs")).json.data.branch.current, null)
  assert.deepEqual((await call("GET", "/api/vcs/status")).json.data, [])
  assert.deepEqual((await call("GET", "/api/vcs/branch")).json.data, [])
  assert.deepEqual((await call("GET", "/api/vcs/diff")).json.data, [])
  failureMode = "form-reject-500"
  assert.equal((await call("DELETE", "/api/session/s_new/form/boom")).status, 500)
  failureMode = ""
  assert.equal((await call("GET", "/api/fs/list")).status, 200)
  assert.equal((await call("GET", "/api/fs/list?location[directory]=/outside")).status, 200)
  assert.equal((await call("GET", "/api/fs/read/data.raw?location[directory]=/work")).headers.get("content-type"), "application/octet-stream")
  assert.equal((await call("GET", "/api/fs/read/data.weird?location[directory]=/work")).status, 200)
  assert.equal((await call("POST", "/api/experimental/fs/write", "x".repeat(3000))).status, 501)
  assert.equal((await call("GET", "/api/experimental/session/s_files/export")).json.data.messagesV2.length, 2)
  assert.equal((await call("POST", "/api/session/s_new/form/q4/reply", { answer: null })).json.ok, true)
  assert.equal((await call("POST", "/api/session/s_new/form/q5/reply", { answer: { q0: true, q1: false, q2: 0 } })).json.ok, true)
  failureMode = "empty-error"
  const emptyError = await call("GET", "/api/config")
  assert.equal(emptyError.status, 500)
  assert.match(emptyError.json.error.message, /HTTP 500/)
  failureMode = "redirect-config"
  assert.equal((await call("GET", "/api/config")).status, 502)
  const savedTarget = target
  target = { baseUrl: savedTarget.baseUrl }
  try {
    assert.equal((await call("GET", "/api/info")).status, 200)
  } finally {
    target = savedTarget
  }
  failureMode = "path-null"
  const nullLocation = await call("GET", "/api/location")
  assert.equal(nullLocation.status, 200, JSON.stringify(nullLocation.json))
  assert.equal(nullLocation.json.directory, "")
  assert.equal((await call("GET", "/api/fs/list")).status, 200)
  assert.equal((await call("GET", "/api/fs/read/data.raw")).status, 200)
  failureMode = "path-worktree"
  const worktreeLocation = await call("GET", "/api/location")
  assert.equal(worktreeLocation.json.directory, "/wt")
  assert.equal(worktreeLocation.json.worktree, "/wt")
  failureMode = "path-fail"
  assert.equal((await call("GET", "/api/session")).status, 200)
  failureMode = "experimental-500"
  assert.equal((await call("GET", "/api/session")).status, 500)
  failureMode = "catalog-null"
  const catalogNull = await call("GET", "/api/model")
  assert.equal(catalogNull.status, 200)
  assert.deepEqual((await call("GET", "/api/model")).json.data, [])
  assert.equal((await call("GET", "/api/model/default")).json.data, null)
  assert.deepEqual((await call("GET", "/api/provider")).json.data, [])
  assert.deepEqual((await call("GET", "/api/agent")).json.data, [])
  assert.deepEqual((await call("GET", "/api/command")).json.data, [])
  assert.deepEqual((await call("GET", "/api/integration")).json.data, [])
  assert.deepEqual((await call("GET", "/api/credential")).json.data, [])
  failureMode = "health-null"
  assert.equal((await call("GET", "/api/info")).json.version, "unknown")
  failureMode = "permission-weird"
  assert.deepEqual((await call("GET", "/api/permission/request")).json.data, [])
  assert.deepEqual((await call("GET", "/api/session/s_new/permission")).json.data, [])
  failureMode = "question-weird"
  assert.deepEqual((await call("GET", "/api/form")).json.data, [])
  assert.deepEqual((await call("GET", "/api/session/s_new/form")).json.data, [])
  failureMode = "client-error"
  const clientError = await call("GET", "/api/config")
  assert.equal(clientError.status, 400)
  assert.equal(clientError.json.error.code, "upstream_error")
  failureMode = "status-600"
  assert.equal((await call("GET", "/api/config")).status, 502)
  failureMode = "foreign-list"
  assert.deepEqual((await call("GET", "/api/session/s_new/permission")).json.data, [])
  assert.deepEqual((await call("GET", "/api/session/s_new/form")).json.data, [])
  failureMode = "messages-weird"
  assert.deepEqual((await call("GET", "/api/session/s_new/message")).json.data, [])
  assert.deepEqual((await call("GET", "/api/experimental/session/s_new/export")).json.data.messagesV2, [])
  failureMode = "session-diff-object"
  assert.deepEqual((await call("GET", "/api/session/s_new/diff")).json.data, [])
  failureMode = "vcs-null"
  assert.equal((await call("GET", "/api/vcs")).json.data.branch.current, null)
  failureMode = "mcp-null"
  assert.deepEqual((await call("GET", "/api/mcp")).json.data, [])
  failureMode = "session-weird"
  assert.deepEqual((await call("GET", "/api/session")).json.data, [])
  failureMode = "session-fallback-weird"
  assert.deepEqual((await call("GET", "/api/session")).json.data, [])
  failureMode = "experimental-list-edge"
  assert.equal((await call("GET", "/api/session?parentID=true")).json.data.length, 2)
  assert.equal((await call("GET", "/api/session?search=edge")).json.data.length, 1)
  failureMode = "catalog-min"
  const minimalAgents = (await call("GET", "/api/agent")).json.data
  assert.equal(minimalAgents[0].hidden, false)
  assert.equal(minimalAgents[0].native, false)
  const minimalCommands = (await call("GET", "/api/command")).json.data
  assert.equal(minimalCommands[0].description, "")
  failureMode = "files-weird"
  assert.deepEqual((await call("GET", "/api/fs/list?location[directory]=/work")).json.data, [])
  failureMode = null
  const originalTargetBase = target.baseUrl
  target.baseUrl = "http://127.0.0.1:1"
  assert.deepEqual((await call("GET", "/api/model")).json.data, [])
  assert.deepEqual((await call("GET", "/api/agent")).json.data, [])
  assert.deepEqual((await call("GET", "/api/command")).json.data, [])
  target.baseUrl = originalTargetBase
  failureMode = "event-weird"
  assert.match((await call("GET", "/api/event")).text, /server\.connected/)
  failureMode = ""
  assert.equal((await call("GET", "/api/fs/read/data.notype?location[directory]=/work")).text, "plain")
  assert.equal((await call("GET", "/api/fs/read/data.textonly?location[directory]=/work")).text, "text-only")
  assert.equal((await call("GET", "/api/fs/read/data.rawempty?location[directory]=/work")).text, "")
  assert.equal((await call("POST", "/api/session/s_missing/model", { model: { providerID: "p", modelID: "m" } })).status, 200)
  assert.equal((await call("POST", "/api/session/s_missing/agent", { agent: "a" })).status, 200)
  assert.equal((await call("POST", "/api/session/s_missing2/agent", { agent: "a" })).status, 200)
  assert.equal((await call("POST", "/api/session/s_nostate/prompt", { text: "hi" })).status, 200)
  assert.equal((await call("POST", "/api/session/s_nostate2/command", { name: "cmd" })).status, 200)
  assert.equal((await call("POST", "/api/session/s_new/form/q6/reply", { answer: { custom: true } })).json.ok, true)
  assert.equal((await call("POST", "/api/session/s_new/form/q7/reply", { answer: { q0: null, q1: [null, "x"], q2: "v" } })).json.ok, true)
  assert.equal((await call("POST", "/api/session/s_new/form/q8/reply", { answer: { custom: ["a", null], other: null } })).json.ok, true)
})
