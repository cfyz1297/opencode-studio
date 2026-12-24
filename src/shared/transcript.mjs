// Pure projection of OpenCode 2.6 session events onto the transcript state.
// The server projects the same events into stored messages; doing it client-side lets the UI
// show deltas immediately and fall back to a snapshot reload when the stream reconnects.

export function createTranscriptState() {
  return { messages: [], inbox: [], busy: false, compaction: null, lastError: null, reload: false }
}

export function ensureMessage(state, id, factory) {
  let message = state.messages.find((item) => item.id === id)
  if (!message) {
    message = factory()
    state.messages.push(message)
  }
  return message
}

function ensureAssistant(state, data, created) {
  return ensureMessage(state, data.assistantMessageID, () => ({
    id: data.assistantMessageID,
    type: "assistant",
    metadata: {},
    time: { created: data.started ?? created },
    agent: data.agent,
    model: data.model,
    content: [],
  }))
}

function nthPart(message, type, ordinal) {
  let seen = -1
  for (let i = 0; i < message.content.length; i++) {
    if (message.content[i].type === type) {
      seen += 1
      if (seen === ordinal) return message.content[i]
    }
  }
  return null
}

function ensureTextPart(message, type, ordinal) {
  let part = nthPart(message, type, ordinal)
  if (!part) {
    part = type === "text" ? { type: "text", text: "" } : { type: "reasoning", text: "" }
    message.content.push(part)
  }
  return part
}

function toolPart(message, callID) {
  return message.content.find((part) => part.type === "tool" && part.id === callID) ?? null
}

function addToolPart(message, data, created) {
  let part = toolPart(message, data.id)
  if (!part) {
    part = { type: "tool", id: data.id, name: data.name, executed: false, native: {}, time: { created }, state: { status: "streaming", input: "" } }
    message.content.push(part)
  }
  return part
}

export function applyAssistantContentEvent(message, event, created) {
  const { type, data } = event
  switch (type) {
    case "session.text.started":
      ensureTextPart(message, "text", data.ordinal ?? 0).text = ""
      return true
    case "session.text.delta": {
      const part = ensureTextPart(message, "text", data.ordinal ?? 0)
      part.text += data.delta ?? ""
      return true
    }
    case "session.text.ended": {
      const part = ensureTextPart(message, "text", data.ordinal ?? 0)
      part.text = data.text ?? part.text
      if (data.native !== undefined) part.native = data.native
      return true
    }
    case "session.reasoning.started": {
      const part = ensureTextPart(message, "reasoning", data.ordinal ?? 0)
      part.text = ""
      if (data.native !== undefined) part.native = data.native
      part.time = { created }
      return true
    }
    case "session.reasoning.delta": {
      const part = ensureTextPart(message, "reasoning", data.ordinal ?? 0)
      part.text += data.delta ?? ""
      return true
    }
    case "session.reasoning.ended": {
      const part = ensureTextPart(message, "reasoning", data.ordinal ?? 0)
      part.text = data.text ?? part.text
      part.time = { ...(part.time ?? { created }), completed: created }
      return true
    }
    case "session.tool.input.started":
      addToolPart(message, data, created)
      return true
    case "session.tool.input.delta": {
      const part = addToolPart(message, data, created)
      if (part.state.status === "streaming") part.state.input += data.delta ?? ""
      return true
    }
    case "session.tool.input.ended": {
      const part = addToolPart(message, data, created)
      if (part.state.status === "streaming") part.state.input = data.text ?? ""
      return true
    }
    case "session.tool.called": {
      const part = addToolPart(message, data, created)
      if (data.executed !== undefined) part.executed = data.executed
      if (data.native !== undefined) part.native = data.native
      part.time = { ...(part.time ?? {}), ran: created }
      part.state = { status: "running", input: data.input ?? {}, metadata: {} }
      return true
    }
    case "session.tool.durable": {
      const part = toolPart(message, data.id)
      if (part && part.state.status === "running") part.state.data = data.data
      return true
    }
    case "session.tool.progress": {
      const part = toolPart(message, data.id)
      if (part && part.state.status === "running") part.state.metadata = { ...(part.state.metadata ?? {}), ...(data.metadata ?? {}) }
      return true
    }
    case "session.tool.success": {
      const part = toolPart(message, data.id)
      if (!part || part.state.status !== "running") return false
      part.executed = data.executed === true || part.executed === true
      if (data.native) part.native = { ...(part.native ?? {}), ...data.native }
      part.time = { ...(part.time ?? {}), completed: created }
      part.state = { status: "completed", input: part.state.input, content: data.content ?? [], ...(data.metadata === undefined ? {} : { metadata: data.metadata }) }
      return true
    }
    case "session.tool.failed": {
      const part = toolPart(message, data.id)
      if (!part || (part.state.status !== "running" && part.state.status !== "streaming")) return false
      part.executed = data.executed === true || part.executed === true
      if (data.native) part.native = { ...(part.native ?? {}), ...data.native }
      part.time = { ...(part.time ?? {}), completed: created }
      part.state = {
        status: "error",
        input: part.state.status === "streaming" ? {} : part.state.input,
        error: data.error ?? { type: "unknown", message: "Tool failed" },
        ...(data.content === undefined ? {} : { content: data.content }),
        ...(data.metadata === undefined ? {} : { metadata: data.metadata }),
      }
      return true
    }
    default:
      return false
  }
}

