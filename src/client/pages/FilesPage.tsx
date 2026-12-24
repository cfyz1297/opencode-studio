import React, { useEffect, useMemo, useRef, useState } from "react"
import { ArrowUp, Download, File, FilePlus, Folder, FolderOpen, Loader2, RefreshCw, Save, Search, Upload, X } from "lucide-react"
import { useApp, useT } from "../appStore"
import { useChat } from "../chatStore"
import { oc } from "../api"
import { Button, ConfirmDialog, EmptyState, IconButton, Modal, Spinner } from "../components/ui"
import WorkspacePicker from "../components/WorkspacePicker"
import Markdown from "../components/Markdown"
import { basename, cn, downloadFile } from "../util"

function joinPath(base: string, rel: string): string {
  if (!rel) return base
  if (rel.startsWith("/") || /^[A-Za-z]:[\\/]/.test(rel)) return rel
  if (base === "/") return "/" + rel
  return base.replace(/[\\/]+$/, "") + "/" + rel
}
function parentPath(path: string): string {
  const clean = path.replace(/[\\/]+$/, "")
  const index = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"))
  if (index <= 0) return clean.startsWith("/") ? "/" : clean
  const parent = clean.slice(0, index)
  return /^[A-Za-z]:$/.test(parent) ? parent + "/" : parent || "/"
}
function encodePath(path: string): string {
  return path.split("/").map((segment) => encodeURIComponent(segment)).join("/")
}
function looksText(mime: string, name: string): boolean {
  if (mime.startsWith("text/") || /json|xml|javascript|typescript|yaml|x-sh|toml|markdown/.test(mime)) return true
  return /\.(md|markdown|txt|json|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|c|h|cpp|cs|php|sh|bash|zsh|yml|yaml|toml|ini|cfg|conf|css|scss|html|htm|svg|xml|sql|csv|log|env|gitignore|lock)$/i.test(name)
}

