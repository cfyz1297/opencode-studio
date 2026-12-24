// Incremental Server-Sent Events parser. Works in the browser, Node and tests.
// Handles CRLF, multi-line data, comments/heartbeats and split chunks.

export class SseParser {
  constructor(onEvent) {
    this.onEvent = onEvent
    this.buffer = ""
  }

  push(chunk) {
    this.buffer += chunk
    let boundary
    while ((boundary = this.buffer.search(/\r?\n\r?\n/)) !== -1) {
      const match = /\r?\n\r?\n/.exec(this.buffer.slice(boundary))
      const raw = this.buffer.slice(0, boundary)
      this.buffer = this.buffer.slice(boundary + match[0].length)
      this.#emit(raw)
    }
  }

  flush() {
    if (this.buffer.trim()) this.#emit(this.buffer)
    this.buffer = ""
  }

  #emit(raw) {
    let event = "message"
    let id
    const data = []
    for (const line of raw.split(/\r?\n/)) {
      if (line === "" || line.startsWith(":")) continue
      const colon = line.indexOf(":")
      const field = colon === -1 ? line : line.slice(0, colon)
      let value = colon === -1 ? "" : line.slice(colon + 1)
      if (value.startsWith(" ")) value = value.slice(1)
      if (field === "data") data.push(value)
      else if (field === "event") event = value
      else if (field === "id") id = value
    }
    if (data.length === 0) return
    const payload = data.join("\n")
    const parsed = event === "message" || event === "message"
      ? (() => { try { return JSON.parse(payload) } catch { return payload } })()
      : payload
    this.onEvent({ event, id, data: parsed, raw: payload })
  }
}

export function parseSseText(text) {
  const events = []
  const parser = new SseParser((event) => events.push(event))
  parser.push(text)
  parser.flush()
  return events
}
