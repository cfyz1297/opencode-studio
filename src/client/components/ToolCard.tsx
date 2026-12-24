import React, { useEffect, useMemo, useState } from "react"
import {
  AlertCircle, Check, ChevronDown, ChevronRight, CircleDot, FileText, FolderSearch, Globe, ListTodo,
  Loader2, MessageCircleQuestion, Search, Terminal as TerminalIcon, UserRound, Wrench,
} from "lucide-react"
import { useT } from "../appStore"
import { cn, formatDuration, stripAnsi, truncate } from "../util"
import Markdown from "./Markdown"
import { FileDiffCard } from "./DiffView"
import { JsonView } from "./ui"

function useElapsed(start?: number, active?: boolean) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!active) return
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [active])
  if (!start) return 0
  return Math.max(0, (active ? now : Date.now()) - start)
}

const TOOL_LABELS: Record<string, string> = {
  shell: "Shell", bash: "Shell", read: "Read", write: "Write", edit: "Edit", patch: "Patch",
  glob: "Glob", grep: "Grep", webfetch: "Web fetch", websearch: "Web search", subagent: "Subagent",
  task: "Subagent", question: "Question", todowrite: "Todo", todo: "Todo", skill: "Skill",
  list_mcp_resources: "MCP resources", read_mcp_resource: "MCP resource", list_mcp_events: "MCP events",
}

function toolLabel(name: string, t: (key: string) => string): string {
  const key = TOOL_LABELS[name]
  return key ? t(key) : name
}

function parseInput(input: any): any {
  if (input && typeof input === "object") return input
  if (typeof input === "string" && input.trim()) {
    try { return JSON.parse(input) } catch { return { _raw: input } }
  }
  return {}
}

function contentText(content: any): string {
  if (!Array.isArray(content)) return typeof content === "string" ? content : ""
  return content.map((item) => item?.type === "text" ? item.text || "" : item?.type === "image" ? "[image]" : "").join("\n")
}

function stripRepair(text: string): { text: string; repair: string | null } {
  const match = /<tool-repair>([\s\S]*?)<\/tool-repair>/.exec(text || "")
  if (!match) return { text: text || "", repair: null }
  return { text: (text || "").replace(match[0], "").trim(), repair: match[1].trim() }
}

function CollapsiblePre({ text, maxLines = 16, lang, className = "" }: { text: string; maxLines?: number; lang?: string; className?: string }) {
  const [expanded, setExpanded] = useState(false)
  const t = useT()
  const clean = useMemo(() => stripAnsi(text || ""), [text])
  const lines = useMemo(() => clean.split("\n"), [clean])
  const truncated = lines.length > maxLines && !expanded
  const shown = truncated ? lines.slice(0, maxLines).join("\n") : clean
  return (
    <div className={cn("tool-pre-wrap", className)}>
      <pre className={cn("tool-pre", lang && "lang-" + lang)}>{shown || " "}</pre>
      {lines.length > maxLines ? (
        <button type="button" className="link-btn" onClick={() => setExpanded(!expanded)}>
          {expanded ? t("Show less") : t("Show more") + " (" + (lines.length - maxLines) + ")"}
        </button>
      ) : null}
    </div>
  )
}

function FilePath({ path }: { path: string }) {
  if (!path) return null
  const parts = String(path).split(/[\\/]/)
  const base = parts.pop()
  return (
    <span className="tool-path" title={path}>
      <span className="tool-path-dir">{parts.length ? parts.join("/") + "/" : ""}</span><span className="tool-path-base">{base}</span>
    </span>
  )
}

function ShellTool({ input, content, metadata, status }: any) {
  const t = useT()
  const command = input.command || input.cmd || input._raw || ""
  const { text, repair } = stripRepair(contentText(content))
  const exit = metadata?.exit
  return (
    <div className="tool-body">
      <div className="shell-command"><span className="shell-prompt">$</span><code>{command}</code></div>
      {repair ? <div className="tool-note">{repair}</div> : null}
      {text ? <CollapsiblePre text={text} maxLines={18} /> : status === "running" || status === "streaming" ? <div className="tool-waiting">…</div> : null}
      {exit !== undefined && exit !== 0 ? <div className="tool-exit">{t("exit")} {exit}</div> : null}
    </div>
  )
}

