import React, { useEffect, useMemo, useState } from "react"
import { Brain, ChevronDown, ChevronRight, CircleAlert, Clock, Copy, FileText, GitFork, Image as ImageIcon, Loader2, RefreshCw, Terminal, User } from "lucide-react"
import { useApp, useT } from "../appStore"
import { cn, formatCost, formatDuration, formatTokens, stripAnsi, truncate } from "../util"
import Markdown from "./Markdown"
import ToolCard from "./ToolCard"
import { Badge, CopyButton } from "./ui"

function useTick(active: boolean) {
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setTick((value) => value + 1), 500)
    return () => clearInterval(timer)
  }, [active])
}

function ReasoningPart({ part, streaming }: { part: any; streaming: boolean }) {
  const t = useT()
  const [open, setOpen] = useState(streaming)
  const [touched, setTouched] = useState(false)
  useEffect(() => { if (!streaming && !touched) setOpen(false) }, [streaming, touched])
  const duration = part.time?.created && part.time?.completed ? part.time.completed - part.time.created : null
  if (!part.text) {
    return streaming ? (
      <div className="reasoning reasoning-live">
        <Loader2 size={13} className="spin" /><span>{t("Thinking")}…</span>
      </div>
    ) : null
  }
  return (
    <div className="reasoning">
      <button type="button" className="reasoning-head" onClick={() => { setTouched(true); setOpen(!open) }}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <Brain size={14} />
        <span>{streaming ? t("Thinking") + "…" : t("Reasoning")}</span>
        {duration ? <span className="reasoning-duration">{formatDuration(duration)}</span> : null}
      </button>
      {open ? <div className="reasoning-body"><Markdown text={part.text} /></div> : null}
    </div>
  )
}

function MessageFiles({ files }: { files: any[] }) {
  if (!Array.isArray(files) || files.length === 0) return null
  return (
    <div className="message-files">
      {files.map((file, index) => {
        const name = file.name || file.filename || file.mention || "file"
        const mime = file.mime || ""
        let src: string | null = null
        if (mime.startsWith("image/")) {
          if (typeof file.data === "string" && file.data.startsWith("data:")) src = file.data
          else if (typeof file.data === "string" && /^[A-Za-z0-9+/=]+$/.test(file.data.slice(0, 64))) src = "data:" + mime + ";base64," + file.data
          else if (typeof file.uri === "string" && /^(data:|https?:\/\/)/.test(file.uri)) src = file.uri
        }
        if (src) return <img key={index} className="message-image" src={src} alt={name} title={name} loading="lazy" />
        return <span key={index} className="message-file"><ImageIcon size={13} /><span>{name}</span></span>
      })}
    </div>
  )
}

