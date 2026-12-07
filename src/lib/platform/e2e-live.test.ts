// EYWA-104 live end-to-end check: drives WebPlatform against a real local
// service server (no Tauri runtime). Skipped unless LLM_WIKI_E2E=1 so it
// never runs in the default suite.
import { describe, expect, it } from "vitest"
import { writeFileSync, rmSync } from "node:fs"

import { WebPlatform } from "./web"

const E2E = process.env.LLM_WIKI_E2E === "1"
const BASE_URL = process.env.LLM_WIKI_E2E_URL ?? "http://127.0.0.1:19999"
const PROJECT_PATH = process.env.LLM_WIKI_E2E_PROJECT ?? ""

describe.skipIf(!E2E)("WebPlatform live e2e (EYWA-104)", () => {
  const platform = new WebPlatform({ baseUrl: BASE_URL, changePollIntervalMs: 100 })

  it("file sync: startWatcher returns a queue and the /changes poller delivers events", async () => {
    const result = await platform.fileSync.startWatcher("e2e-project", PROJECT_PATH, undefined)
    expect(result).toHaveProperty("queue")
    expect(Array.isArray(result.changedTasks)).toBe(true)

    const events: string[] = []
    const unsubscribe = await platform.events.listen("file-sync://queue-updated", () => {
      events.push("queue-updated")
    })
    // Trigger a change the watcher can observe, then force a rescan so the
    // queue moves even without fs watching.
    writeFileSync(`${PROJECT_PATH}/e2e-probe.md`, "# E2E probe\n", "utf8")
    await platform.fileSync.rescanFiles("e2e-project", PROJECT_PATH, undefined, false)
    await new Promise((resolve) => setTimeout(resolve, 600))
    unsubscribe()
    rmSync(`${PROJECT_PATH}/e2e-probe.md`, { force: true })
    expect(events.length).toBeGreaterThan(0)
  })

  it("chat: startTurn round-trips against /chat without Tauri", async () => {
    const turn = await platform.agent.startTurn({
      projectId: PROJECT_PATH,
      llmConfig: {} as never,
      request: {
        message: "What does this wiki say about E2E probes?",
        sessionId: "e2e-session",
        stream: false,
        tools: { wiki: true, web: false, anytxt: false },
      } as never,
    })
    expect(typeof turn.content).toBe("string")
    expect((turn.content ?? "").length).toBeGreaterThan(0)
  })
})