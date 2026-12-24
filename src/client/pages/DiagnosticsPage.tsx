import React, { useEffect, useState } from "react"
import { Activity, Check, Copy, Download, Loader2, RefreshCw, Server } from "lucide-react"
import { useApp, useT } from "../appStore"
import { studioJson, studioRaw } from "../api"
import { Badge, Button, Tabs } from "../components/ui"
import { cn, copyText, downloadFile, formatDateTime } from "../util"

export default function DiagnosticsPage() {
  const t = useT()
  const app = useApp()
  const [report, setReport] = useState<any | null>(null)
  const [logs, setLogs] = useState<{ studio: string[]; engine: string[] }>({ studio: [], engine: [] })
  const [tab, setTab] = useState("studio")
  const [loading, setLoading] = useState(false)
  const [auto, setAuto] = useState(true)
  const [updateInfo, setUpdateInfo] = useState<any | null>(null)
  const [checking, setChecking] = useState(false)

  const load = async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const [data, studioLog, engineLog] = await Promise.all([
        studioJson("/studio/api/host/diagnostics"),
        studioJson("/studio/api/host/logs?tail=300"),
        studioJson("/studio/api/host/logs?tail=300&engine=1"),
      ])
      setReport(data)
      setLogs({ studio: studioLog?.lines || [], engine: engineLog?.lines || [] })
    } catch (error: any) { if (!silent) app.toast("error", error?.message || "Failed") } finally { if (!silent) setLoading(false) }
  }

  useEffect(() => { load() }, [])
  useEffect(() => {
    if (!auto) return
    const timer = setInterval(() => { if (!document.hidden) load(true) }, 4000)
    return () => clearInterval(timer)
  }, [auto])

  const download = async () => {
    try {
      const response = await studioRaw("/studio/api/host/diagnostics?download=1")
      downloadFile("opencode-studio-diagnostics.txt", await response.text(), "text/plain")
    } catch (error: any) { app.toast("error", error?.message || "Failed") }
  }
  const copy = async () => {
    try {
      const response = await studioRaw("/studio/api/host/diagnostics?format=text")
      if (!(await copyText(await response.text()))) throw new Error("copy failed")
      app.toast("success", t("Copied"))
    } catch { app.toast("error", t("Could not copy")) }
  }
  const checkUpdate = async () => {
    setChecking(true)
    try { setUpdateInfo(await studioJson("/studio/api/host/update/check")) } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setChecking(false) }
  }
  const engine = report?.engine || app.engine || {}
  return (
    <div className="page">
      <div className="page-header">
        <div><h1>{t("Diagnostics")}</h1><p className="muted">{report ? t("Generated {time}", { time: formatDateTime(Date.parse(report.generatedAt), app.prefs.language) }) : ""}</p></div>
        <div className="header-actions">
          <Button variant="default" busy={loading} onClick={() => load()}><RefreshCw size={14} />{t("Refresh diagnostics")}</Button>
          <Button variant="ghost" onClick={copy}><Copy size={14} />{t("Copy diagnostics")}</Button>
          <Button variant="primary" onClick={download}><Download size={14} />{t("Download diagnostics")}</Button>
        </div>
      </div>
      {report ? (
        <>
          <div className="stats-cards">
            <div className="card stat-card"><div className="stat-label">{t("App")}</div><div className="stat-value">{report.app.name}</div><div className="muted small">{report.app.version}</div></div>
            <div className="card stat-card"><div className="stat-label">{t("Node")}</div><div className="stat-value">{report.runtime.node}</div><div className="muted small">{report.runtime.platform}/{report.runtime.arch}</div></div>
            <div className="card stat-card"><div className="stat-label">{t("Engine")}</div><div className="stat-value">{t(engine.state || "—")}</div><div className="muted small">{engine.version || t("no version")}</div></div>
            <div className="card stat-card"><div className="stat-label">{t("Connections")}</div><div className="stat-value">{report.connections?.length || 0}</div><div className="muted small">{t("{count} browser sessions", { count: report.sessions?.active || 0 })}</div></div>
          </div>
          <div className="card settings-card">
            <h3><Server size={16} /> {t("Environment")}</h3>
            <div className="info-row"><span className="info-label">{t("Data directory")}</span><span className="info-value mono small">{report.paths?.home}</span></div>
            <div className="info-row"><span className="info-label">{t("Engine binary")}</span><span className="info-value mono small">{engine.binaryPath || t("not found")} ({engine.binarySource || t("n/a")})</span></div>
            <div className="info-row"><span className="info-label">{t("Engine error")}</span><span className="info-value">{engine.lastError || t("none")}</span></div>
            <div className="info-row"><span className="info-label">{t("LAN")}</span><span className="info-value">{report.lan?.enabled ? t("enabled · port {port}", { port: report.lan.port }) : t("disabled")}</span></div>
            <div className="info-row"><span className="info-label">{t("Connections")}</span><span className="info-value">{report.connections?.map((item: any) => item.name + " (" + item.url + ")").join(", ") || "—"}</span></div>
            <div className="info-row"><span className="info-label">{t("Update check")}</span><span className="info-value">{updateInfo ? (updateInfo.updateAvailable ? t("update available: {version}", { version: updateInfo.latest }) : t("up to date ({version})", { version: updateInfo.current })) : "—"}</span></div>
            <div className="modal-actions-row">
              <Button size="sm" variant="default" busy={checking} onClick={checkUpdate}><RefreshCw size={13} />{t("Check for updates")}</Button>
              {updateInfo?.updateAvailable ? <Button size="sm" variant="primary" onClick={() => app.hostAction("update")}><Download size={13} />{t("Update OpenCode")}</Button> : null}
            </div>
          </div>
        </>
      ) : loading ? <div className="loading-chat"><Loader2 className="spin" /><span>{t("Loading…")}</span></div> : null}
      <div className="card settings-card">
        <div className="log-head">
          <Tabs value={tab} onChange={setTab} tabs={[{ id: "studio", label: t("Studio log") }, { id: "engine", label: t("Engine log") }]} />
          <label className="check-line small"><input type="checkbox" checked={auto} onChange={(event) => setAuto(event.target.checked)} />{t("Auto-refresh")}</label>
        </div>
        <div className="log-view">
          {(tab === "studio" ? logs.studio : logs.engine).slice().reverse().map((line, index) => (
            <div key={index} className="log-line">{line}</div>
          ))}
          {(tab === "studio" ? logs.studio : logs.engine).length === 0 ? <div className="muted small pad">{t("No logs")}</div> : null}
        </div>
      </div>
      <p className="muted small">{t("Diagnostics are redacted before export (headers, tokens, passwords, query secrets and known key shapes). Review the text before sharing it outside your machine.")}</p>
    </div>
  )
}
