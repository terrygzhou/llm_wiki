/**
 * Shared mock-project fixture for store/component tests.
 *
 * A `WikiProject` with stable, non-fantastical values so tests that
 * assert on file paths or project identity stay readable. Override any
 * field with a shallow spread: `{ ...mockProject, name: "Alt" }`.
 */
import type { WikiProject } from "@/types/wiki"

export function mockProject(overrides: Partial<WikiProject> = {}): WikiProject {
  return {
    id: "project-1",
    name: "Project",
    path: "/Users/me/wiki-project",
    ...overrides,
  }
}

export const defaultMockProject: WikiProject = mockProject()
