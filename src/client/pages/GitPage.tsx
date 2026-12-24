import React, { useEffect, useMemo, useRef, useState } from "react"
import { GitBranch, GitCommit, Plus, RefreshCw, Trash2 } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { Badge, Button, ConfirmDialog, EmptyState, Field, IconButton, Modal, Spinner } from "../components/ui"
import { FileDiffCard } from "../components/DiffView"
import WorkspacePicker from "../components/WorkspacePicker"

export default function GitPage() {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const connId = chat.connectionId
  const directory = chat.workspace || chat.location?.directory || ""
  const [info, setInfo] = useState<any | null>(null)
  const [status, setStatus] = useState<any[]>([])
  const [diffs, setDiffs] = useState<any[]>([])
  const [branches, setBranches] = useState<string[]>([])
  const [projectID, setProjectID] = useState<string | null>(null)
  const [worktrees, setWorktrees] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [form, setForm] = useState({ name: "", branch: "" })
  const [busy, setBusy] = useState<string | null>(null)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [pendingRemove, setPendingRemove] = useState<any | null>(null)
  const loadSeq = useRef(0)

  const locationQuery = directory ? { location: { directory } } : undefined

  const load = async () => {
    if (!connId || !directory) return
    const seq = ++loadSeq.current
    setLoading(true); setError(null)
    try {
      const [infoRes, statusRes, branchRes, diffRes, locationRes] = await Promise.all([
        oc(connId, "GET", "/api/vcs", { query: locationQuery }).catch(() => null),
        oc(connId, "GET", "/api/vcs/status", { query: locationQuery }).catch(() => null),
        oc(connId, "GET", "/api/vcs/branch", { query: locationQuery }).catch(() => null),
        oc(connId, "GET", "/api/vcs/diff", { query: { ...locationQuery, mode: "working", context: "3" } }).catch(() => null),
        oc(connId, "GET", "/api/location", { query: locationQuery }).catch(() => null),
      ])
      if (seq !== loadSeq.current) return
      const vcsInfo = infoRes?.data || null
      setInfo(vcsInfo)
      setStatus(Array.isArray(statusRes?.data) ? statusRes.data : [])
      setBranches(Array.isArray(branchRes?.data) ? branchRes.data : [])
      setDiffs(Array.isArray(diffRes?.data) ? diffRes.data : [])
      const pid = locationRes?.project?.id || chat.location?.project?.id || null
      setProjectID(pid)
      if (pid) {
        const treeRes = await oc(connId, "GET", "/api/worktree", { query: { projectID: pid } }).catch(() => null)
        if (seq !== loadSeq.current) return
        const raw = treeRes?.data ?? treeRes?.worktrees ?? treeRes
        setWorktrees(Array.isArray(raw) ? raw : Array.isArray(raw?.tree) ? raw.tree : [])
      } else setWorktrees([])
    } catch (err: any) {
      if (seq === loadSeq.current) setError(err?.message || "Failed")
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }

  useEffect(() => { load() }, [connId, directory])

  const createWorktree = async () => {
    if (!connId || !projectID) return
    setBusy("create")
    try {
      const body: any = { projectID }
      if (form.name.trim()) body.name = form.name.trim()
      if (form.branch.trim()) body.branch = form.branch.trim()
      await oc(connId, "POST", "/api/worktree", { body })
      setCreateOpen(false); setForm({ name: "", branch: "" }); await load()
      app.toast("success", t("Saved"))
    } catch (err: any) { app.toast("error", err?.message || "Failed") } finally { setBusy(null) }
  }
  const removeWorktree = async (tree: any) => {
    if (!connId || !projectID) return
    const treeDir = typeof tree === "string" ? tree : (tree.directory || tree.path)
    if (!treeDir) return
    setBusy(treeDir)
    try {
      await oc(connId, "DELETE", "/api/worktree", { body: { projectID, directory: treeDir, force: false } })
      await load()
    } catch (err: any) { app.toast("error", err?.message || "Failed") } finally { setBusy(null) }
  }

  const branch = info?.branch?.current || info?.branch?.name || branches[0] || "—"
  const defaultBranch = info?.branch?.default || ""
  const isGit = Boolean(info?.branch?.current) || status.length > 0 || Boolean(info?.provider)
  return (
    <div className="page">
      <div className="page-header">
        <div><h1>{t("Git & worktrees")}</h1><p className="muted">{directory || "—"}</p></div>
        <div className="header-actions">
          <Button variant="ghost" onClick={() => setWorkspaceOpen(true)}>{t("Choose workspace")}</Button>
          <Button variant="ghost" busy={loading} onClick={load}><RefreshCw size={14} />{t("Refresh")}</Button>
          {projectID ? <Button variant="primary" onClick={() => setCreateOpen(true)}><Plus size={15} />{t("Create worktree")}</Button> : null}
        </div>
      </div>
      {error ? <div className="error-banner">{error}</div> : null}
      <div className="card settings-card git-summary">
        <div className="git-summary-row">
          <div><div className="small muted">{t("Branch")}</div><div className="git-branch"><GitBranch size={16} />{branch}</div></div>
          {defaultBranch ? <div><div className="small muted">{t("Default")}</div><div>{defaultBranch}</div></div> : null}
          <div><div className="small muted">{t("Provider")}</div><div>{info?.provider || (isGit ? "git" : "—")}</div></div>
          <div><div className="small muted">{t("Changes")}</div><div>{status.length}</div></div>
        </div>
      </div>
      {loading && !info ? <div className="loading-chat"><Spinner /></div> : null}
      {!loading && !isGit ? <EmptyState title={t("Not a git repository")} body={directory} /> : null}
      {isGit ? (
        <>
          <section className="section">
            <div className="section-title"><GitCommit size={16} />{t("Changes")}<span className="muted small">{status.length}</span></div>
            {status.length === 0 ? <div className="card muted small pad">{t("No uncommitted changes")}</div> : null}
            <div className="git-status-list">
              {status.map((item: any) => (
                <div key={item.file} className="git-status-row">
                  <Badge tone={item.status === "added" ? "good" : item.status === "deleted" ? "bad" : "warn"}>{item.status}</Badge>
                  <span className="grow mono small">{item.file}</span>
                  <span className="diff-additions">+{item.additions}</span>
                  <span className="diff-deletions">-{item.deletions}</span>
                </div>
              ))}
            </div>
            {diffs.length > 0 ? (
              <div className="git-diffs">
                {diffs.map((file: any, index: number) => <FileDiffCard key={file.file || index} file={file} />)}
              </div>
            ) : null}
          </section>
          <section className="section">
            <div className="section-title"><GitBranch size={16} />{t("Worktrees")}<span className="muted small">{worktrees.length}</span></div>
            {worktrees.length === 0 ? <div className="card muted small pad">{t("No worktrees")}</div> : null}
            <div className="worktree-list">
              {worktrees.map((tree: any, index: number) => {
                const treeDir = typeof tree === "string" ? tree : (tree.directory || tree.path || JSON.stringify(tree))
                return (
                  <div key={treeDir + index} className="worktree-row">
                    <span className="grow mono small">{treeDir}</span>
                    <IconButton label={t("Remove worktree")} busy={busy === treeDir} onClick={() => setPendingRemove(tree)}><Trash2 size={15} /></IconButton>
                  </div>
                )
              })}
            </div>
            {branches.length > 0 ? (
              <details className="card detail-card"><summary className="detail-summary"><span className="detail-title">{t("Branch")} ({branches.length})</span></summary><div className="detail-body"><div className="pairing-links">{branches.map((name) => <code key={name}>{name}</code>)}</div></div></details>
            ) : null}
          </section>
        </>
      ) : null}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title={t("Create worktree")} footer={<><Button variant="ghost" onClick={() => setCreateOpen(false)}>{t("Cancel")}</Button><Button variant="primary" busy={busy === "create"} onClick={createWorktree}>{t("Create")}</Button></>}>
        <div className="form-stack">
          <Field label={t("Name")} hint={t("Optional worktree name")}><input value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
          <Field label={t("Branch")} hint={defaultBranch ? t("Defaults to {branch}", { branch: defaultBranch }) : t("Optional branch name")}><input value={form.branch} onChange={(event) => setForm({ ...form, branch: event.target.value })} spellCheck={false} /></Field>
        </div>
      </Modal>
      <WorkspacePicker open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} />
      <ConfirmDialog
        open={Boolean(pendingRemove)}
        title={t("Remove worktree")}
        body={pendingRemove ? (typeof pendingRemove === "string" ? pendingRemove : (pendingRemove.directory || pendingRemove.path || "")) : ""}
        confirmLabel={t("Remove")}
        danger
        onCancel={() => setPendingRemove(null)}
        onConfirm={async () => { const tree = pendingRemove; setPendingRemove(null); if (tree) await removeWorktree(tree) }}
      />
    </div>
  )
}
