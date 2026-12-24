import React, { useEffect, useState } from "react"
import { Loader2, Plug, Plus, RefreshCw, Trash2 } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { Badge, Button, ConfirmDialog, Field, IconButton, Modal } from "../components/ui"
import { cn } from "../util"

function statusLabel(status: any): string {
  const type = status?.status || status?.type || (typeof status === "string" ? status : "unknown")
  return type
}

const EMPTY_FORM = { name: "", type: "local", command: "", url: "", headers: "", environment: "", disabled: false }

export default function McpPage() {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const connId = chat.connectionId
  const directory = chat.workspace || chat.location?.directory || ""
  const [servers, setServers] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [addOpen, setAddOpen] = useState(false)
  const [pendingRemove, setPendingRemove] = useState<any | null>(null)
  const [form, setForm] = useState<any>({ ...EMPTY_FORM })

  const load = async () => {
    if (!connId) return
    setLoading(true)
    try {
      const response = await oc(connId, "GET", "/api/mcp", { query: directory ? { location: { directory } } : undefined })
      setServers(Array.isArray(response?.data) ? response.data : [])
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [connId, directory])

  const action = async (server: any, kind: "connect" | "disconnect" | "remove") => {
    if (!connId) return
    setBusy(server.name + ":" + kind)
    try {
      if (kind === "remove") await oc(connId, "DELETE", "/api/experimental/mcp/" + encodeURIComponent(server.name), { query: directory ? { location: { directory } } : undefined })
      else await oc(connId, "POST", "/api/experimental/mcp/" + encodeURIComponent(server.name) + "/" + kind, { body: {}, query: directory ? { location: { directory } } : undefined })
      await load()
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setBusy(null) }
  }

  const addServer = async () => {
    if (!connId) return
    if (!form.name.trim()) { app.toast("error", t("Name")); return }
    let config: any
    try {
      if (form.type === "local") {
        const command = form.command.trim().split(/\s+/).filter(Boolean)
        if (!command.length) { app.toast("error", t("Command")); return }
        config = { type: "local", command }
        if (form.environment.trim()) config.environment = JSON.parse(form.environment)
      } else {
        if (!form.url.trim()) { app.toast("error", t("URL")); return }
        config = { type: "remote", url: form.url.trim() }
        if (form.headers.trim()) config.headers = JSON.parse(form.headers)
      }
      if (form.disabled) config.disabled = true
    } catch { app.toast("error", t("Invalid JSON")); return }
    setBusy("add")
    try {
      await oc(connId, "PUT", "/api/experimental/mcp/" + encodeURIComponent(form.name.trim()), { body: { config }, query: directory ? { location: { directory } } : undefined })
      app.toast("success", t("MCP server added"))
      setAddOpen(false)
      setForm({ ...EMPTY_FORM })
      await load()
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setBusy(null) }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div><h1>{t("MCP servers")}</h1><p className="muted">{t("MCP servers")} · {directory}</p></div>
        <div className="header-actions"><Button variant="ghost" busy={loading} onClick={load}><RefreshCw size={14} />{t("Refresh")}</Button><Button variant="primary" onClick={() => { setForm({ ...EMPTY_FORM }); setAddOpen(true) }}><Plus size={15} />{t("Add MCP server")}</Button></div>
      </div>
      {servers.length === 0 && !loading ? <div className="card muted small pad">{t("No MCP servers configured")}</div> : null}
      <div className="mcp-list">
        {servers.map((server) => {
          const status = statusLabel(server.status)
          const bad = ["failed", "needs_auth", "needsAuth"].includes(status)
          return (
            <div key={server.name} className="card mcp-card">
              <div className="grow">
                <div className="mcp-name"><Plug size={15} />{server.title || server.name}<code className="detail-id">{server.name}</code>{server.integrationID ? <Badge>{server.integrationID}</Badge> : null}</div>
                <div className="mcp-status"><Badge tone={status === "connected" ? "good" : bad ? "bad" : status === "disabled" ? "default" : "warn"}>{status}</Badge>{server.status?.error ? <span className="muted small">{server.status.error}</span> : null}</div>
              </div>
              <div className="mcp-actions">
                {status === "connected" ? <Button size="sm" variant="ghost" busy={busy === server.name + ":disconnect"} onClick={() => action(server, "disconnect")}>{t("Disconnect")}</Button> : <Button size="sm" variant="default" busy={busy === server.name + ":connect"} onClick={() => action(server, "connect")}><Loader2 size={13} className={busy === server.name + ":connect" ? "spin" : "hidden"} />{t("Reconnect")}</Button>}
                <IconButton label={t("Remove server")} busy={busy === server.name + ":remove"} onClick={() => setPendingRemove(server)}><Trash2 size={15} /></IconButton>
              </div>
            </div>
          )
        })}
      </div>
      <Modal open={addOpen} onClose={() => setAddOpen(false)} title={t("Add MCP server")} footer={<><Button variant="ghost" onClick={() => setAddOpen(false)}>{t("Cancel")}</Button><Button variant="primary" busy={busy === "add"} onClick={addServer}>{t("Add")}</Button></>}>
        <div className="form-stack">
          <Field label={t("Name")}><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="github" /></Field>
          <Field label={t("Type")}><select value={form.type} onChange={(event) => setForm({ ...form, type: event.target.value })}><option value="local">{t("Local (stdio)")}</option><option value="remote">{t("Remote (HTTP)")}</option></select></Field>
          {form.type === "local" ? (
            <>
              <Field label={t("Command")} hint={t("e.g. npx -y @modelcontextprotocol/server-everything")}><input value={form.command} onChange={(event) => setForm({ ...form, command: event.target.value })} spellCheck={false} /></Field>
              <Field label={t("Environment (JSON object)")}><textarea rows={3} value={form.environment} onChange={(event) => setForm({ ...form, environment: event.target.value })} spellCheck={false} /></Field>
            </>
          ) : (
            <>
              <Field label={t("URL")}><input value={form.url} onChange={(event) => setForm({ ...form, url: event.target.value })} placeholder="https://mcp.example.com/sse" spellCheck={false} /></Field>
              <Field label={t("Headers (JSON)")}><textarea rows={3} value={form.headers} onChange={(event) => setForm({ ...form, headers: event.target.value })} spellCheck={false} /></Field>
            </>
          )}
          <label className="check-line"><input type="checkbox" checked={form.disabled} onChange={(event) => setForm({ ...form, disabled: event.target.checked })} /><span>{t("Disabled")}</span></label>
        </div>
      </Modal>
      <ConfirmDialog
        open={Boolean(pendingRemove)}
        title={t("Remove server")}
        body={pendingRemove?.name || ""}
        confirmLabel={t("Remove")}
        danger
        busy={Boolean(pendingRemove && busy === pendingRemove.name + ":remove")}
        onCancel={() => setPendingRemove(null)}
        onConfirm={async () => { const server = pendingRemove; if (!server) return; await action(server, "remove"); setPendingRemove(null) }}
      />
    </div>
  )
}
