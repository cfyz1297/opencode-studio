import React, { useState } from "react"
import { Bot, FileCode2, RefreshCw, Sparkles, TerminalSquare } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { Badge, Button, Tabs } from "../components/ui"
import Markdown from "../components/Markdown"

export default function AgentsPage() {
  const t = useT()
  const chat = useChat()
  const app = useApp()
  const [tab, setTab] = useState("agents")
  const primary = chat.agents.filter((agent: any) => agent.mode !== "subagent")
  const subagents = chat.agents.filter((agent: any) => agent.mode === "subagent")
  const renderAgent = (agent: any) => (
    <details key={agent.id} className="card detail-card">
      <summary className="detail-summary">
        <span className="detail-title"><Bot size={15} />{agent.name || agent.id}<code className="detail-id">{agent.id}</code></span>
        <span className="detail-badges">
          <Badge>{agent.mode || "agent"}</Badge>
          {agent.hidden ? <Badge>{t("Hidden")}</Badge> : null}
          {agent.model ? <Badge>{agent.model.providerID}/{agent.model.modelID || agent.model.id}</Badge> : null}
        </span>
      </summary>
      <div className="detail-body">
        {agent.description ? <p>{agent.description}</p> : null}
        {Array.isArray(agent.permissions) && agent.permissions.length ? (
          <div className="permission-rules-list">
            {agent.permissions.map((rule: any, index: number) => (
              <div key={index} className="rule-row"><Badge tone={rule.effect === "allow" ? "good" : rule.effect === "deny" ? "bad" : "warn"}>{rule.effect}</Badge><code>{rule.action}</code><span className="muted">{t("on")}</span><code>{rule.resource}</code></div>
            ))}
          </div>
        ) : null}
        {agent.prompt ? <details className="prompt-details"><summary>{t("Prompt")}</summary><pre className="tool-pre">{agent.prompt}</pre></details> : null}
        {agent.temperature !== undefined || agent.topP !== undefined || agent.steps !== undefined ? (
          <div className="muted small">{[agent.temperature !== undefined ? "temperature " + agent.temperature : "", agent.topP !== undefined ? "topP " + agent.topP : "", agent.steps !== undefined ? "steps " + agent.steps : ""].filter(Boolean).join(" · ")}</div>
        ) : null}
      </div>
    </details>
  )
  return (
    <div className="page">
      <div className="page-header">
        <div><h1>{t("Agents")}</h1><p className="muted">{t("Agents")} · {t("Commands")} · {t("Skills")}</p></div>
        <Button variant="ghost" onClick={() => chat.loadCatalogs().catch((error: any) => app.toast("error", error?.message || "Failed"))}><RefreshCw size={14} />{t("Refresh")}</Button>
      </div>
      <Tabs value={tab} onChange={setTab} tabs={[{ id: "agents", label: t("Agents"), icon: <Bot size={14} />, count: chat.agents.length }, { id: "commands", label: t("Commands"), icon: <TerminalSquare size={14} />, count: chat.commands.length }, { id: "skills", label: t("Skills"), icon: <Sparkles size={14} />, count: chat.skills.length }]} />
      {tab === "agents" ? (
        <div className="detail-list">
          <h3 className="subsection-title">{t("Primary")} ({primary.length})</h3>
          {primary.map(renderAgent)}
          <h3 className="subsection-title">{t("Subagents")} ({subagents.length})</h3>
          {subagents.map(renderAgent)}
          {chat.agents.length === 0 ? <div className="muted small pad">{t("No results")}</div> : null}
        </div>
      ) : null}
      {tab === "commands" ? (
        <div className="detail-list">
          {chat.commands.map((command: any) => (
            <details key={command.name} className="card detail-card">
              <summary className="detail-summary"><span className="detail-title"><TerminalSquare size={15} />/{command.name}</span><span className="detail-badges">{command.agent ? <Badge>{command.agent}</Badge> : null}{command.subtask ? <Badge>{t("Subtask")}</Badge> : null}{command.mcp ? <Badge>MCP</Badge> : null}</span></summary>
              <div className="detail-body">
                {command.description ? <p>{command.description}</p> : null}
                {command.template ? <pre className="tool-pre">{command.template}</pre> : null}
                {command.hints?.length ? <div className="muted small">{command.hints.join(" · ")}</div> : null}
              </div>
            </details>
          ))}
          {chat.commands.length === 0 ? <div className="muted small pad">{t("No commands")}</div> : null}
        </div>
      ) : null}
      {tab === "skills" ? (
        <div className="detail-list">
          {chat.skills.map((skill: any) => (
            <details key={skill.id || skill.name} className="card detail-card">
              <summary className="detail-summary"><span className="detail-title"><Sparkles size={15} />{skill.name || skill.id}</span><span className="detail-badges">{skill.path ? <Badge><FileCode2 size={11} />{skill.path.split("/").pop()}</Badge> : null}</span></summary>
              <div className="detail-body">
                {skill.description ? <p className="muted">{skill.description}</p> : null}
                {skill.content ? <div className="skill-content"><Markdown text={skill.content} /></div> : null}
              </div>
            </details>
          ))}
          {chat.skills.length === 0 ? <div className="muted small pad">{t("No results")}</div> : null}
        </div>
      ) : null}
    </div>
  )
}
