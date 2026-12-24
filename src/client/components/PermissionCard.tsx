import React, { useState } from "react"
import { ShieldAlert, ShieldCheck } from "lucide-react"
import { Button } from "./ui"
import { useT } from "../appStore"

export default function PermissionCard({ request, onReply }: { request: any; onReply: (decision: "once" | "always" | "reject", message?: string) => Promise<void> }) {
  const t = useT()
  const [busy, setBusy] = useState<string | null>(null)
  const [showReject, setShowReject] = useState(false)
  const [message, setMessage] = useState("")
  const resources: string[] = Array.isArray(request.resources) ? request.resources : []
  const reply = async (decision: "once" | "always" | "reject", note?: string) => {
    if (busy) return
    setBusy(decision)
    try { await onReply(decision, note) } finally { setBusy(null) }
  }
  return (
    <div className="permission-card" role="alertdialog" aria-label={t("Permission required")}>
      <div className="permission-head">
        <ShieldAlert size={18} />
        <div>
          <div className="permission-title">{t("Permission required")}</div>
          <div className="permission-sub">{request.action ? <code>{request.action}</code> : null}{request.message ? <span> · {request.message}</span> : null}</div>
        </div>
      </div>
      {resources.length ? (
        <div className="permission-resources">
          {resources.map((resource, index) => <code key={index} title={resource}>{resource}</code>)}
        </div>
      ) : null}
      {request.metadata && Object.keys(request.metadata).length ? (
        <div className="permission-meta"><pre>{typeof request.metadata === "string" ? request.metadata : JSON.stringify(request.metadata, null, 2)}</pre></div>
      ) : null}
      {showReject ? (
        <div className="permission-reject-form">
          <input value={message} onChange={(event) => setMessage(event.target.value)} placeholder={t("Reason (optional)")} autoFocus onKeyDown={(event) => { if (event.key === "Enter") reply("reject", message.trim() || undefined) }} />
          <Button size="sm" variant="danger" busy={busy === "reject"} onClick={() => reply("reject", message.trim() || undefined)}>{t("Reject")}</Button>
          <Button size="sm" variant="ghost" onClick={() => setShowReject(false)}>{t("Cancel")}</Button>
        </div>
      ) : (
        <div className="permission-actions">
          <Button size="sm" variant="primary" busy={busy === "once"} onClick={() => reply("once")}><ShieldCheck size={14} />{t("Allow once")}</Button>
          {request.save?.length ? <Button size="sm" variant="default" busy={busy === "always"} onClick={() => reply("always")}>{t("Allow always")}</Button> : null}
          <Button size="sm" variant="ghost" onClick={() => setShowReject(true)}>{t("Reject")}</Button>
        </div>
      )}
    </div>
  )
}
