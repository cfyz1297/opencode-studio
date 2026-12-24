import React, { useEffect, useMemo, useState } from "react"
import { RefreshCw, ShieldCheck, Trash2 } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { Badge, Button, ConfirmDialog, EmptyState, IconButton, Spinner } from "../components/ui"
import PermissionCard from "../components/PermissionCard"

export default function PermissionsPage() {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const connId = chat.connectionId
  const [saved, setSaved] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [busyID, setBusyID] = useState<string | null>(null)
  const [pendingRemove, setPendingRemove] = useState<any | null>(null)
  const pending = useMemo(() => Object.values(chat.sessionPermissions).flat(), [chat.sessionPermissions])

  const load = async () => {
    if (!connId) return
    setLoading(true)
    chat.loadGlobalPending().catch(() => {})
    try {
      const savedRes = await oc(connId, "GET", "/api/permission/saved")
      setSaved(Array.isArray(savedRes?.data) ? savedRes.data : [])
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setLoading(false) }
  }
  useEffect(() => { load() }, [connId])

  const reply = async (request: any, decision: "once" | "always" | "reject", message?: string) => {
    if (!connId) return
    await chat.replyPermission(request.sessionID, request.id, decision, message)
  }

  const removeSaved = async (item: any) => {
    if (!connId) return
    setBusyID(item.id)
    try {
      await oc(connId, "DELETE", "/api/permission/saved/" + encodeURIComponent(item.id))
      setSaved((previous) => previous.filter((entry) => entry.id !== item.id))
    } catch (error: any) { app.toast("error", error?.message || "Failed") } finally { setBusyID(null) }
  }

  return (
    <div className="page">
      <div className="page-header">
        <div><h1>{t("Permissions")}</h1><p className="muted">{t("Pending requests")} · {t("Saved permissions")}</p></div>
        <Button variant="ghost" busy={loading} onClick={load}><RefreshCw size={14} />{t("Refresh")}</Button>
      </div>
      <section className="section">
        <div className="section-title"><ShieldCheck size={16} />{t("Pending requests")}{pending.length ? <Badge tone="warn">{pending.length}</Badge> : null}</div>
        {pending.length === 0 ? <div className="card muted small pad">{t("No pending requests")}</div> : null}
        <div className="pending-list">
          {pending.map((request) => (
            <div key={request.id} className="pending-item">
              <div className="muted small">{t("Session")} <code>{request.sessionID}</code></div>
              <PermissionCard request={request} onReply={(decision, message) => reply(request, decision, message)} />
            </div>
          ))}
        </div>
      </section>
      <section className="section">
        <div className="section-title"><ShieldCheck size={16} />{t("Saved permissions")}<span className="muted small">{saved.length}</span></div>
        <p className="muted small">{t("Permission rules are managed per project. Saved \"Allow always\" decisions appear here.")}</p>
        {saved.length === 0 ? <div className="card muted small pad">{t("No saved permissions")}</div> : null}
        <div className="saved-list">
          {saved.map((item) => (
            <div key={item.id} className="saved-row">
              <div className="grow">
                <div><code>{item.action}</code> <span className="muted">{t("on")}</span> <code>{item.resource}</code></div>
                <div className="muted small">{t("Project")} {item.projectID}</div>
              </div>
              <IconButton label={t("Remove rule")} onClick={() => setPendingRemove(item)} disabled={busyID === item.id}>{busyID === item.id ? <Spinner size={14} /> : <Trash2 size={15} />}</IconButton>
            </div>
          ))}
        </div>
      </section>
      <ConfirmDialog
        open={Boolean(pendingRemove)}
        title={t("Remove rule")}
        body={pendingRemove ? pendingRemove.action + " · " + pendingRemove.resource : ""}
        confirmLabel={t("Remove")}
        danger
        onCancel={() => setPendingRemove(null)}
        onConfirm={async () => { const item = pendingRemove; setPendingRemove(null); if (item) await removeSaved(item) }}
      />
    </div>
  )
}
