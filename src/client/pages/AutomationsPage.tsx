import React, { useEffect, useState } from "react"
import { Clock, Loader2, Pause, Play, Plus, RefreshCw, Trash2, X } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { Badge, Button, ConfirmDialog, Field, IconButton, Modal } from "../components/ui"
import { formatDateTime, formatRelativeTime } from "../util"

const EMPTY = { name: "", sessionID: "", directory: "", triggerType: "every", triggerValue: "", triggerServer: "", triggerEvent: "", tz: "", actionType: "prompt", prompt: "", command: "", code: "", expires: "", timeout: "" }

function describeTrigger(trigger: any, t: (key: string) => string): string {
  if (!trigger) return ""
  if (trigger.type === "every") return t("every") + " " + (trigger.every || "")
  if (trigger.type === "cron") return "cron " + (trigger.cron || "")
  if (trigger.type === "at") return t("at") + " " + (trigger.at || "")
  if (trigger.type === "event") return t("event") + " " + (trigger.server || "") + "/" + (trigger.event || "")
  return JSON.stringify(trigger)
}
function describeAction(action: any, t: (key: string) => string): string {
  if (!action) return ""
  if (action.type === "prompt") return t("Prompt") + ": " + (action.prompt || "")
  if (action.type === "shell") return t("Shell command") + ": " + (action.command || "")
  if (action.type === "code") return t("Code Mode")
  return JSON.stringify(action)
}