function ReadTool({ input, content, status }: any) {
  const path = input.path || input.filePath || input.file || ""
  const { text } = stripRepair(contentText(content))
  return (
    <div className="tool-body">
      {path ? <div className="tool-line"><FilePath path={path} />{input.offset || input.limit ? <span className="muted"> · {input.offset || 1}{input.limit ? "+" + input.limit : ""}</span> : null}</div> : null}
      {text ? <CollapsiblePre text={text} maxLines={22} /> : status === "running" || status === "streaming" ? <div className="tool-waiting">…</div> : null}
    </div>
  )
}

function EditTool({ input, metadata, content, status }: any) {
  const path = input.path || input.filePath || ""
  const files = Array.isArray(metadata?.files) ? metadata.files : []
  const outputText = stripRepair(contentText(content)).text
  return (
    <div className="tool-body">
      {path ? <div className="tool-line"><FilePath path={path} /></div> : null}
      {files.length ? files.map((file: any, index: number) => <FileDiffCard key={index} file={{ file: file.file || file.path || path, patch: file.patch || file.diff || "", additions: file.additions ?? 0, deletions: file.deletions ?? 0, status: file.status || "modified" }} />) : null}
      {!files.length && input.oldString !== undefined ? (
        <div className="edit-preview">
          <pre className="tool-pre diff-del-block">{truncate(String(input.oldString), 2000)}</pre>
          <pre className="tool-pre diff-add-block">{truncate(String(input.newString ?? ""), 2000)}</pre>
        </div>
      ) : null}
      {!files.length && outputText ? <CollapsiblePre text={outputText} maxLines={10} /> : null}
      {status === "running" || status === "streaming" ? <div className="tool-waiting">…</div> : null}
    </div>
  )
}

function WriteTool({ input, content, metadata, status }: any) {
  const path = input.path || input.filePath || ""
  const files = Array.isArray(metadata?.files) ? metadata.files : []
  const { text } = stripRepair(contentText(content))
  return (
    <div className="tool-body">
      {path ? <div className="tool-line"><FilePath path={path} /></div> : null}
      {files.length ? files.map((file: any, index: number) => <FileDiffCard key={index} file={{ file: file.file || file.path || path, patch: file.patch || file.diff || "", additions: file.additions ?? 0, deletions: file.deletions ?? 0, status: file.status || "added" }} />) : null}
      {!files.length && input.content !== undefined ? <CollapsiblePre text={String(input.content)} maxLines={14} /> : null}
      {text ? <CollapsiblePre text={text} maxLines={8} /> : null}
      {status === "running" || status === "streaming" ? <div className="tool-waiting">…</div> : null}
    </div>
  )
}

function PatchTool({ input, metadata, content, status }: any) {
  const files = Array.isArray(metadata?.files) ? metadata.files : []
  const { text } = stripRepair(contentText(content))
  return (
    <div className="tool-body">
      {files.map((file: any, index: number) => <FileDiffCard key={index} file={{ file: file.file || file.path || "file", patch: file.patch || file.diff || "", additions: file.additions ?? 0, deletions: file.deletions ?? 0, status: file.status || "modified" }} />)}
      {!files.length && input.patchText ? <CollapsiblePre text={String(input.patchText)} maxLines={20} /> : null}
      {!files.length && text ? <CollapsiblePre text={text} maxLines={12} /> : null}
      {status === "running" || status === "streaming" ? <div className="tool-waiting">…</div> : null}
    </div>
  )
}

function SearchTool({ input, content, metadata, status, kind }: any) {
  const t = useT()
  const { text } = stripRepair(contentText(content))
  return (
    <div className="tool-body">
      <div className="tool-line tool-args"><code>{input.pattern || input.query || ""}</code>{input.path ? <span className="muted"> {t("in")} <FilePath path={input.path} /></span> : null}</div>
      {metadata?.count !== undefined ? <div className="muted small">{metadata.count}{metadata.truncated ? "+" : ""} {t("matches")}</div> : null}
      {text ? <CollapsiblePre text={text} maxLines={14} /> : status === "running" || status === "streaming" ? <div className="tool-waiting">…</div> : null}
    </div>
  )
}

