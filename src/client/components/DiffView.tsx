import React, { useMemo, useState } from "react"
import { ChevronDown, ChevronRight } from "lucide-react"
import { parseUnifiedDiff } from "../../shared/diff.mjs"
import { useT } from "../appStore"
import { cn } from "../util"

export function UnifiedDiff({ patch, className = "" }: { patch: string; className?: string }) {
  const parsed = useMemo(() => parseUnifiedDiff(patch), [patch])
  if (!patch) return null
  return (
    <div className={cn("diff-view", className)}>
      <table className="diff-table">
        <tbody>
          {parsed.lines.map((line: any, index: number) => {
            if (line.type === "hunk") return <tr key={index} className="diff-hunk"><td colSpan={3}>{line.text}</td></tr>
            if (line.type === "meta") return <tr key={index} className="diff-meta"><td colSpan={3}>{line.text}</td></tr>
            return (
              <tr key={index} className={"diff-" + line.type}>
                <td className="diff-no">{line.oldNo ?? ""}</td>
                <td className="diff-no">{line.newNo ?? ""}</td>
                <td className="diff-code"><span className="diff-sign">{line.type === "add" ? "+" : line.type === "del" ? "-" : " "}</span>{line.text}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function FileDiffCard({ file }: { file: any }) {
  const t = useT()
  const [open, setOpen] = useState(true)
  const status = file.status || "modified"
  return (
    <div className="file-diff-card">
      <button type="button" className="file-diff-head" onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        <span className={cn("file-status", "status-" + status)}>{status[0]?.toUpperCase()}</span>
        <span className="file-diff-name" title={file.file}>{file.file}</span>
        <span className="diff-additions">+{file.additions ?? 0}</span>
        <span className="diff-deletions">-{file.deletions ?? 0}</span>
      </button>
      {open ? <UnifiedDiff patch={file.patch || ""} /> : null}
    </div>
  )
}
