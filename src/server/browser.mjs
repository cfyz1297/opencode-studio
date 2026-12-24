import { spawn } from "node:child_process"

// Opens a URL in the desktop browser. Best effort: failures are ignored.
export function openBrowserUrl(url) {
  try {
    const target = new URL(String(url))
    if (target.protocol !== "http:" && target.protocol !== "https:") return false
    const safeUrl = target.toString()
    const platform = process.platform
    let command
    let args
    if (platform === "darwin") { command = "open"; args = [safeUrl] }
    else if (platform === "win32") { command = "cmd"; args = ["/c", "start", "", safeUrl] }
    else { command = "xdg-open"; args = [safeUrl] }
    const child = spawn(command, args, { stdio: "ignore", detached: true })
    child.on("error", () => {})
    child.unref()
    return true
  } catch { return false }
}
