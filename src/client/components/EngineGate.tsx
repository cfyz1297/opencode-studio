import React from "react"
import { Activity, Download, FolderCog, Play, RefreshCw, Server, Sparkles, Square } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { Button, Spinner } from "./ui"

export default function EngineGate({ navigate }: { navigate: (path: string) => void }) {
  const t = useT()
  const app = useApp()
  const engine = app.engine || {}
  const progress = engine.progress
  const state = engine.state || "stopped"
  const busy = state === "starting" || engine.updating || Boolean(progress)
  const phaseLabel = progress ? (
    progress.phase === "download" ? t("Downloading OpenCode…") + (progress.percent !== undefined && progress.percent !== null ? " " + progress.percent + "%" : "")
      : progress.phase === "verify" ? t("Verifying checksum…")
      : progress.phase === "extract" ? t("Extracting…")
      : progress.phase === "install" ? t("Installing…")
      : t("Starting…")
  ) : state === "starting" ? t("Starting") + "…" : ""
  const error = engine.lastError || app.background?.error
  const remote = app.connections.filter((connection: any) => connection.kind !== "local")
  return (
    <div className="page engine-gate">
      <div className="engine-card">
        <div className="engine-icon"><Server size={26} /></div>
        <h1>{state === "running" ? t("Engine is running") : state === "starting" ? t("Engine is starting…") : state === "error" ? t("Engine error") : t("Engine is stopped")}</h1>
        <p className="muted">{state === "running" ? "OpenCode " + (engine.version || "") : state === "error" ? error : t("The local engine is not installed yet. It will be downloaded automatically when you start it.")}</p>
        {progress ? (
          <div className="engine-progress">
            <div className="engine-progress-label"><span>{phaseLabel}</span>{progress.percent !== undefined && progress.percent !== null ? <span>{progress.percent}%</span> : null}</div>
            <div className="progress-bar"><div className="progress-bar-fill" style={{ width: (progress.percent ?? 15) + "%" }} /></div>
          </div>
        ) : null}
        {busy && !progress ? <div className="engine-progress"><Spinner /><span>{phaseLabel || t("Starting") + "…"}</span></div> : null}
        {error && state !== "starting" ? <div className="error-banner" role="alert">{error}</div> : null}
        <div className="engine-actions">
          {state !== "running" && !engine.updating ? (
            <Button variant="primary" busy={state === "starting"} onClick={() => app.hostAction("start")}><Play size={15} />{t("Start engine")}</Button>
          ) : null}
          {state === "running" ? <Button variant="default" onClick={() => app.hostAction("stop")}><Square size={14} />{t("Stop engine")}</Button> : null}
          {state === "running" ? <Button variant="ghost" onClick={() => app.hostAction("restart")}><RefreshCw size={14} />{t("Restart engine")}</Button> : null}
          {state !== "running" && !engine.updating ? <Button variant="ghost" busy={Boolean(progress)} onClick={() => app.hostAction("install")}><Download size={15} />{t("Install OpenCode")}</Button> : null}
          <Button variant="ghost" onClick={() => navigate("/diagnostics")}><Activity size={15} />{t("Diagnostics")}</Button>
        </div>
        <div className="engine-meta">
          <span>{t("OpenCode version")}: {engine.version || "—"}</span>
          {engine.binaryPath ? <span title={engine.binaryPath}>{t("Binary")}: {engine.binarySource || "custom"} · {engine.binaryPath}</span> : null}
        </div>
        <div className="engine-links">
          <button type="button" className="btn btn-default btn-sm" onClick={() => navigate("/connections")}><FolderCog size={14} />{t("Connections")}</button>
          <button type="button" className="btn btn-default btn-sm" onClick={() => navigate("/settings")}><Server size={14} />{t("Engine settings")}</button>
          <button type="button" className="btn btn-default btn-sm" onClick={() => { window.location.hash = "#/demo" }}><Sparkles size={14} />{t("Try the demo")}</button>
        </div>
      </div>
      {remote.length > 0 ? (
        <div className="engine-remote">
          <h3>{t("Remote connections")}</h3>
          {remote.map((connection: any) => (
            <button key={connection.id} type="button" className="engine-remote-item" onClick={() => { app.setActiveConnection(connection.id); navigate("/"); useChat.getState().setConnection(connection.id).catch(() => {}) }}>
              <span className="status-dot ok" /><span>{connection.name}</span><span className="muted small">{connection.url}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