function WebTool({ input, content, status, kind }: any) {
  const { text } = stripRepair(contentText(content))
  return (
    <div className="tool-body">
      <div className="tool-line tool-args"><code>{input.url || input.query || ""}</code></div>
      {text ? <CollapsiblePre text={text} maxLines={14} /> : status === "running" || status === "streaming" ? <div className="tool-waiting">…</div> : null}
    </div>
  )
}

function SubagentTool({ input, metadata, content, status, onOpenSession }: any) {
  const t = useT()
  const childID = metadata?.sessionID || metadata?.sessionId
  const { text } = stripRepair(contentText(content))
  const active = status === "running" || status === "streaming"
  return (
    <div className="tool-body">
      <div className="subagent-head">
        <UserRound size={15} />
        <div className="subagent-info">
          <div className="subagent-title">{input.description || input.agent || t("Subagent")}</div>
          <div className="subagent-meta">{input.agent ? t("Agent") + ": " + input.agent : ""}{childID ? " · " + childID : ""}</div>
        </div>
        {active ? <span className="pill pill-warn"><Loader2 size={11} className="spin" />{t("Subagent running")}</span> : status === "completed" ? <span className="pill pill-good"><Check size={11} />{t("Subagent finished")}</span> : null}
      </div>
      {input.prompt ? <div className="subagent-prompt">{truncate(String(input.prompt), 240)}</div> : null}
      {text && !active ? <CollapsiblePre text={text} maxLines={6} /> : null}
      {childID && onOpenSession ? (
        <button type="button" className="btn btn-default btn-sm" onClick={() => onOpenSession(childID)}>
          <CircleDot size={13} />{t("Open subagent")}
        </button>
      ) : null}
    </div>
  )
}

function QuestionTool({ input, metadata }: any) {
  const answers = metadata?.answers || []
  const questions = input.questions || []
  return (
    <div className="tool-body">
      {questions.map((question: any, index: number) => (
        <div key={index} className="question-summary">
          <div className="question-summary-title">{question.header || question.question}</div>
          <div className="muted small">{question.question}</div>
          <div className="question-answer">{answers[index]?.length ? answers[index].join(", ") : "—"}</div>
        </div>
      ))}
    </div>
  )
}

