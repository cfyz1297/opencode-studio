import os from "node:os"
import path from "node:path"

export function resolveStudioHome(env = process.env) {
  if (env.OPENCODE_STUDIO_HOME && env.OPENCODE_STUDIO_HOME.trim()) return path.resolve(env.OPENCODE_STUDIO_HOME)
  const base = env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim() ? path.resolve(env.XDG_DATA_HOME) : path.join(os.homedir(), ".local", "share")
  return path.join(base, "opencode-studio")
}

export function createPaths(home) {
  const root = path.resolve(home)
  const join = (...parts) => path.join(root, ...parts)
  return {
    root,
    settings: join("settings.json"),
    connections: join("connections.json"),
    sessions: join("sessions.json"),
    devices: join("devices.json"),
    masterKey: join("master.key"),
    hostToken: join("host-token"),
    pidFile: join("studio.pid"),
    lockFile: join("studio.lock"),
    logsDir: join("logs"),
    logFile: join("logs", "studio.log"),
    engineLog: join("logs", "opencode.log"),
    engineDir: join("engine"),
    engineBinDir: join("engine", "bin"),
    engineDownloads: join("engine", "downloads"),
    cacheDir: join("cache"),
    backupsDir: join("backups"),
    lanDir: join("lan"),
    lanCert: join("lan", "cert.pem"),
    lanKey: join("lan", "key.pem"),
    isolatedHome: join("opencode-home"),
  }
}
