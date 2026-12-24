import os from "node:os"
import { redactText, redactValue } from "../shared/redact.mjs"

export function buildDiagnostics({ appInfo, paths, settings, engine, connections, auth, lan, logger, extraSecrets = [] }) {
  const engineStatus = engine.status()
  const report = {
    generatedAt: new Date().toISOString(),
    app: { name: appInfo.name, version: appInfo.version },
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      release: os.release(),
      hostname: os.hostname(),
      uptimeSeconds: Math.round(process.uptime()),
    },
    paths: { home: paths.root, logs: paths.logsDir, backups: paths.backupsDir, engine: paths.engineDir },
    settings: {
      engine: {
        mode: settings.engine.mode,
        path: settings.engine.path,
        hostname: settings.engine.hostname,
        port: settings.engine.port,
        cwd: settings.engine.cwd,
        autoInstall: settings.engine.autoInstall,
        autoStart: settings.engine.autoStart,
        autoRestart: settings.engine.autoRestart,
        isolatedHome: settings.engine.isolatedHome,
        envKeys: Object.keys(settings.engine.env || {}),
      },
      host: { port: settings.host.port, publicUrl: settings.host.publicUrl },
      lan: { enabled: settings.lan.enabled, port: settings.lan.port },
      updates: settings.updates,
    },
    engine: {
      state: engineStatus.state,
      version: engineStatus.version,
      port: engineStatus.port,
      pid: engineStatus.pid,
      binaryPath: engineStatus.binaryPath,
      binarySource: engineStatus.binarySource,
      lastError: engineStatus.lastError ? redactText(engineStatus.lastError, extraSecrets) : null,
      updating: engineStatus.updating,
      progress: engineStatus.progress,
    },
    connections: connections.list().map((connection) => ({
      id: connection.id,
      kind: connection.kind,
      name: connection.name,
      url: connection.url,
      api: connection.api,
      passwordSet: connection.passwordSet,
      status: connection.status || null,
    })),
    devices: auth.listDevices().map((device) => ({ id: device.id, name: device.name, createdAt: device.createdAt, lastSeenAt: device.lastSeenAt, ip: device.ip })),
    sessions: { active: auth.listSessions().length },
    lan: lan ? { enabled: lan.enabled, listening: lan.listening, port: lan.port, addresses: lan.addresses || [] } : null,
    logs: { studio: (logger.recent(250) || []).map((line) => redactText(line, extraSecrets)), engine: engine.logs(250).map((line) => redactText(line, extraSecrets)) },
  }
  return redactValue(report, "", extraSecrets)
}

export function formatDiagnosticsText(report) {
  const lines = []
  lines.push("OpenCode Studio diagnostics")
  lines.push("Generated: " + report.generatedAt)
  lines.push("App: " + report.app.name + " " + report.app.version)
  lines.push("Node: " + report.runtime.node + " (" + report.runtime.platform + "/" + report.runtime.arch + ")")
  lines.push("")
  lines.push("Engine: " + report.engine.state + (report.engine.version ? " v" + report.engine.version : ""))
  lines.push("  binary: " + (report.engine.binaryPath || "not found") + " (" + (report.engine.binarySource || "n/a") + ")")
  lines.push("  error: " + (report.engine.lastError || "none"))
  lines.push("Paths: " + report.paths.home)
  lines.push("LAN: " + (report.lan && report.lan.enabled ? "enabled on port " + report.lan.port : "disabled"))
  lines.push("Connections: " + report.connections.map((item) => item.name + " (" + item.url + ")").join(", "))
  lines.push("")
  lines.push("--- Studio log (tail) ---")
  lines.push(...report.logs.studio.slice(-60))
  lines.push("")
  lines.push("--- Engine log (tail) ---")
  lines.push(...report.logs.engine.slice(-60))
  return lines.join("\n") + "\n"
}