function TodoTool({ input, metadata, status }: any) {
  const todos = metadata?.todos || input.todos || []
  if (!Array.isArray(todos) || todos.length === 0) return <div className="tool-body"><CollapsiblePre text={contentText(undefined)} maxLines={6} /></div>
  return (
    <div className="tool-body">
      <ul className="todo-list">
        {todos.map((todo: any, index: number) => (
          <li key={index} className={"todo-item todo-" + (todo.status || "pending")}>
            {todo.status === "completed" ? <Check size={13} /> : todo.status === "in_progress" ? <Loader2 size={13} className="spin" /> : <span className="todo-dot" />}
            <span>{todo.content}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

function ToolIcon({ name, status }: { name: string; status: string }) {
  if (status === "streaming" || status === "running") return <Loader2 size={15} className="spin tool-icon-spin" />
  if (status === "error") return <AlertCircle size={15} className="tool-icon-error" />
  if (status === "completed") return <Check size={15} className="tool-icon-ok" />
  switch (name) {
    case "read": return <FileText size={15} />
    case "glob": case "grep": return <Search size={15} />
    case "webfetch": case "websearch": return <Globe size={15} />
    case "subagent": case "task": return <UserRound size={15} />
    case "question": return <MessageCircleQuestion size={15} />
    case "todowrite": case "todo": return <ListTodo size={15} />
    default: return <Wrench size={15} />
  }
}

function ToolCard({ part, onOpenSession }: { part: any; onOpenSession?: (sid: string) => void }) {
  const t = useT()
  const [open, setOpen] = useState(true)
  const state = part.state || {}
  const status = state.status || "running"
  const input = parseInput(state.input)
  const content = state.content
  const metadata = state.metadata
  const name = part.name || "tool"
  const active = status === "streaming" || status === "running"
  const started = part.time?.created || part.time?.ran
  const elapsed = useElapsed(started, active)
  const duration = active ? elapsed : (part.time?.completed && started ? Math.max(0, part.time.completed - started) : 0)
  const label = toolLabel(name, t)
  const summary = (() => {
    if (name === "shell" || name === "bash") return truncate(input.command || "", 140)
    if (name === "read" || name === "write" || name === "edit" || name === "patch") return input.path || input.filePath || (input.patchText ? truncate(input.patchText.split("\n")[0], 100) : "")
    if (name === "glob" || name === "grep") return (input.pattern || "") + (input.path ? " · " + input.path : "")
    if (name === "webfetch" || name === "websearch") return truncate(input.url || input.query || "", 120)
    if (name === "subagent" || name === "task") return input.description || input.agent || ""
    if (name === "todowrite" || name === "todo") return (state.input && Array.isArray(input.todos) ? input.todos.length : metadata?.todos?.length || 0) + " " + t("tasks")
    if (name === "question") return (input.questions?.length || 1) + " " + t("questions")
    return status === "streaming" ? truncate(String(state.input || ""), 100) : ""
  })()

  let body: React.ReactNode = null
  if (status !== "streaming") {
    switch (name) {
      case "shell": case "bash": body = <ShellTool input={input} content={content} metadata={metadata} status={status} />; break
      case "read": body = <ReadTool input={input} content={content} status={status} />; break
      case "edit": body = <EditTool input={input} metadata={metadata} content={content} status={status} />; break
      case "write": body = <WriteTool input={input} metadata={metadata} content={content} status={status} />; break
      case "patch": body = <PatchTool input={input} metadata={metadata} content={content} status={status} />; break
      case "glob": case "grep": body = <SearchTool input={input} content={content} metadata={metadata} status={status} kind={name} />; break
      case "webfetch": case "websearch": body = <WebTool input={input} content={content} status={status} kind={name} />; break
      case "subagent": case "task": body = <SubagentTool input={input} metadata={metadata} content={content} status={status} onOpenSession={onOpenSession} />; break
      case "question": body = <QuestionTool input={input} metadata={metadata} />; break
      case "todowrite": case "todo": body = <TodoTool input={input} metadata={metadata} status={status} />; break
      default:
        body = (
          <div className="tool-body">
            {Object.keys(input).length ? <JsonView value={input} /> : null}
            {contentText(content) ? <CollapsiblePre text={contentText(content)} maxLines={12} /> : null}
            {state.error ? <div className="tool-error-text">{state.error.message || String(state.error)}</div> : null}
          </div>
        )
    }
    if (state.error && name !== "shell") {
      body = <>{body}<div className="tool-error-text">{state.error.message || state.error.type || t("Failed")}</div></>
    }
  } else {
    body = (
      <div className="tool-body">
        <CollapsiblePre text={String(state.input || "")} maxLines={5} />
      </div>
    )
  }

  return (
    <div className={cn("tool-card", "tool-" + status, !open && "is-collapsed") }>
      <button type="button" className="tool-card-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span className="tool-icon"><ToolIcon name={name} status={status} /></span>
        <span className="tool-name">{label}</span>
        {summary ? <span className="tool-summary">{summary}</span> : null}
        <span className="tool-head-right">
          {state.status === "streaming" ? <span className="tool-status-text">{t("Streaming")}</span> : null}
          {duration > 0 ? <span className="tool-duration">{formatDuration(duration)}</span> : null}
        </span>
      </button>
      {open ? body : null}
    </div>
  )
}

function sameToolCard(prev: any, next: any) {
  const a = prev.part?.state
  const b = next.part?.state
  return prev.part === next.part && prev.part?.name === next.part?.name &&
    a?.status === b?.status && a?.input === b?.input && a?.content === b?.content &&
    a?.metadata === b?.metadata && a?.error === b?.error && a?.data === b?.data &&
    prev.part?.time?.created === next.part?.time?.created && prev.part?.time?.ran === next.part?.time?.ran && prev.part?.time?.completed === next.part?.time?.completed
}

export default React.memo(ToolCard, sameToolCard)
