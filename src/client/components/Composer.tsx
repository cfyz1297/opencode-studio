import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ArrowUp, Bot, ChevronDown, File as FileIcon, Image as ImageIcon, Loader2, Mic, Paperclip, Square, X, CornerDownLeft, ListPlus } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc, ocUrl } from "../api"
import { cn, fileToDataUrl, formatNumber } from "../util"
import { IconButton, Spinner, Button } from "./ui"
import ModelPicker from "./ModelPicker"

const MAX_FILE_BYTES = 20 * 1024 * 1024
const MAX_TOTAL_BYTES = 40 * 1024 * 1024

interface Attachment {
  id: string
  name: string
  mime: string
  size: number
  uri: string
}

function useSpeechRecognition() {
  const [listening, setListening] = useState(false)
  const recognitionRef = useRef<any>(null)
  const supported = typeof window !== "undefined" && Boolean((window as any).SpeechRecognition || (window as any).webkitSpeechRecognition)
  const stop = useCallback(() => {
    try { recognitionRef.current?.stop() } catch { /* ignore */ }
    setListening(false)
  }, [])
  const start = useCallback((language: string, onText: (text: string, final: boolean) => void) => {
    const Recognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
    if (!Recognition) return false
    try {
      const recognition = new Recognition()
      recognition.lang = language === "ru" ? "ru-RU" : "en-US"
      recognition.interimResults = true
      recognition.continuous = false
      recognition.onresult = (event: any) => {
        let interim = ""
        let finalText = ""
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const result = event.results[i]
          if (result.isFinal) finalText += result[0].transcript
          else interim += result[0].transcript
        }
        onText(finalText || interim, Boolean(finalText))
      }
      recognition.onend = () => setListening(false)
      recognition.onerror = () => setListening(false)
      recognitionRef.current = recognition
      recognition.start()
      setListening(true)
      return true
    } catch { setListening(false); return false }
  }, [])
  return { supported, listening, start, stop }
}

