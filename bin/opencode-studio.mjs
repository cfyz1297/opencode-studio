#!/usr/bin/env node
import { main } from "../src/server/cli.mjs"

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write("Error: " + (error?.message || error) + "\n")
  if (process.env.OPENCODE_STUDIO_DEBUG) process.stderr.write((error?.stack || "") + "\n")
  process.exit(1)
})
