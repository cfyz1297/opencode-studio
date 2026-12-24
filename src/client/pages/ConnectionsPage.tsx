import React, { useEffect, useMemo, useState } from "react"
import { AlertTriangle, Check, CircleAlert, Download, Edit3, Globe, Loader2, Play, Plus, RefreshCw, Server, Square, Trash2, Wifi } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { studioJson } from "../api"
import { Badge, Button, ConfirmDialog, Field, IconButton, Modal, Spinner } from "../components/ui"
import { cn, formatRelativeTime } from "../util"

const EMPTY_FORM = { name: "", url: "", username: "opencode", password: "", api: "auto" }

export default function ConnectionsPage({ navigate }: { navigate: (path: string) => void }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<any | null>(null)
  const [form, setForm] = useState<any>({ ...EMPTY_FORM })
  const [clearPassword, setClearPassword] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<any | null>(null)
  const [saving, setSaving] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<any | null>(null)
  const [updateInfo, setUpdateInfo] = useState<any | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [remoteTesting, setRemoteTesting] = useState<string | null>(null)
  const [remoteResults, setRemoteResults] = useState<Record<string, any>>({})
  const [engineBusy, setEngineBusy] = useState<string | null>(null)

  const engine = app.engine || {}
  const remote = app.connections.filter((connection: any) => connection.kind !== "local")
  const local = app.connections.find((connection: any) => connection.kind === "local")

  const openAdd = () => { setEditing(null); setForm({ ...EMPTY_FORM }); setClearPassword(false); setTestResult(null); setFormOpen(true) }
  const openEdit = (connection: any) => { setEditing(connection); setForm({ name: connection.name, url: connection.url, username: connection.username || "opencode", password: "", api: connection.api || "auto" }); setClearPassword(false); setTestResult(null); setFormOpen(true) }

  const testForm = async () => {
    if (!form.url.trim() || testing) return
    setTesting(true); setTestResult(null)
    try {
      const sameSaved = Boolean(editing && !form.password &&
        form.url.trim().replace(/\/+$/, "") === String(editing.url || "").replace(/\/+$/, "") &&
        (form.username || "opencode") === (editing.username || "opencode") &&
        (form.api || "auto") === (editing.api || "auto"))
      const result = sameSaved
        ? await studioJson("/studio/api/connections/" + encodeURIComponent(editing.id) + "/test", { method: "POST", body: {} })
        : await studioJson("/studio/api/connections/test", { method: "POST", body: { url: form.url, username: form.username || "opencode", password: form.password || undefined, api: form.api } })
      setTestResult(result)
    } catch (error: any) { setTestResult({ ok: false, error: error?.message || "Failed" }) } finally { setTesting(false) }
  }

  const saveForm = async () => {
    if (!form.url.trim() || saving) return
    setSaving(true)
    try {
      const body: any = { name: form.name, url: form.url, username: form.username || "opencode", api: form.api }
      if (form.password && !clearPassword) body.password = form.password
      if (editing && clearPassword) body.clearPassword = true
      if (editing) await studioJson("/studio/api/connections/" + encodeURIComponent(editing.id), { method: "PATCH", body })
      else await studioJson("/studio/api/connections", { method: "POST", body })
      await app.loadBootstrap()
      if (editing && app.activeConnectionId === editing.id) {
        // Reconnect so the active chat stream uses the updated URL/credentials immediately.
        useChat.getState().disconnect()
        await useChat.getState().setConnection(editing.id).catch(() => {})
      }
      app.toast("success", t("Saved connection"))
      setFormOpen(false)
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setSaving(false) }
  }

  const testSaved = async (id: string) => {
    setRemoteTesting(id)
    try {
      const result = await studioJson("/studio/api/connections/" + encodeURIComponent(id) + "/test", { method: "POST", body: {} })
      setRemoteResults((previous) => ({ ...previous, [id]: result }))
      await app.loadBootstrap()
    } catch (error: any) { setRemoteResults((previous) => ({ ...previous, [id]: { ok: false, error: error?.message || "Failed" } })) } finally { setRemoteTesting(null) }
  }

  const checkUpdate = async () => {
    setCheckingUpdate(true)
    try { setUpdateInfo(await studioJson("/studio/api/host/update/check")) } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setCheckingUpdate(false) }
  }

  const engineAction = async (action: "start" | "stop" | "restart" | "install" | "update") => {
    setEngineBusy(action)
    try { await app.hostAction(action) } finally { setEngineBusy(null) }
  }

  useEffect(() => { app.refreshHost().catch(() => {}) }, [])
  useEffect(() => { if (app.engine?.state === "running" && !updateInfo) checkUpdate().catch(() => {}) }, [app.engine?.state])

  return (
    <div className="page">
      <div className="page-header">
        <div><h1>{t("Connections")}</h1><p className="muted">{t("Local engine")} · {t("Remote connections")}</p></div>
        <Button variant="primary" onClick={openAdd}><Plus size={15} />{t("Add connection")}</Button>
      </div>

      <section className="section">
        <div className="section-title"><Server size={16} />{t("Local engine")}
          {app.activeConnectionId === "local" ? <Badge tone="good">{t("Active")}</Badge> : null}
        </div>
        <div className="card engine-card-inline">
          <div className="engine-row">
            <span className={cn("status-dot", engine.state === "running" ? "ok" : engine.state === "starting" ? "warn" : "bad")} />
            <div className="grow">
              <div className="engine-title">{local?.name || t("This computer")} · {engine.state === "running" ? t("Engine is running") : engine.state === "starting" ? t("Engine is starting…") : engine.state === "error" ? t("Engine error") : t("Engine is stopped")}</div>
              <div className="muted small">{engine.version ? "OpenCode " + engine.version : t("No engine binary found")}{engine.binaryPath ? " · " + engine.binaryPath : ""}{engine.port ? " · :" + engine.port : ""}</div>
            </div>
            {app.activeConnectionId !== "local" ? <Button size="sm" variant="default" onClick={() => { app.setActiveConnection("local"); chat.setConnection("local").catch(() => {}) }}>{t("Use")}</Button> : null}
          </div>
          {engine.progress ? (
            <div className="engine-progress">
              <div className="engine-progress-label"><span>{engine.progress.phase || "…"} {engine.progress.percent !== undefined ? engine.progress.percent + "%" : ""}</span><span>{engine.progress.received ? Math.round(engine.progress.received / 1024 / 1024) + " MB" : ""}</span></div>
              <div className="progress-bar"><div className="progress-bar-fill" style={{ width: (engine.progress.percent ?? 15) + "%" }} /></div>
            </div>
          ) : null}
          {engine.lastError ? <div className="error-banner">{engine.lastError}</div> : null}
          <div className="engine-actions">
            {engine.state === "running" ? <Button size="sm" variant="default" busy={engineBusy === "stop"} onClick={() => engineAction("stop")}><Square size={13} />{t("Stop engine")}</Button> : <Button size="sm" variant="primary" busy={engineBusy === "start" || engine.state === "starting"} onClick={() => engineAction("start")}><Play size={13} />{t("Start engine")}</Button>}
            {engine.state === "running" ? <Button size="sm" variant="ghost" busy={engineBusy === "restart"} onClick={() => engineAction("restart")}><RefreshCw size={13} />{t("Restart engine")}</Button> : null}
            <Button size="sm" variant="ghost" busy={engineBusy === "install"} onClick={() => engineAction("install")}><Download size={13} />{t("Install OpenCode")}</Button>
            {engine.state === "running" ? <Button size="sm" variant="ghost" onClick={() => navigate("/settings")}><Edit3 size={13} />{t("Engine settings")}</Button> : null}
          </div>
          <div className="update-row">
            <span className="muted small">{updateInfo ? (updateInfo.updateAvailable ? t("Update available") + ": " + updateInfo.current + " -> " + updateInfo.latest : t("Up to date") + (updateInfo.current ? " · " + updateInfo.current : "")) : ""}</span>
            <Button size="sm" variant="ghost" busy={checkingUpdate} onClick={checkUpdate}><RefreshCw size={13} />{t("Check for updates")}</Button>
            {updateInfo?.updateAvailable ? <Button size="sm" variant="primary" busy={engineBusy === "update"} onClick={() => engineAction("update")}><Download size={13} />{t("Update OpenCode")}</Button> : null}
          </div>
        </div>
      </section>

      <section className="section">
        <div className="section-title"><Globe size={16} />{t("Remote connections")}</div>
        {remote.length === 0 ? <div className="card muted small pad">{t("Add connection")}: opencode serve on a laptop, VPS, Termux, or through a tunnel.</div> : null}
        <div className="connection-cards">
          {remote.map((connection: any) => {
            const result = remoteResults[connection.id]
            return (
              <div key={connection.id} className={cn("card connection-card", app.activeConnectionId === connection.id && "is-active")}>
                <div className="connection-card-head">
                  <div className="grow">
                    <div className="connection-title">{connection.name} {app.activeConnectionId === connection.id ? <Badge tone="good">{t("Active")}</Badge> : null} {connection.api && connection.api !== "auto" ? <Badge>{connection.api.toUpperCase()}</Badge> : null}</div>
                    <div className="muted small mono">{connection.url}</div>
                  </div>
                  <div className="connection-card-actions">
                    <Button size="sm" variant={app.activeConnectionId === connection.id ? "ghost" : "default"} onClick={() => { app.setActiveConnection(connection.id); chat.setConnection(connection.id).catch(() => {}); navigate("/") }}>{app.activeConnectionId === connection.id ? t("Open") : t("Connect")}</Button>
                    <IconButton label={t("Edit")} onClick={() => openEdit(connection)}><Edit3 size={15} /></IconButton>
                    <IconButton label={t("Delete")} onClick={() => setPendingDelete(connection)}><Trash2 size={15} /></IconButton>
                  </div>
                </div>
                <div className="connection-card-meta">
                  <span className="muted small">{connection.username || "opencode"} · {connection.passwordSet ? t("Password") + " ✓" : t("No") + " " + t("Password")} · {formatRelativeTime(connection.updatedAt || connection.createdAt, Date.now(), app.prefs.language)}</span>
                  <Button size="sm" variant="ghost" busy={remoteTesting === connection.id} onClick={() => testSaved(connection.id)}><Wifi size={13} />{t("Test connection")}</Button>
                </div>
                {result ? (
                  <div className={cn("test-result", result.ok ? "is-ok" : "is-bad")}>
                    {result.ok ? <Check size={14} /> : <CircleAlert size={14} />}
                    <span>{result.ok ? t("Connection works") + " · " + (result.api || "") + " " + (result.version || "") : t("Connection failed") + ": " + (result.error || "unknown")}</span>
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      </section>

      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editing ? t("Edit") + " · " + editing.name : t("Add connection")}
        footer={<><Button variant="ghost" onClick={() => setFormOpen(false)}>{t("Cancel")}</Button><Button variant="default" busy={testing} onClick={testForm}><Wifi size={14} />{t("Test connection")}</Button><Button variant="primary" busy={saving} onClick={saveForm}>{t("Save")}</Button></>}
      >
        <div className="form-stack">
          <Field label={t("Name")}><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="Laptop · OpenCode" /></Field>
          <Field label={t("Server URL")} hint="http://host:4096 or https://your-tunnel.trycloudflare.com">
            <input type="url" inputMode="url" autoComplete="url" value={form.url} onChange={(event) => setForm({ ...form, url: event.target.value })} placeholder="http://192.168.1.10:4096" autoCapitalize="off" spellCheck={false} />
          </Field>
          <div className="form-row">
            <Field label={t("Username")}><input value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} autoComplete="username" autoCapitalize="off" spellCheck={false} /></Field>
            <Field label={t("Password")} hint={editing ? (editing.passwordSet ? t("Leave blank to keep the saved password") : "") : "OPENCODE_SERVER_PASSWORD"}>
              <input type="password" value={form.password} disabled={clearPassword} onChange={(event) => setForm({ ...form, password: event.target.value })} autoComplete="new-password" />
            </Field>
          </div>
          {editing?.passwordSet ? (
            <label className="check-line"><input type="checkbox" checked={clearPassword} onChange={(event) => { setClearPassword(event.target.checked); if (event.target.checked) setForm({ ...form, password: "" }) }} /><span>{t("Clear saved password")}</span></label>
          ) : null}
          <Field label={t("Server API")}>
            <select value={form.api} onChange={(event) => setForm({ ...form, api: event.target.value })}>
              <option value="auto">{t("Auto-detect")}</option>
              <option value="v2">OpenCode 2 (V2 API)</option>
              <option value="v1">OpenCode 1 (V1 API)</option>
            </select>
          </Field>
          {!form.url.startsWith("https://") && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]|10\.|192\.168\.|100\.)/.test(form.url) ? (
            <div className="warn-banner"><AlertTriangle size={15} /><span>{t("Plain http:// sends the password and transcript unencrypted. Use https, a tunnel, or a trusted local network.")}</span></div>
          ) : null}
          {testResult ? (
            <div className={cn("test-result", testResult.ok ? "is-ok" : "is-bad")}>
              {testResult.ok ? <Check size={14} /> : <CircleAlert size={14} />}
              <span>{testResult.ok ? t("Connection works") + " · " + (testResult.api || "") + " " + (testResult.version || "") + (testResult.hostname ? " · " + testResult.hostname : "") : t("Connection failed") + ": " + (testResult.error || "unknown")}</span>
            </div>
          ) : null}
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title={t("Delete")}
        body={t("Are you sure?") + " " + (pendingDelete?.name || "")}
        confirmLabel={t("Delete")}
        danger
        onCancel={() => setPendingDelete(null)}
        onConfirm={async () => {
          const target = pendingDelete
          setPendingDelete(null)
          if (!target) return
          try {
            await studioJson("/studio/api/connections/" + encodeURIComponent(target.id), { method: "DELETE" })
            if (app.activeConnectionId === target.id) { app.setActiveConnection("local"); chat.setConnection("local").catch(() => {}) }
            await app.loadBootstrap()
            app.toast("success", t("Connection removed"))
          } catch (error: any) { app.toast("error", error?.message || "Failed") }
        }}
      />
    </div>
  )
}
