#!/usr/bin/env node
// llm-wiki-server entry point.
import { loadConfig, startServer } from "./server.js"

async function main(): Promise<void> {
  const config = loadConfig()
  const { server, port } = await startServer(config)
  const address = server.address()
  const host = typeof address === "object" && address ? address.address : config.host
  console.log(`llm-wiki-server listening on http://${host}:${port}`)
  console.log(`  API prefix: /api/v1`)
  console.log(`  Auth: ${config.allowUnauthenticated ? "unauthenticated (loopback)" : config.token ? `token (${config.tokenSource})` : "none configured — 401 expected"}`)
  console.log(`  Projects: ${config.appStatePath ?? "(no app state)"}`)

  const shutdown = () => {
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 500).unref()
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
}

main().catch((e) => {
  console.error("Failed to start llm-wiki-server:", e)
  process.exit(1)
})
