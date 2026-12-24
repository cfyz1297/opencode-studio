import fs from "node:fs"
import path from "node:path"
import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const testsDir = path.join(root, "tests")
const extra = process.argv.slice(2)
const files = fs.readdirSync(testsDir).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => path.join(testsDir, name))
const child = spawn(process.execPath, ["--test", "--test-reporter=spec", ...extra, ...files], { cwd: root, stdio: "inherit", env: process.env })
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  process.exit(code ?? 1)
})
