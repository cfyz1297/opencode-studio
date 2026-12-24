// Unified diff parsing shared by the UI and tests.
export function parseUnifiedDiff(patch) {
  const text = String(patch ?? "")
  const lines = []
  let oldLine = 0
  let newLine = 0
  let additions = 0
  let deletions = 0
  for (const raw of text.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ") || raw.startsWith("index ") || raw.startsWith("--- ") || raw.startsWith("+++ ") || raw.startsWith("new file mode") || raw.startsWith("deleted file mode") || raw.startsWith("similarity index") || raw.startsWith("rename from") || raw.startsWith("rename to")) {
      lines.push({ type: "meta", text: raw })
      continue
    }
    const hunk = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(raw)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      lines.push({ type: "hunk", text: raw })
      continue
    }
    if (raw.startsWith("+")) {
      lines.push({ type: "add", text: raw.slice(1), newNo: newLine++ })
      additions += 1
    } else if (raw.startsWith("-")) {
      lines.push({ type: "del", text: raw.slice(1), oldNo: oldLine++ })
      deletions += 1
    } else if (raw.startsWith(" ")) {
      lines.push({ type: "context", text: raw.slice(1), oldNo: oldLine++, newNo: newLine++ })
    } else if (raw.startsWith("\\")) {
      lines.push({ type: "meta", text: raw })
    } else {
      lines.push({ type: "context", text: raw, oldNo: oldLine++, newNo: newLine++ })
    }
  }
  return { lines, additions, deletions }
}

export function diffStats(files) {
  let additions = 0
  let deletions = 0
  for (const file of files || []) {
    additions += Number(file.additions) || 0
    deletions += Number(file.deletions) || 0
  }
  return { additions, deletions, files: (files || []).length }
}