export default function AutomationsPage() {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const connId = chat.connectionId
  const [items, setItems] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState<any>({ ...EMPTY })
  const [busy, setBusy] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<any | null>(null)

  const load = async () => {
    if (!connId) return
    setLoading(true)
    try {
      const response = await oc(connId, "GET", "/api/experimental/automation")
      setItems(Array.isArray(response?.data) ? response.data : [])
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [connId])

  const create = async () => {
    if (!connId || !form.name.trim()) { app.toast("error", t("Automation name")); return }
    let trigger: any
    if (form.triggerType === "every") trigger = { type: "every", every: form.triggerValue.trim() }
    else if (form.triggerType === "cron") trigger = { type: "cron", cron: form.triggerValue.trim() }
    else if (form.triggerType === "event") {
      const server = form.triggerServer.trim()
      const event = form.triggerEvent.trim()
      if (!server || !event) { app.toast("error", t("Enter the MCP server and event name")); return }
      trigger = { type: "event", server, event }
    }
    else trigger = { type: "at", at: form.triggerValue.trim() }
    if (form.tz.trim() && form.triggerType !== "event") trigger.tz = form.tz.trim()
    const action = form.actionType === "prompt" ? { type: "prompt", prompt: form.prompt } : form.actionType === "shell" ? { type: "shell", command: form.command } : { type: "code", code: form.code }
    const body: any = { name: form.name.trim(), trigger, action }
    if (form.sessionID.trim()) body.sessionID = form.sessionID.trim()
    if (form.directory.trim()) body.directory = form.directory.trim()
    if (form.expires.trim()) body.expires = form.expires.trim()
    if (form.timeout.trim()) body.timeout = form.timeout.trim()
    setBusy("create")
    try {
      await oc(connId, "POST", "/api/experimental/automation", { body })
      setOpen(false); setForm({ ...EMPTY }); await load(); app.toast("success", t("Saved"))
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setBusy(null) }
  }

  const act = async (item: any, kind: "pause" | "resume" | "run" | "delete") => {
    if (!connId) return
    setBusy(item.id + kind)
    try {
      if (kind === "delete") await oc(connId, "DELETE", "/api/experimental/automation/" + encodeURIComponent(item.id))
      else await oc(connId, "POST", "/api/experimental/automation/" + encodeURIComponent(item.id) + "/" + kind, { body: {} })
      await load()
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setBusy(null) }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div><h1>{t("Automations")}</h1><p className="muted">{t("Automations")}</p></div>
        <div className="header-actions"><Button variant="ghost" busy={loading} onClick={load}><RefreshCw size={14} />{t("Refresh")}</Button><Button variant="primary" onClick={() => { setForm({ ...EMPTY }); setOpen(true) }}><Plus size={15} />{t("New automation")}</Button></div>
      </div>
      {items.length === 0 && !loading ? <div className="card muted small pad">{t("No automations")}</div> : null}
      <div className="automation-list">
        {items.map((item) => (
          <div key={item.id} className="card automation-card">
            <div className="automation-head">
              <div className="grow">
                <div className="automation-name"><Clock size={15} />{item.name}<Badge tone={item.status === "active" ? "good" : item.status === "paused" ? "warn" : "default"}>{item.status}</Badge>{item.running ? <Loader2 size={13} className="spin" /> : null}</div>
                <div className="muted small">{describeTrigger(item.trigger, t)} · {describeAction(item.action, t)}</div>
                <div className="muted small">{t("Next run")}: {item.nextDueAt ? formatDateTime(item.nextDueAt, app.prefs.language) : "—"} · {t("Last run")}: {item.lastRunAt ? formatRelativeTime(item.lastRunAt, Date.now(), app.prefs.language) : "—"} · {t("Runs")}: {item.runCount ?? 0}</div>
                {item.lastOutput ? <details className="prompt-details"><summary>{t("Last output")}</summary><pre className="tool-pre">{String(item.lastOutput).slice(0, 4000)}</pre></details> : null}
                {item.lastOutcome && item.lastOutcome !== "fired" ? <div className="muted small">{t("Last outcome")}: {String(item.lastOutcome)}</div> : null}
              </div>
              <div className="automation-actions">
                {item.status === "paused" ? <IconButton label={t("Resume")} busy={busy === item.id + "resume"} onClick={() => act(item, "resume")}><Play size={15} /></IconButton> : <IconButton label={t("Pause")} busy={busy === item.id + "pause"} onClick={() => act(item, "pause")}><Pause size={15} /></IconButton>}
                <IconButton label={t("Run now")} busy={busy === item.id + "run"} onClick={() => act(item, "run")}><RefreshCw size={15} /></IconButton>
                <IconButton label={t("Delete")} busy={busy === item.id + "delete"} onClick={() => setPendingDelete(item)}><Trash2 size={15} /></IconButton>
              </div>
            </div>
          </div>
        ))}
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title={t("New automation")} wide footer={<><Button variant="ghost" onClick={() => setOpen(false)}>{t("Cancel")}</Button><Button variant="primary" busy={busy === "create"} onClick={create}>{t("Create")}</Button></>}>
        <div className="form-stack">
          <Field label={t("Automation name")}><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
          <div className="form-row">
            <Field label={t("Session ID")} hint={t("Optional. The conversation the prompt is sent to.")}><input value={form.sessionID} onChange={(event) => setForm({ ...form, sessionID: event.target.value })} spellCheck={false} /></Field>
            <Field label={t("Directory")} hint={t("Working directory when there is no session.")}><input value={form.directory} onChange={(event) => setForm({ ...form, directory: event.target.value })} spellCheck={false} /></Field>
          </div>
          <div className="form-row">
            <Field label={t("Trigger")}>
              <select value={form.triggerType} onChange={(event) => setForm({ ...form, triggerType: event.target.value })}>
                <option value="every">{t("Every interval (e.g. 15m, 2h)")}</option>
                <option value="cron">{t("Cron expression (e.g. 0 9 * * 1-5)")}</option>
                <option value="at">{t("Time (ISO, e.g. 2027-01-01T09:00)")}</option>
                <option value="event">{t("Event (MCP server push)")}</option>
              </select>
            </Field>
            {form.triggerType === "event" ? (
              <>
                <Field label={t("Server")}><input value={form.triggerServer} onChange={(event) => setForm({ ...form, triggerServer: event.target.value })} placeholder="github" spellCheck={false} /></Field>
                <Field label={t("Event")}><input value={form.triggerEvent} onChange={(event) => setForm({ ...form, triggerEvent: event.target.value })} placeholder="pull_request" spellCheck={false} /></Field>
              </>
            ) : (
              <Field label={form.triggerType === "every" ? t("every") : form.triggerType === "cron" ? "cron" : t("at")}>
                <input value={form.triggerValue} onChange={(event) => setForm({ ...form, triggerValue: event.target.value })} placeholder={form.triggerType === "every" ? t("1 hour") : form.triggerType === "cron" ? "0 9 * * 1-5" : t("in 20 minutes")} spellCheck={false} />
              </Field>
            )}
          </div>
          <div className="form-row">
            <Field label={t("Timezone (optional)")}><input value={form.tz} onChange={(event) => setForm({ ...form, tz: event.target.value })} placeholder="Europe/Moscow" spellCheck={false} /></Field>
            <Field label={t("Expires (optional)")}><input value={form.expires} onChange={(event) => setForm({ ...form, expires: event.target.value })} placeholder={t("in 8 hours")} /></Field>
            <Field label={t("Timeout (optional)")}><input value={form.timeout} onChange={(event) => setForm({ ...form, timeout: event.target.value })} placeholder={t("10 minutes")} /></Field>
          </div>
          <Field label={t("Action")}>
            <select value={form.actionType} onChange={(event) => setForm({ ...form, actionType: event.target.value })}>
              <option value="prompt">{t("Prompt")}</option>
              <option value="shell">{t("Shell command")}</option>
              <option value="code">{t("Code Mode")}</option>
            </select>
          </Field>
          {form.actionType === "prompt" ? <Field label={t("Prompt")}><textarea rows={3} value={form.prompt} onChange={(event) => setForm({ ...form, prompt: event.target.value })} /></Field> : null}
          {form.actionType === "shell" ? <Field label={t("Shell command")}><textarea rows={2} value={form.command} onChange={(event) => setForm({ ...form, command: event.target.value })} spellCheck={false} /></Field> : null}
          {form.actionType === "code" ? <Field label={t("Code")}><textarea rows={4} value={form.code} onChange={(event) => setForm({ ...form, code: event.target.value })} spellCheck={false} /></Field> : null}
          <p className="muted small">{t("Automations run on the OpenCode server and follow its time zone. The server applies its own permissions to scheduled runs.")}</p>
        </div>
      </Modal>
      <ConfirmDialog
        open={Boolean(pendingDelete)}
        title={t("Delete")}
        body={pendingDelete?.name || ""}
        confirmLabel={t("Delete")}
        danger
        busy={Boolean(pendingDelete && busy === pendingDelete.id + "delete")}
        onCancel={() => setPendingDelete(null)}
        onConfirm={async () => { const item = pendingDelete; if (!item) return; await act(item, "delete"); setPendingDelete(null) }}
      />
    </div>
  )
}