// Applies one /api/event payload. Returns true when transcript state changed.
export function applyTranscriptEvent(state, event) {
  const type = event?.type
  const data = event?.data ?? {}
  const created = event?.created ?? Date.now()
  switch (type) {
    case "session.inbox.enqueued": {
      const item = { id: data.inboxID, type: data.item?.type, payload: data.item?.payload, delivery: data.item?.delivery, time: { created } }
      state.inbox = [...state.inbox.filter((entry) => entry.id !== item.id), item]
      return true
    }
    case "session.inbox.delivered":
    case "session.inbox.cancelled":
      state.inbox = state.inbox.filter((entry) => entry.id !== data.inboxID)
      return true
    case "session.inbox.delivery.changed":
      state.inbox = state.inbox.map((entry) => (entry.id === data.inboxID ? { ...entry, delivery: data.delivery } : entry))
      return true
    case "session.execution.started":
      state.busy = true
      state.lastError = null
      return true
    case "session.execution.failed":
      state.busy = false
      state.lastError = data.error ?? null
      state.reload = true
      return true
    case "session.execution.succeeded":
    case "session.execution.interrupted":
      state.busy = false
      state.reload = true
      return true
    case "session.idle":
      state.busy = false
      return true
    case "session.step.started": {
      state.busy = true
      ensureAssistant(state, data, created)
      return true
    }
    case "session.step.first-token": {
      const message = state.messages.find((item) => item.id === data.assistantMessageID)
      if (message) message.time = { ...(message.time ?? {}), firstToken: created }
      return Boolean(message)
    }
    case "session.step.streamed": {
      const message = state.messages.find((item) => item.id === data.assistantMessageID)
      if (message) message.time = { ...(message.time ?? {}), streamed: created }
      return Boolean(message)
    }
    case "session.step.ended": {
      const message = state.messages.find((item) => item.id === data.assistantMessageID)
      if (!message) return false
      message.time = { ...(message.time ?? {}), completed: created }
      message.finish = data.finish
      message.rawFinish = data.rawFinish
      if (data.native !== undefined) message.native = data.native
      if (data.cost !== undefined) message.cost = data.cost
      if (data.tokens !== undefined) message.tokens = data.tokens
      message.retry = undefined
      return true
    }
    case "session.step.failed": {
      const message = state.messages.find((item) => item.id === data.assistantMessageID)
      if (!message || message.time?.completed !== undefined) return false
      message.time = { ...(message.time ?? {}), completed: created }
      message.finish = data.finish ?? "error"
      message.rawFinish = data.rawFinish
      message.error = data.error
      message.retry = undefined
      if (data.cost !== undefined) message.cost = data.cost
      if (data.tokens !== undefined) message.tokens = data.tokens
      return true
    }
    case "session.retry.scheduled": {
      const message = state.messages.find((item) => item.id === data.assistantMessageID)
      if (!message) return false
      message.retry = { attempt: data.attempt, at: data.at, error: data.error }
      return true
    }
    case "session.text.started":
    case "session.text.delta":
    case "session.text.ended":
    case "session.reasoning.started":
    case "session.reasoning.delta":
    case "session.reasoning.ended":
    case "session.tool.input.started":
    case "session.tool.input.delta":
    case "session.tool.input.ended":
    case "session.tool.called":
    case "session.tool.durable":
    case "session.tool.progress":
    case "session.tool.success":
    case "session.tool.failed": {
      const message = ensureAssistant(state, data, created)
      return applyAssistantContentEvent(message, event, created)
    }
    case "session.compaction.started":
      state.compaction = { status: "running", reason: data.reason, inputID: data.inputID, text: "" }
      return true
    case "session.compaction.delta": {
      if (!state.compaction) state.compaction = { status: "running", text: "" }
      state.compaction.text += data.text ?? ""
      return true
    }
    case "session.compaction.ended":
    case "session.compaction.failed":
      state.compaction = null
      state.reload = true
      return true
    case "session.synthetic":
    case "session.skill.activated":
    case "session.shell.started":
    case "session.shell.ended":
    case "session.revert.staged":
    case "session.revert.cleared":
    case "session.revert.committed":
    case "session.moved":
    case "session.model.selected":
    case "session.agent.selected":
      state.reload = true
      return false
    default:
      return false
  }
}

export function sortMessages(messages) {
  return [...messages].sort((a, b) => {
    const left = a.time?.created ?? 0
    const right = b.time?.created ?? 0
    if (left !== right) return left - right
    return String(a.id).localeCompare(String(b.id))
  })
}

export function mergeMessages(existing, incoming) {
  const byId = new Map()
  for (const message of existing) byId.set(message.id, message)
  for (const message of incoming) byId.set(message.id, message)
  return sortMessages([...byId.values()])
}

export function messageText(message) {
  if (!message) return ""
  if (typeof message.text === "string") return message.text
  if (!Array.isArray(message.content)) return ""
  return message.content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("")
}
