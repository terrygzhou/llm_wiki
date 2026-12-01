import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export interface TestProject {
  root: string
  cleanup: () => void
}

export function makeProject(files: Record<string, string> = {}): TestProject {
  const root = mkdtempSync(join(tmpdir(), "llm-wiki-test-"))
  mkdirSync(join(root, ".llm-wiki"), { recursive: true })
  mkdirSync(join(root, "wiki"), { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel)
    mkdirSync(join(path, ".."), { recursive: true })
    writeFileSync(path, content)
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

export function makeAppState(dir: string, state: Record<string, unknown>): string {
  const path = join(dir, "app-state.json")
  writeFileSync(path, JSON.stringify(state))
  return path
}
