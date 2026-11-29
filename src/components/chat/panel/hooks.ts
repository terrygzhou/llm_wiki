import { useCallback, useEffect, useState } from "react"
import { invoke } from "@tauri-apps/api/core"
import { getFileName, normalizePath, isAbsolutePath } from "@/lib/utils/path-utils"
import { useChatStore } from "@/stores/chat-store"
import type { MessageReference } from "@/stores/chat-store"
import { readFile } from "@/commands/fs"
import { getFileCategory, isTextReadable } from "@/lib/utils/file-types"
import { enabledSkillIds } from "./backend-agent"
import { lastQueryPages } from "./query-pages"
import type { ChatReferencePreview } from "@/components/chat/message/types"

export function projectAbsolutePath(projectPath: string, path: string): string {
  const pp = normalizePath(projectPath)
  const normalized = normalizePath(path)
  if (normalized.startsWith(`${pp}/`)) return normalized
  if (isAbsolutePath(normalized)) return normalized
  return `${pp}/${normalized.replace(/^\/+/, "")}`
}

export { isAbsolutePath } from "@/lib/utils/path-utils"

/**
 * Loads the available agent skill list for the current project and keeps
 * `selectedSkills` filtered to skills that still exist. Verbatim move of the
 * effect that used to live in `chat-panel.tsx`.
 */
export function useAvailableAgentSkills(project: { id?: string; path?: string } | null) {
  const disabledSkills = useChatStore((s) => s.disabledSkills)
  const setSelectedSkills = useChatStore((s) => s.setSelectedSkills)
  const [availableSkills, setAvailableSkills] = useState<
    { id: string; name: string; description?: string; source: string }[]
  >([])

  useEffect(() => {
    let cancelled = false
    if (!project?.path) {
      setAvailableSkills([])
      return
    }
    invoke<{ id: string; name: string; description?: string; source: string }[]>("agent_list_skills", { projectPath: project.path })
      .then((skills) => {
        if (cancelled) return
        const enabled = enabledSkillIds(skills, useChatStore.getState().disabledSkills)
        const enabledSkills = skills.filter((skill) => enabled.has(skill.id))
        setAvailableSkills(enabledSkills)
        const current = useChatStore.getState().selectedSkills
        const filtered = current.filter((name) => enabled.has(name))
        if (filtered.length !== current.length) {
          setSelectedSkills(filtered)
        }
      })
      .catch(() => {
        if (!cancelled) setAvailableSkills([])
      })
    return () => {
      cancelled = true
    }
  }, [project?.path, disabledSkills, setSelectedSkills])

  return availableSkills
}

/**
 * Generated-output preview bookkeeping: auto-open after a turn, open on
 * click, dismiss per-conversation, and load content lazily. Verbatim move
 * of the state + callbacks that used to live in `chat-panel.tsx`.
 */
export function useGeneratedOutputPreviews(project: { id?: string; path?: string } | null) {
  const [generatedOutputPreviews, setGeneratedOutputPreviews] = useState<ChatReferencePreview[]>([])
  const [generatedOutputPreview, setGeneratedOutputPreview] = useState<ChatReferencePreview | null>(null)
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)

  const buildGeneratedOutputPreview = useCallback(async (ref: MessageReference): Promise<ChatReferencePreview | null> => {
    if (!project) return null
    const outputPath = projectAbsolutePath(project.path!, ref.path)
    try {
      const category = getFileCategory(outputPath)
      const shouldReadContent = isTextReadable(category) || category === "pdf"
      const content = shouldReadContent ? await readFile(outputPath) : ""
      return {
        title: ref.title || getFileName(outputPath),
        path: outputPath,
        source: ref.source ?? "Workspace",
        content,
        snippet: ref.snippet,
      }
    } catch (err) {
      console.warn("[chat] failed to auto-open generated output:", err)
      return {
        title: ref.title || getFileName(outputPath),
        path: outputPath,
        source: ref.source ?? "Workspace",
        content: `Unable to load generated file: ${ref.path}`,
        snippet: ref.snippet,
      }
    }
  }, [project])

  const autoOpenSingleGeneratedOutput = useCallback((conversationId: string, references?: MessageReference[]) => {
    if (useChatStore.getState().activeConversationId !== conversationId) return
    const outputs = (references ?? []).filter((ref) => ref.kind === "workspace")
    if (outputs.length === 0 || !project) return
    const previews = outputs.map((ref) => {
      const outputPath = projectAbsolutePath(project.path!, ref.path)
      return {
        title: ref.title || getFileName(outputPath),
        path: outputPath,
        source: ref.source ?? "Workspace",
        content: "",
        snippet: ref.snippet,
      }
    })
    setDismissedKey(null)
    setGeneratedOutputPreviews(previews)
    if (outputs.length === 1) {
      void buildGeneratedOutputPreview(outputs[0]).then((preview) => {
        if (preview) {
          setGeneratedOutputPreviews([preview])
          setGeneratedOutputPreview(preview)
        }
      })
    }
  }, [buildGeneratedOutputPreview, project])

  const loadGeneratedOutputPreview = useCallback(async (preview: ChatReferencePreview): Promise<ChatReferencePreview> => {
    const category = getFileCategory(preview.path)
    const shouldReadContent = isTextReadable(category) || category === "pdf"
    if (!shouldReadContent || preview.content) return preview
    try {
      return {
        ...preview,
        content: await readFile(preview.path),
      }
    } catch {
      return preview
    }
  }, [])

  const openGeneratedOutputModal = useCallback((preview: ChatReferencePreview) => {
    void loadGeneratedOutputPreview(preview).then(setGeneratedOutputPreview)
  }, [loadGeneratedOutputPreview])

  /**
   * Marks the current generated outputs as dismissed for the given
   * conversation and clears the panel. `conversationId` is captured at call
   * time by the caller (mirrors the `dismissedGeneratedOutputsKeyRef` in
   * the original `chat-panel.tsx`).
   */
  const closeGeneratedOutputsPanel = useCallback((conversationId: string | null) => {
    const currentKey = generatedOutputPreviews.map((preview) => preview.path).join("\n")
    setDismissedKey(`${conversationId ?? ""}:${currentKey}`)
    setGeneratedOutputPreviews([])
    setGeneratedOutputPreview(null)
  }, [generatedOutputPreviews])

  return {
    generatedOutputPreviews,
    generatedOutputPreview,
    setGeneratedOutputPreviews,
    setGeneratedOutputPreview,
    dismissedKey,
    setDismissedKey,
    autoOpenSingleGeneratedOutput,
    openGeneratedOutputModal,
    closeGeneratedOutputsPanel,
  }
}

/**
 * Records the wiki references from the most recent turn in the module-level
 * `lastQueryPages` cache so the message dispatcher's `extractCitedPages`
 * can resolve `<!-- cited: n -->` markers back to the pages sent to the
 * LLM. Mirrors the reassignment that `chat-panel.tsx` performed after each
 * send.
 */
export function recordLastQueryPages(references: MessageReference[]) {
  const pages = references
    .filter((ref) => ref.kind === "wiki")
    .map((ref) => ({ title: ref.title, path: ref.path }))
  lastQueryPages.length = 0
  for (const page of pages) lastQueryPages.push(page)
}
