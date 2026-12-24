import React, { useEffect, useRef, useState } from "react"
import { ArrowUp, Folder, FolderOpen, Loader2, X } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { Modal, Button, IconButton } from "./ui"
import { basename, cn } from "../util"

function parentPath(path: string): string {
  const clean = path.replace(/[\\/]+$/, "")
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"))
  if (index <= 0) return clean.startsWith("/") ? "/" : clean
  const parent = clean.slice(0, index)
  if (/^[A-Za-z]:$/.test(parent)) return parent + "/"
  return parent || "/"
}

export default function WorkspacePicker({ open, onClose, onSelect }: { open: boolean; onClose: () => void; onSelect?: (path: string) => void }) {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const starting = chat.workspace || chat.location?.directory || ""
  const recentWorkspaces = (app.prefs.recentWorkspaces || []).slice(0, 6)
  const [path, setPath] = useState(starting)
  const [input, setInput] = useState(starting)
  const [entries, setEntries] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const loadSeq = useRef(0)

  const load = async (target: string) => {
    const connId = chat.connectionId
    if (!connId || !target) return
    const seq = ++loadSeq.current
    setLoading(true); setError(null)
    try {
      const response = await oc(connId, "GET", "/api/fs/list", { query: { location: { directory: target } } })
      if (seq !== loadSeq.current) return
      const list = (response?.data || []).filter((entry: any) => entry.type === "directory")
      setEntries(list)
      setPath(target)
      setInput(target)
    } catch (err: any) {
      if (seq === loadSeq.current) setError(err?.message || t("Something went wrong"))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (!open) return
    setPath(starting); setInput(starting); setEntries([])
    load(starting).catch(() => {})
  }, [open])

  const enter = (entry: any) => {
    const name = entry.path || entry.name || ""
    if (name.startsWith("/") || /^[A-Za-z]:[\\/]/.test(name)) load(name).catch(() => {})
    else load(path.replace(/[\\/]+$/, "") + "/" + name).catch(() => {})
  }
  const choose = (target: string) => {
    if (!target) return
    chat.setWorkspace(target)
    onSelect?.(target)
    onClose()
  }

  return (
    <Modal open={open} onClose={onClose} title={t("Choose workspace")} wide>
      <div className="workspace-picker">
        <form className="workspace-path-row" onSubmit={(event) => { event.preventDefault(); load(input).catch(() => {}) }}>
          <IconButton label={t("Parent folder")} type="button" onClick={() => load(parentPath(path)).catch(() => {})}><ArrowUp size={16} /></IconButton>
          <input value={input} onChange={(event) => setInput(event.target.value)} aria-label={t("Folder path")} placeholder="/path/to/project" />
          <Button type="submit" variant="default" size="sm">{t("Open folder")}</Button>
        </form>
        <div className="workspace-current"><FolderOpen size={15} /><span>{path || "—"}</span></div>
        <div className="workspace-list">
          {loading ? <div className="muted pad"><Loader2 size={16} className="spin" /></div> : null}
          {error ? <div className="error-banner">{error}</div> : null}
          {!loading && !error && entries.length === 0 ? <div className="muted pad">{t("Empty folder")}</div> : null}
          {entries.map((entry: any, index: number) => (
            <button key={(entry.path || index)} type="button" className="workspace-entry" onClick={() => enter(entry)}>
              <Folder size={15} /><span className="workspace-entry-name">{basename(entry.path || entry.name || "")}</span>
            </button>
          ))}
        </div>
        {recentWorkspaces.length > 0 ? (
          <div className="workspace-recent">
            <div className="muted small">{t("Recent workspaces")}</div>
            {recentWorkspaces.map((item) => (
              <button key={item} type="button" className={cn("workspace-recent-item", item === path && "is-active")} onClick={() => enter({ path: item })} title={item}>
                <FolderOpen size={13} /><span>{item}</span>
              </button>
            ))}
          </div>
        ) : null}
        <div className="modal-actions-row">
          <Button variant="primary" onClick={() => choose(path)} disabled={!path}>{t("Use this folder")}</Button>
          <Button variant="ghost" onClick={onClose}>{t("Cancel")}</Button>
        </div>
      </div>
    </Modal>
  )
}