export default function FilesPage() {
  const t = useT()
  const app = useApp()
  const chat = useChat()
  const connId = chat.connectionId
  const workspace = chat.workspace || chat.location?.directory || ""
  const [dir, setDir] = useState("")
  const [input, setInput] = useState("")
  const [entries, setEntries] = useState<any[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState("")
  const [searching, setSearching] = useState(false)
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [preview, setPreview] = useState<any | null>(null)
  const [editText, setEditText] = useState("")
  const [previewMode, setPreviewMode] = useState<"source" | "rendered">("source")
  const [saving, setSaving] = useState(false)
  const [newOpen, setNewOpen] = useState(false)
  const [newName, setNewName] = useState("")
  const [discardOpen, setDiscardOpen] = useState(false)
  const uploadRef = useRef<HTMLInputElement>(null)
  const loadSeq = useRef(0)
  const searchSeq = useRef(0)
  const openSeq = useRef(0)

  useEffect(() => () => {
    if (preview?.url) { try { URL.revokeObjectURL(preview.url) } catch { /* ignore */ } }
  }, [preview?.url])

  const load = async (target = dir) => {
    if (!connId || !target) return
    const seq = ++loadSeq.current
    searchSeq.current++
    setSearching(false)
    setLoading(true); setError(null)
    try {
      const response = await oc(connId, "GET", "/api/fs/list", { query: { location: { directory: target } } })
      if (seq !== loadSeq.current) return
      const list = Array.isArray(response?.data) ? response.data : []
      setEntries(list.slice().sort((a: any, b: any) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1
        return String(a.path).localeCompare(String(b.path))
      }))
      setDir(target); setInput(target); setSearch("")
    } catch (err: any) {
      if (seq !== loadSeq.current) return
      setError(err?.message || "Failed"); setEntries([])
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }

  useEffect(() => {
    if (workspace) load(workspace)
  }, [workspace, connId])

  const doSearch = async () => {
    if (!connId || !dir) return
    const query = search.trim()
    if (!query) { load(dir); return }
    loadSeq.current++
    setLoading(false)
    const seq = ++searchSeq.current
    setSearching(true); setError(null)
    try {
      const response = await oc(connId, "GET", "/api/fs/find", { query: { query, limit: 100, location: { directory: dir } } })
      if (seq !== searchSeq.current) return
      setEntries(Array.isArray(response?.data) ? response.data : [])
    } catch (err: any) {
      if (seq === searchSeq.current) setError(err?.message || "Failed")
    } finally {
      if (seq === searchSeq.current) setSearching(false)
    }
  }

  const openEntry = async (entry: any) => {
    if (!connId) return
    if (entry.type === "directory") {
      const target = entry.path.startsWith("/") || /^[A-Za-z]:/.test(entry.path) ? entry.path : joinPath(dir, entry.path)
      setSearch(""); await load(target); return
    }
    const relative = entry.path
    const seq = ++openSeq.current
    setPreview({ name: relative, loading: true, text: null, url: null, mime: "", editable: false })
    try {
      const response = await oc(connId, "GET", "/api/fs/read/" + encodePath(relative), { query: { location: { directory: dir } }, raw: true })
      if (seq !== openSeq.current) { try { await response.body?.cancel() } catch { /* ignore */ } return }
      const mime = response.headers.get("content-type") || ""
      const size = Number(response.headers.get("content-length") || 0)
      if (mime.startsWith("image/")) {
        const blob = await response.blob()
        if (seq !== openSeq.current) return
        setPreview({ name: relative, url: URL.createObjectURL(blob), mime, text: null, loading: false, editable: false })
      } else if (looksText(mime, relative) && (size === 0 || size < 2 * 1024 * 1024)) {
        const text = await response.text()
        if (seq !== openSeq.current) return
        setEditText(text)
        setPreviewMode("source")
        setPreview({ name: relative, text, mime, url: null, loading: false, editable: true })
      } else {
        try { await response.body?.cancel() } catch { /* ignore */ }
        if (seq !== openSeq.current) return
        setPreview({ name: relative, url: null, mime, text: null, loading: false, editable: false, binary: true })
      }
    } catch (err: any) {
      if (seq === openSeq.current) setPreview({ name: relative, error: err?.message || "Failed", loading: false })
    }
  }

  const writeFile = async (relative: string, data: string | Uint8Array, mime = "text/plain") => {
    if (!connId) return
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data
    await oc(connId, "POST", "/api/experimental/fs/write", { query: { path: relative, location: { directory: dir } }, body: bytes, headers: { "content-type": mime } })
  }

  const savePreview = async () => {
    if (!preview || !preview.editable) return
    setSaving(true)
    try {
      await writeFile(preview.name, editText, preview.mime || "text/plain")
      setPreview({ ...preview, text: editText })
      app.toast("success", t("File saved"))
      await load(dir)
    } catch (err: any) { app.toast("error", err?.message || "Failed") } finally { setSaving(false) }
  }

  const createFile = async () => {
    const name = newName.trim()
    if (!name) return
    try {
      await writeFile(name, "", "text/plain")
      setNewOpen(false); setNewName("")
      await load(dir)
      await openEntry({ path: name, type: "file" })
    } catch (err: any) { app.toast("error", err?.message || "Failed") }
  }

  const upload = async (files: FileList | null) => {
    if (!files || files.length === 0) return
    for (const file of Array.from(files)) {
      try {
        const buffer = new Uint8Array(await file.arrayBuffer())
        await writeFile(file.name, buffer, file.type || "application/octet-stream")
      } catch (err: any) { app.toast("error", file.name + ": " + (err?.message || "Failed")) }
    }
    if (uploadRef.current) uploadRef.current.value = ""
    await load(dir)
  }

  const closePreview = () => {
    openSeq.current++
    setDiscardOpen(false)
    setPreview(null)
  }
  const dirty = Boolean(preview?.editable && editText !== (preview.text ?? ""))
  useEffect(() => {
    if (!dirty) return
    const warnUnsaved = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = "" }
    window.addEventListener("beforeunload", warnUnsaved)
    return () => window.removeEventListener("beforeunload", warnUnsaved)
  }, [dirty])
  const requestClosePreview = () => {
    if (dirty) setDiscardOpen(true)
    else closePreview()
  }

  const downloadPreview = async () => {
    if (!connId || !preview) return
    try {
      if (preview.text !== null && preview.editable) { downloadFile(preview.name.split("/").pop() || "file", editText, "text/plain"); return }
      const response = await oc(connId, "GET", "/api/fs/read/" + encodePath(preview.name), { query: { location: { directory: dir } }, raw: true })
      downloadFile(preview.name.split("/").pop() || "file", await response.blob())
    } catch (err: any) { app.toast("error", err?.message || "Failed") }
  }

  const isMarkdown = preview?.name && /\.(md|markdown)$/i.test(preview.name)

  return (
    <div className="page files-page">
      <div className="page-header">
        <div><h1>{t("Files")}</h1><p className="muted">{t("File browser")} · {dir || "—"}</p></div>
        <div className="header-actions">
          <Button variant="ghost" onClick={() => setWorkspaceOpen(true)}><FolderOpen size={14} />{t("Choose workspace")}</Button>
          <Button variant="ghost" onClick={() => load(dir)}><RefreshCw size={14} />{t("Refresh")}</Button>
          <Button variant="default" onClick={() => { setNewName(""); setNewOpen(true) }}><FilePlus size={14} />{t("New file")}</Button>
          <Button variant="primary" onClick={() => uploadRef.current?.click()}><Upload size={14} />{t("Upload files")}</Button>
          <input ref={uploadRef} type="file" multiple hidden onChange={(event) => upload(event.target.files)} />
        </div>
      </div>
      <div className="files-toolbar">
        <IconButton label={t("Parent folder")} onClick={() => load(parentPath(dir))}><ArrowUp size={16} /></IconButton>
        <form className="files-path" onSubmit={(event) => { event.preventDefault(); load(input) }}>
          <FolderOpen size={14} /><input value={input} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && input !== dir) { event.preventDefault(); setInput(dir) } }} aria-label={t("Folder path")} enterKeyHint="go" autoCapitalize="off" autoComplete="off" spellCheck={false} />
        </form>
        <form className="files-search" role="search" aria-busy={searching} onSubmit={(event) => { event.preventDefault(); doSearch() }}>
          <Search size={14} /><input type="search" inputMode="search" enterKeyHint="search" autoCapitalize="off" spellCheck={false} value={search} onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape" && search) { event.preventDefault(); setSearch(""); load(dir) } }} placeholder={t("Search files")} aria-label={t("Search files")} />
          {searching ? <Loader2 size={13} className="spin" /> : null}
        </form>
      </div>
      {error ? <div className="error-banner">{error}</div> : null}
      {loading ? <div className="loading-chat"><Spinner /><span>{t("Loading…")}</span></div> : null}
      {!loading && entries.length === 0 && !error ? <EmptyState title={t("No files")} body={dir} /> : null}
      <div className="file-grid">
        {entries.map((entry: any) => (
          <button key={entry.path} type="button" className={cn("file-row", entry.type === "directory" && "is-dir")} onClick={() => openEntry(entry)} title={entry.path}>
            {entry.type === "directory" ? <Folder size={16} /> : <File size={16} />}
            <span className="file-row-name">{basename(entry.path)}</span>
            {search ? <span className="file-row-path">{entry.path}</span> : null}
          </button>
        ))}
      </div>
      <Modal open={Boolean(preview)} onClose={requestClosePreview} title={preview?.name || ""} wide footer={preview ? (
        <>
          <Button variant="ghost" onClick={requestClosePreview}>{t("Close")}</Button>
          {isMarkdown && preview.editable ? <Button variant="ghost" onClick={() => setPreviewMode(previewMode === "source" ? "rendered" : "source")}>{previewMode === "source" ? t("Preview") : t("Edit")}</Button> : null}
          {preview.editable ? <Button variant="primary" busy={saving} disabled={!dirty} onClick={savePreview}><Save size={14} />{t("Save file")}</Button> : null}
          {!preview.loading ? <Button variant="default" onClick={downloadPreview}><Download size={14} />{t("Download")}</Button> : null}
        </>
      ) : null}>
        {preview?.loading ? <div className="loading-chat"><Spinner /><span>{t("Loading…")}</span></div> : null}
        {preview?.error ? <div className="error-banner">{preview.error}</div> : null}
        {preview?.url && preview.mime?.startsWith("image/") && !preview.loading && !preview.error ? <img className="file-preview-image" src={preview.url} alt={preview.name} /> : null}
        {preview && preview.text !== null && preview.text !== undefined && !preview.loading ? (
          isMarkdown && previewMode === "rendered" ? <div className="file-preview-md"><Markdown text={editText} /></div> : <textarea className="file-editor" value={editText} onChange={(event) => setEditText(event.target.value)} onKeyDown={(event) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") { event.preventDefault(); if (dirty && !saving) savePreview() } }} spellCheck={false} rows={22} />
        ) : null}
        {preview && preview.binary && !preview.loading && !preview.error ? <div className="muted pad">{t("Preview unavailable")}</div> : null}
      </Modal>
      <ConfirmDialog
        open={discardOpen}
        title={t("Discard changes?")}
        body={t("Unsaved edits will be lost.")}
        confirmLabel={t("Discard")}
        danger
        onCancel={() => setDiscardOpen(false)}
        onConfirm={() => { setDiscardOpen(false); closePreview() }}
      />
      <Modal open={newOpen} onClose={() => setNewOpen(false)} title={t("New file")} footer={<><Button variant="ghost" onClick={() => setNewOpen(false)}>{t("Cancel")}</Button><Button variant="primary" disabled={!newName.trim()} onClick={createFile}>{t("Create")}</Button></>}>
        <label className="field"><span className="field-label">{t("File path")}</span><input autoFocus value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="src/new-file.ts" spellCheck={false} /></label>
      </Modal>
      <WorkspacePicker open={workspaceOpen} onClose={() => setWorkspaceOpen(false)} onSelect={(path) => load(path)} />
    </div>
  )
}
