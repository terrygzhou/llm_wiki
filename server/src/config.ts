// Service configuration. Env vars mirror the Rust desktop app's
// LLM_WIKI_* surface (ADR-001 §Decision 5).
export interface ServiceConfig {
  host: string
  port: number
  token: string | null
  tokenSource: "env" | "store" | "none"
  allowUnauthenticated: boolean
  allowLanAccess: boolean
  enabled: boolean
  mcpEnabled: boolean
  appStatePath: string | null
  appDataDir: string | null
  appState: Record<string, unknown> | null
}

import { homedir } from "node:os"
import { join } from "node:path"
import { readFileSync } from "node:fs"

function defaultAppDataDir(): string {
  if (process.env.LLM_WIKI_APP_DATA_DIR) return process.env.LLM_WIKI_APP_DATA_DIR
  const home = homedir()
  if (process.platform === "win32") {
    return join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "llm-wiki")
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "llm-wiki")
  }
  return join(process.env.XDG_DATA_HOME ?? join(home, ".local", "share"), "llm-wiki")
}

export function loadAppState(path: string | null): Record<string, unknown> | null {
  if (!path) return null
  try {
    const raw = readFileSync(path, "utf8")
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

export function loadConfig(): ServiceConfig {
  const appDataDir = defaultAppDataDir()
  const appStatePath = join(appDataDir, "app-state.json")
  const state = loadAppState(appStatePath)
  const apiConfig = (state?.apiConfig ?? {}) as Record<string, unknown>

  const envToken = process.env.LLM_WIKI_API_TOKEN?.trim()
  const storeToken = typeof apiConfig.token === "string" && apiConfig.token.trim()
    ? apiConfig.token.trim()
    : null
  const token = envToken || storeToken || null
  const tokenSource: ServiceConfig["tokenSource"] = envToken ? "env" : storeToken ? "store" : "none"

  return {
    host: process.env.LLM_WIKI_BIND_HOST ?? "127.0.0.1",
    port: Number(process.env.LLM_WIKI_PORT ?? 19828) || 19828,
    token,
    tokenSource,
    allowUnauthenticated: apiConfig.allowUnauthenticated === true,
    allowLanAccess: apiConfig.allowLanAccess === true,
    enabled: apiConfig.enabled !== false,
    mcpEnabled: apiConfig.mcpEnabled === true,
    appStatePath,
    appDataDir,
    appState: state,
  }
}
