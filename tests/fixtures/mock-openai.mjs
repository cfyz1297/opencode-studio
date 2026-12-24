import http from "node:http"

const PORT = Number(process.env.MOCK_PORT || process.argv[2] || 9100)

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    req.on("data", (chunk) => chunks.push(chunk))
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
  })
}

function toolCallFor(text, toolNames) {
  const has = (name) => toolNames.size === 0 || toolNames.has(name)
  if (/run echo/i.test(text)) {
    const name = toolNames.has("bash") ? "bash" : "shell"
    if (has(name)) return { id: "call_" + name + "_" + Date.now(), type: "function", function: { name, arguments: JSON.stringify({ command: "echo mock-hello" }) } }
  }
  if (/ask me/i.test(text)) {
    if (has("question")) {
      return {
        id: "call_question_" + Date.now(), type: "function",
        function: { name: "question", arguments: JSON.stringify({ questions: [{ question: "Which color?", header: "Color", options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }] }] }) },
      }
    }
  }
  return null
}

const server = http.createServer(async (req, res) => {
  const body = req.method === "POST" ? await readBody(req) : ""
  if (req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model", created: 1, owned_by: "mock" }] }))
    return
  }
  if (!req.url?.includes("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" })
    res.end("{}")
    return
  }
  let payload
  try { payload = JSON.parse(body || "{}") } catch { payload = {} }
  const messages = Array.isArray(payload.messages) ? payload.messages : []
  const last = messages[messages.length - 1] || {}
  const lastUser = [...messages].reverse().find((message) => message.role === "user")
  const userText = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content || "")
  const lastTool = last.role === "tool"
  const wantsSlow = /slow answer/i.test(userText) && !lastTool
  let text = /show code/i.test(userText) ? "Here is code:\n\n```js\nconsole.log('copy-ok')\n```" : "Hello from mock!"
  let toolCall = null
  if (lastTool) {
    const content = typeof last.content === "string" ? last.content : JSON.stringify(last.content || "")
    text = "Done with tool. " + content.slice(0, 120)
  } else {
    const toolNames = new Set((Array.isArray(payload.tools) ? payload.tools : []).map((tool) => tool?.function?.name || tool?.name).filter(Boolean))
    toolCall = toolCallFor(userText, toolNames)
    if (toolCall) text = ""
  }
  const created = Math.floor(Date.now() / 1000)
  const usage = { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
  if (!payload.stream) {
    const message = toolCall ? { role: "assistant", content: null, tool_calls: [toolCall] } : { role: "assistant", content: text }
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion", created, model: payload.model || "mock-model", choices: [{ index: 0, message, finish_reason: toolCall ? "tool_calls" : "stop" }], usage }))
    return
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
  let closed = false
  res.on("close", () => { closed = true })
  const send = (delta, finish = null, extra = {}) => {
    if (closed) return
    res.write("data: " + JSON.stringify({ id: "chatcmpl-mock", object: "chat.completion.chunk", created, model: payload.model || "mock-model", choices: [{ index: 0, delta, finish_reason: finish }], ...extra }) + "\n\n")
  }
  if (wantsSlow) {
    const chunks = ["Slow ", "answer ", "streaming ", "now."]
    send({ role: "assistant", content: chunks[0] })
    let index = 1
    const timer = setInterval(() => {
      if (closed) { clearInterval(timer); return }
      if (index < chunks.length) { send({ content: chunks[index] }); index += 1; return }
      clearInterval(timer)
      send({}, "stop", { usage })
      if (!closed) { res.write("data: [DONE]\n\n"); res.end() }
    }, 350)
    return
  }
  if (toolCall) {
    send({ role: "assistant", content: null, tool_calls: [{ index: 0, ...toolCall }] }, "tool_calls", { usage })
  } else {
    send({ role: "assistant", content: text }, "stop", { usage })
  }
  res.write("data: [DONE]\n\n")
  res.end()
})

server.listen(PORT, "127.0.0.1", () => {
  process.stdout.write("mock-openai listening on " + PORT + "\n")
})

for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 500) })