export default function Composer({ sessionId, className = "" }: { sessionId: string | null; className?: string }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const key = sessionId || "new"
  const text = chat.drafts[key] || ""
  const setText = (value: string) => chat.setDraft(key, value)
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [sending, setSending] = useState(false)
  const [modelOpen, setModelOpen] = useState(false)
  const [agentOpen, setAgentOpen] = useState(false)
  const [sendMode, setSendMode] = useState<"steer" | "queue">("steer")
  const [commandIndex, setCommandIndex] = useState(0)
  const [mentionIndex, setMentionIndex] = useState(0)
  const [mentions, setMentions] = useState<any[]>([])
  const [mentionQuery, setMentionQuery] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const agentWrapRef = useRef<HTMLDivElement>(null)
  const speechBaseRef = useRef("")

  const activeSession = sessionId ? chat.sessionCache[sessionId] : null
  const activeSessionLive = sessionId ? chat.sessions.find((session) => session.id === sessionId) : null
  const transcript = sessionId ? chat.transcripts[sessionId] : null
  const busy = Boolean(sessionId && (transcript?.busy || chat.runtime[sessionId]?.busy || chat.activeIds[sessionId]))
  const workspace = (sessionId && (activeSession?.location?.directory || activeSessionLive?.location?.directory)) || chat.workspace || chat.location?.directory || ""
  const modelRef = chat.modelRef
  const currentModel = useMemo(() => chat.models.find((model) => modelRef && model.providerID === modelRef.providerID && (model.modelID || model.id) === modelRef.id), [chat.models, modelRef])
  const primaryAgents = useMemo(() => chat.agents.filter((agent) => agent.mode !== "subagent" && !agent.hidden), [chat.agents])
  const currentAgent = primaryAgents.find((agent) => agent.id === chat.agentId)

  const clientCommands = useMemo(() => [
    { name: "new", description: t("New chat"), client: true, action: () => { chat.selectSession(null); window.location.hash = "#/" } },
    { name: "stop", description: t("Stop run"), client: true, action: () => { if (sessionId) chat.interrupt(sessionId) } },
    { name: "compact", description: t("Compact"), client: true, action: () => { if (sessionId) chat.compact(sessionId) } },
    { name: "files", description: t("Files"), client: true, action: () => { window.location.hash = "#/files" } },
    { name: "terminal", description: t("Terminal"), client: true, action: () => { window.location.hash = "#/terminal" } },
    { name: "settings", description: t("Settings"), client: true, action: () => { window.location.hash = "#/settings" } },
  ], [sessionId, t])

  const serverCommands = useMemo(() => chat.commands.map((command: any) => ({ name: command.name, description: command.description || "", client: false })), [chat.commands])
  const slashMatch = /^\/([^\s]*)$/.exec(text)
  const slashQuery = slashMatch ? slashMatch[1] : null
  const availableCommands = useMemo(() => {
    if (slashQuery === null) return []
    const query = slashQuery.toLowerCase()
    return [...clientCommands, ...serverCommands].filter((command) => command.name.toLowerCase().startsWith(query)).slice(0, 12)
  }, [slashQuery, clientCommands, serverCommands])
  useEffect(() => { setCommandIndex(0) }, [slashQuery])

  const mentionOpen = mentionQuery !== null && mentions.length > 0
  useEffect(() => {
    if (mentionQuery === null) { setMentions([]); return }
    const connId = chat.connectionId
    if (!connId) return
    let cancelled = false
    const timer = setTimeout(async () => {
      try {
        const response = await oc(connId, "GET", "/api/fs/find", { query: { query: mentionQuery, limit: 8, ...(workspace ? { location: { directory: workspace } } : {}) } })
        if (!cancelled) { setMentions(Array.isArray(response?.data) ? response.data : []); setMentionIndex(0) }
      } catch { if (!cancelled) setMentions([]) }
    }, 160)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [mentionQuery, workspace, chat.connectionId])

  useEffect(() => {
    setAttachments([]); setAgentOpen(false); setCommandIndex(0); setMentionQuery(null)
    const element = textareaRef.current
    // Focusing on touch devices opens the on-screen keyboard every time the user switches chats.
    if (element && window.matchMedia?.("(pointer: fine)").matches) element.focus()
  }, [sessionId])

  useEffect(() => {
    if (!agentOpen) return
    const onPointerDown = (event: PointerEvent) => {
      if (agentWrapRef.current && !agentWrapRef.current.contains(event.target as Node)) setAgentOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setAgentOpen(false) }
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("keydown", onKeyDown)
    return () => { document.removeEventListener("pointerdown", onPointerDown); document.removeEventListener("keydown", onKeyDown) }
  }, [agentOpen])

  const resize = () => {
    const element = textareaRef.current
    if (!element) return
    element.style.height = "auto"
    element.style.height = Math.min(220, element.scrollHeight) + "px"
  }
  useEffect(() => { resize() }, [text])

  const addFiles = async (files: File[]) => {
    if (!files.length) return
    let total = attachments.reduce((sum, item) => sum + item.size, 0)
    const next: Attachment[] = []
    for (const file of files) {
      if (file.size > MAX_FILE_BYTES) { app.toast("error", file.name + " — " + t("File is too large")); continue }
      if (total + file.size > MAX_TOTAL_BYTES) { app.toast("error", t("Attachments") + ": " + t("File is too large")); break }
      try {
        const uri = await fileToDataUrl(file)
        next.push({ id: Math.random().toString(36).slice(2), name: file.name || (file.type.startsWith("image/") ? "image.png" : "file"), mime: file.type || "application/octet-stream", size: file.size, uri })
        total += file.size
      } catch { app.toast("error", file.name + " — " + t("Something went wrong")) }
    }
    if (next.length) setAttachments((previous) => [...previous, ...next])
  }

  const speech = useSpeechRecognition()
  const toggleSpeech = () => {
    if (speech.listening) { speech.stop(); return }
    if (!speech.supported) { app.toast("info", t("Voice input is not supported in this browser")); return }
    speechBaseRef.current = text
    const started = speech.start(app.prefs.language, (spoken, final) => {
      const joined = (speechBaseRef.current + (speechBaseRef.current && !speechBaseRef.current.endsWith(" ") ? " " : "") + spoken)
      setText(joined)
      if (final) speechBaseRef.current = joined
    })
    if (!started) app.toast("error", t("Voice input is not supported in this browser"))
  }

  const chooseCommand = (command: any) => {
    if (command.client) {
      setText("")
      command.action()
      return
    }
    setText("/" + command.name + " ")
    setCommandIndex(0)
    textareaRef.current?.focus()
  }

  const insertMention = (file: any) => {
    const path = file.path || file.name || ""
    const cursor = textareaRef.current?.selectionStart ?? text.length
    const before = text.slice(0, cursor)
    const after = text.slice(cursor)
    const replaced = before.replace(/(^|\s)@([^\s@]*)$/, (_, prefix) => prefix + "@" + path + " ")
    const next = replaced + after
    setText(next)
    setMentionQuery(null)
    setTimeout(() => textareaRef.current?.focus(), 0)
  }

  const send = async (forcedDelivery?: "steer" | "queue") => {
    if (sending) return
    const value = text.trim()
    if (!value && attachments.length === 0) return
    setSending(true)
    try {
      let targetSession = sessionId
      let createdSessionId: string | null = null
      if (!targetSession) {
        if (!workspace) { app.toast("error", t("Working directory is required")); return }
        const created = await chat.createSession({ directory: workspace, model: modelRef || undefined, agent: chat.agentId, activate: false })
        targetSession = created.id
        createdSessionId = created.id
      } else if (modelRef) {
        // Keep the selected model/agent in sync with the active session before a new turn.
        const sessionModel = activeSession?.model
        if (!sessionModel || sessionModel.providerID !== modelRef.providerID || (sessionModel.id || sessionModel.modelID) !== modelRef.id || (sessionModel.variant || "") !== (modelRef.variant || "")) {
          await oc(chat.connectionId!, "POST", "/api/session/" + encodeURIComponent(targetSession) + "/model", { body: { model: modelRef } }).catch(() => {})
        }
        if (activeSession?.agent && activeSession.agent !== chat.agentId) {
          await oc(chat.connectionId!, "POST", "/api/session/" + encodeURIComponent(targetSession) + "/agent", { body: { agent: chat.agentId } }).catch(() => {})
        }
      }
      try {
        const files = attachments.map((attachment) => ({ uri: attachment.uri, name: attachment.name }))
        const commandMatch = /^\/([A-Za-z0-9_.-]+)(?:\s+([\s\S]*))?$/.exec(value)
        const known = commandMatch ? serverCommands.find((command: any) => command.name === commandMatch[1]) : null
        const delivery = forcedDelivery || sendMode
        if (known) {
          await chat.sendCommand(targetSession, { name: known.name, text: commandMatch?.[2] || "", files, ...(busy ? { delivery } : {}) })
        } else {
          await chat.sendPrompt(targetSession, { text: value, files, ...(busy ? { delivery } : {}) })
        }
      } catch (error) {
        // Keep the draft and attachments on screen when the first prompt of a new chat fails.
        if (createdSessionId) await chat.deleteSession(createdSessionId).catch(() => {})
        throw error
      }
      if (createdSessionId) {
        chat.selectSession(createdSessionId).catch(() => {})
        window.history.replaceState(null, "", "#/chat/" + encodeURIComponent(createdSessionId))
        window.dispatchEvent(new Event("hashchange"))
      }
      setText("")
      setAttachments([])
    } catch (error: any) {
      app.toast("error", error?.message || t("Message failed to send"))
    } finally {
      setSending(false)
    }
  }

  const stop = async () => {
    if (!sessionId) return
    try { await chat.interrupt(sessionId) } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (availableCommands.length > 0) {
      if (event.key === "ArrowDown") { event.preventDefault(); setCommandIndex((index) => (index + 1) % availableCommands.length); return }
      if (event.key === "ArrowUp") { event.preventDefault(); setCommandIndex((index) => (index - 1 + availableCommands.length) % availableCommands.length); return }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) { event.preventDefault(); chooseCommand(availableCommands[commandIndex]); return }
      if (event.key === "Escape") { event.preventDefault(); setText(""); return }
    }
    if (mentionOpen) {
      if (event.key === "ArrowDown") { event.preventDefault(); setMentionIndex((index) => (index + 1) % mentions.length); return }
      if (event.key === "ArrowUp") { event.preventDefault(); setMentionIndex((index) => (index - 1 + mentions.length) % mentions.length); return }
      if (event.key === "Tab" || event.key === "Enter") { event.preventDefault(); insertMention(mentions[mentionIndex]); return }
      if (event.key === "Escape") { event.preventDefault(); setMentionQuery(null); return }
    }
    const enterSends = app.prefs.enterToSend ? !event.shiftKey : event.metaKey || event.ctrlKey
    if (event.key === "Enter" && (enterSends || event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      send()
    }
  }

  const onInput = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.target.value
    setText(value)
    const cursor = event.target.selectionStart ?? value.length
    const before = value.slice(0, cursor)
    const match = /(?:^|\s)@([^\s@]*)$/.exec(before)
    setMentionQuery(match ? match[1] : null)
  }

  const modelLabel = currentModel ? (currentModel.name || currentModel.id) : modelRef ? modelRef.providerID + "/" + modelRef.id : t("No model selected")
  const agentLabel = currentAgent?.name || chat.agentId || t("Agent")
  const hasContent = Boolean(text.trim() || attachments.length > 0)

  return (
    <div className={cn("composer", className)} onDragOver={(event) => { event.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)} onDrop={(event) => { event.preventDefault(); setDragging(false); addFiles(Array.from(event.dataTransfer.files || [])) }}>
      {dragging ? <div className="composer-drop">{t("Paste or drop files here")}</div> : null}
      {availableCommands.length > 0 ? (
        <div className="composer-popup" role="listbox">
          <div className="composer-popup-title">{t("Commands")}</div>
          {availableCommands.map((command: any, index: number) => (
            <button key={(command.client ? "c:" : "s:") + command.name} type="button" role="option" aria-selected={index === commandIndex} className={cn("composer-popup-item", index === commandIndex && "is-active")} onMouseEnter={() => setCommandIndex(index)} onClick={() => chooseCommand(command)}>
              <span className="command-name">/{command.name}</span>
              <span className="command-desc">{command.description}</span>
              {command.client ? <span className="command-tag">{t("local")}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {mentionOpen ? (
        <div className="composer-popup" role="listbox">
          <div className="composer-popup-title">{t("Mention a file")}</div>
          {mentions.map((file: any, index: number) => (
            <button key={file.path || index} type="button" role="option" aria-selected={index === mentionIndex} className={cn("composer-popup-item", index === mentionIndex && "is-active")} onMouseEnter={() => setMentionIndex(index)} onClick={() => insertMention(file)}>
              <FileIcon size={13} />
              <span className="command-name">{file.path || file.name}</span>
            </button>
          ))}
        </div>
      ) : null}
      {attachments.length > 0 ? (
        <div className="composer-attachments">
          {attachments.map((attachment) => (
            <div key={attachment.id} className="attachment-chip">
              {attachment.mime.startsWith("image/") ? <img src={attachment.uri} alt={attachment.name} /> : <FileIcon size={16} />}
              <span className="attachment-name" title={attachment.name}>{attachment.name}</span>
              <button type="button" aria-label={t("Remove attachment")} onClick={() => setAttachments((previous) => previous.filter((item) => item.id !== attachment.id))}><X size={13} /></button>
            </div>
          ))}
        </div>
      ) : null}
      <div className={cn("composer-box", busy && "is-busy", busy && hasContent && "has-mode")}>
        <textarea
          ref={textareaRef}
          value={text}
          onChange={onInput}
          onKeyDown={onKeyDown}
          onPaste={(event) => {
            const files = Array.from(event.clipboardData?.files || [])
            if (files.length) { event.preventDefault(); addFiles(files) }
          }}
          placeholder={t("Message OpenCode…")}
          rows={1}
          aria-label={t("Message OpenCode…")}
          enterKeyHint={app.prefs.enterToSend ? "send" : "enter"}
          autoComplete="off"
          disabled={sending}
        />
        <div className="composer-row">
          <div className="composer-left">
            <IconButton label={t("Attach files")} onClick={() => fileInputRef.current?.click()}><Paperclip size={17} /></IconButton>
            <input ref={fileInputRef} type="file" multiple hidden onChange={(event) => { addFiles(Array.from(event.target.files || [])); event.target.value = "" }} />
            <button type="button" className="composer-pill" onClick={() => setModelOpen(true)} title={modelLabel + " · " + t("Choose model")}>
              <span className="composer-pill-label">{modelLabel}</span>
              {modelRef?.variant && modelRef.variant !== "default" ? <span className="composer-pill-variant">{modelRef.variant}</span> : null}
              <ChevronDown size={13} />
            </button>
            <div className="composer-agent-wrap" ref={agentWrapRef}>
              <button type="button" className="composer-pill" onClick={() => setAgentOpen(!agentOpen)} title={t("Choose agent")}>
                <Bot size={14} /><span className="composer-pill-label">{agentLabel}</span><ChevronDown size={13} />
              </button>
              {agentOpen ? (
                <div className="agent-menu">
                  {primaryAgents.length === 0 ? <div className="muted small pad">{t("No results")}</div> : primaryAgents.map((agent) => (
                    <button key={agent.id} type="button" className={cn("agent-menu-item", agent.id === chat.agentId && "is-active")} onClick={() => { chat.setAgentId(agent.id); setAgentOpen(false) }}>
                      <span className="agent-menu-name">{agent.name || agent.id}</span>
                      <span className="agent-menu-desc">{agent.description || ""}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
          <div className="composer-right">
            {busy && hasContent ? <button type="button" className={cn("composer-mode", sendMode === "queue" && "is-queue")} onClick={() => setSendMode(sendMode === "steer" ? "queue" : "steer")} title={t("Send mode")}>{sendMode === "steer" ? <CornerDownLeft size={13} /> : <ListPlus size={13} />}<span className="composer-mode-label">{sendMode === "steer" ? t("Steer") : t("Queue")}</span></button> : null}
            {speech.supported ? <IconButton label={speech.listening ? t("Listening…") : t("Voice input")} onClick={toggleSpeech} active={speech.listening} className={speech.listening ? "is-recording" : ""}><Mic size={17} /></IconButton> : null}
            {busy ? <IconButton label={t("Stop run")} onClick={stop} className="stop-btn"><Square size={16} fill="currentColor" /></IconButton> : null}
            {!busy || hasContent ? (
              <button type="button" className="send-btn" disabled={sending || !hasContent} onClick={() => send()} aria-label={t("Send a message")} title={t("Send a message")}>
                {sending ? <Loader2 size={17} className="spin" /> : <ArrowUp size={18} />}
              </button>
            ) : null}
          </div>
        </div>
      </div>
      <div className="composer-hint">
        <span>{busy ? (sendMode === "steer" ? t("Steer the agent") : t("Queue for later")) : t("Send a message")}</span>
        <span className="composer-hint-shortcut">{app.prefs.enterToSend ? "Enter ↵ · Shift+Enter" : "Ctrl+Enter ↵ · Enter"}</span>
      </div>
      <ModelPicker open={modelOpen} onClose={() => setModelOpen(false)} />
    </div>
  )
}