function UserMessage({ message, onFork }: any) {
  const t = useT()
  const showTimestamps = useApp((state) => state.prefs.timestamps)
  const created = message.time?.created
  return (
    <div className="message message-user">
      <div className="message-user-body">
        {message.files?.length ? <MessageFiles files={message.files} /> : null}
        {message.text ? <div className="user-bubble"><Markdown text={message.text} /></div> : null}
        {message.skills?.length ? <div className="message-skills">{message.skills.map((skill: any, index: number) => <Badge key={index}>{skill.name || skill.id}</Badge>)}</div> : null}
        <div className="message-user-meta">
          {showTimestamps && created ? <span>{new Date(created).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span> : null}
          <CopyButton text={message.text || ""} small />
          {onFork ? <button type="button" className="copy-btn copy-btn-sm fork-btn" onClick={() => onFork(message.id)} title={t("Fork from here")} aria-label={t("Fork from here")}><GitFork size={12} /><span>{t("Fork from here")}</span></button> : null}
        </div>
      </div>
    </div>
  )
}

function AssistantMessage({ message, streaming, busy, onOpenSession, sessionId }: any) {
  const t = useT()
  const isActive = streaming || (busy && (!message.time?.completed))
  useTick(Boolean(isActive))
  const started = message.time?.created
  const completed = message.time?.completed
  const duration = started ? Math.max(0, (completed || Date.now()) - started) : null
  const content: any[] = Array.isArray(message.content) ? message.content : []
  const textParts = content.filter((part) => part.type === "text")
  const fullText = textParts.map((part) => part.text || "").join("\n\n")
  const hasVisible = content.length > 0 || message.error || message.retry
  return (
    <div className={cn("message message-assistant", isActive && "is-streaming")}>
      <div className="assistant-avatar"><span>{(message.agent || "A").slice(0, 1).toUpperCase()}</span></div>
      <div className="assistant-main">
        <div className="assistant-head">
          <span className="assistant-name">{message.agent || t("Assistant")}</span>
          {message.model?.providerID ? <span className="assistant-model">{message.model.providerID}/{message.model.id || message.model.modelID}{message.model.variant && message.model.variant !== "default" ? " · " + message.model.variant : ""}</span> : null}
          {isActive ? <span className="assistant-state"><Loader2 size={12} className="spin" />{t("Working in progress")}</span> : null}
        </div>
        <div className="assistant-content">
          {content.map((part: any, index: number) => {
            if (part.type === "text") {
              const isLast = index === content.length - 1
              if (!part.text) return isActive && isLast ? <div key={index} className="typing-dots"><span /><span /><span /></div> : null
              return (
                <div key={index} className={cn("assistant-text", isActive && isLast && !completed && "is-streaming-text")}>
                  <Markdown text={part.text} />
                </div>
              )
            }
            if (part.type === "reasoning") {
              const isLast = index === content.length - 1
              return <ReasoningPart key={index} part={part} streaming={Boolean(isActive && isLast && !part.time?.completed)} />
            }
            if (part.type === "tool") return <ToolCard key={part.id || index} part={part} onOpenSession={onOpenSession} />
            if (part.type === "image") {
              return part.uri ? <img key={index} className="message-image assistant-image" src={part.uri} alt={part.name || ""} loading="lazy" /> : null
            }
            return null
          })}
          {!hasVisible && isActive ? <div className="typing-dots"><span /><span /><span /></div> : null}
          {!hasVisible && !isActive ? <div className="muted small">—</div> : null}
        </div>
        {message.retry ? (
          <div className="message-retry">
            <RefreshCw size={13} /> {t("Retrying")} #{message.retry.attempt}{message.retry.error?.message ? " · " + message.retry.error.message : ""}
          </div>
        ) : null}
        {message.error ? (
          <div className="message-error" role="alert">
            <CircleAlert size={15} />
            <div><div className="message-error-title">{t("Failed")}</div><div>{message.error.message || message.error.type || JSON.stringify(message.error)}</div></div>
          </div>
        ) : null}
        {!isActive && content.length > 0 ? (
          <div className="assistant-footer">
            <span className="assistant-meta-item"><Clock size={12} />{formatDuration(duration)}</span>
            {message.tokens ? <span className="assistant-meta-item">{formatTokens(message.tokens)} {t("tokens")}</span> : null}
            {typeof message.cost === "number" && message.cost > 0 ? <span className="assistant-meta-item">{formatCost(message.cost)}</span> : null}
            {fullText ? <CopyButton text={fullText} small /> : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}

function CompactionMessage({ message }: any) {
  const t = useT()
  const summary = message.summary || message.text || ""
  return (
    <div className="message message-compaction">
      <div className="compaction-card">
        <div className="compaction-title"><FileText size={15} />{t("Context compacted")}{message.reason ? " · " + message.reason : ""}</div>
        {summary ? <div className="compaction-body"><Markdown text={summary} /></div> : <div className="muted small">{message.status || ""}</div>}
      </div>
    </div>
  )
}

function ShellMessage({ message }: any) {
  const t = useT()
  const [open, setOpen] = useState(true)
  const output = stripAnsi(message.output?.output || message.output || "")
  return (
    <div className="message message-shell">
      <div className="tool-card tool-completed">
        <button type="button" className="tool-card-head" onClick={() => setOpen(!open)}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className="tool-icon"><Terminal size={15} /></span>
          <span className="tool-name">{t("Shell")}</span>
          <span className="tool-summary">{truncate(message.command || "", 140)}</span>
          {message.exit !== undefined ? <span className={cn("tool-duration", message.exit !== 0 && "text-bad")}>{t("exit")} {message.exit}</span> : null}
        </button>
        {open ? <div className="tool-body"><div className="shell-command"><span className="shell-prompt">$</span><code>{message.command}</code></div><pre className="tool-pre">{output || " "}</pre></div> : null}
      </div>
    </div>
  )
}

function SystemMessage({ message }: any) {
  const t = useT()
  const text = message.text || message.summary || ""
  if (!text) return null
  return (
    <div className="message message-system">
      <div className="system-card">
        <div className="system-title">{message.type === "synthetic" ? t("Synthetic") : message.type === "skill" ? t("Skill") + ": " + (message.name || message.skill || "") : message.type}</div>
        <Markdown text={text} />
      </div>
    </div>
  )
}

export default function MessageView({ message, streaming, busy, onOpenSession, onFork, sessionId }: { message: any; streaming?: boolean; busy?: boolean; onOpenSession?: (sid: string) => void; onFork?: (beforeId: string) => void; sessionId?: string }) {
  if (!message) return null
  switch (message.type) {
    case "user":
      return <UserMessage message={message} onFork={onFork} />
    case "assistant":
      return <AssistantMessage message={message} streaming={streaming} busy={busy} onOpenSession={onOpenSession} sessionId={sessionId} />
    case "compaction":
      return <CompactionMessage message={message} />
    case "shell":
      return <ShellMessage message={message} />
    case "system":
    case "synthetic":
    case "skill":
      return <SystemMessage message={message} />
    case "idle":
    case "agent-switched":
    case "model-switched":
    case "location-switched":
      return null
    default:
      return (
        <div className="message message-system">
          <div className="system-card"><div className="system-title">{message.type}</div><pre className="tool-pre">{JSON.stringify(message, null, 2)}</pre></div>
        </div>
      )
  }
}
