import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react"
import type { ChatReferencePreview } from "@/components/chat/message/types"
import { openPathInProject, readFile } from "@/commands/fs"
import { getFileName, normalizePath } from "@/lib/utils/path-utils"
import { getFileCategory, isTextReadable } from "@/lib/utils/file-types"
import type { DisplayMessage, MessageReference } from "@/stores/chat-store"
import { useChatStore } from "@/stores/chat-store"
import { commonDirectory, projectAbsolutePath } from "./index"

export interface UsePanelOverlaysResult {
  referencePreview: ChatReferencePreview | null
  contextDetailReferences: MessageReference[] | null
  generatedOutputPreviews: ChatReferencePreview[]
  generatedOutputPreview: ChatReferencePreview | null
  referencePreviewWidth: number
  setReferencePreviewWidth: (w: number) => void
  handleOpenContextDetails: (references: MessageReference[]) => void
  autoOpenSingleGeneratedOutput: (conversationId: string, references?: MessageReference[]) => void
  openGeneratedOutputModal: (preview: ChatReferencePreview) => void
  closeGeneratedOutputsPanel: () => void
  openGeneratedOutputDirectory: () => void
  handleOpenReferencePreview: (preview: ChatReferencePreview, relatedPreviews?: ChatReferencePreview[]) => void
  resetForNewConversation: () => void
  setGeneratedOutputPreviews: Dispatch<SetStateAction<ChatReferencePreview[]>>
  setReferencePreview: Dispatch<SetStateAction<ChatReferencePreview | null>>
  setContextDetailReferences: Dispatch<SetStateAction<MessageReference[] | null>>
  setGeneratedOutputPreview: Dispatch<SetStateAction<ChatReferencePreview | null>>
}

function buildPreview(ref: MessageReference, projectPath: string, content = ""): ChatReferencePreview {
  const outputPath = projectAbsolutePath(projectPath, ref.path)
  return {
    title: ref.title || getFileName(outputPath),
    path: outputPath,
    source: ref.source ?? "Workspace",
    content,
    snippet: ref.snippet,
  }
}

export function usePanelOverlays(
  activeConversationId: string | null,
  activeStreaming: boolean,
  projectPath: string | null,
  latestGeneratedOutputMessage: DisplayMessage | undefined,
): UsePanelOverlaysResult {
  const dismissedGeneratedOutputsKeyRef = useRef<string | null>(null)
  const [referencePreview, setReferencePreview] = useState<ChatReferencePreview | null>(null)
  const [contextDetailReferences, setContextDetailReferences] = useState<MessageReference[] | null>(null)
  const [generatedOutputPreviews, setGeneratedOutputPreviews] = useState<ChatReferencePreview[]>([])
  const [generatedOutputPreview, setGeneratedOutputPreview] = useState<ChatReferencePreview | null>(null)
  const [referencePreviewWidth, setReferencePreviewWidth] = useState(420)

  const handleOpenContextDetails = useCallback((references: MessageReference[]) => {
    setReferencePreview(null)
    setGeneratedOutputPreviews([])
    setContextDetailReferences(references)
  }, [])

  const buildGeneratedOutputPreview = useCallback(async (ref: MessageReference): Promise<ChatReferencePreview | null> => {
    if (!projectPath) return null
    const outputPath = projectAbsolutePath(projectPath, ref.path)
    try {
      const category = getFileCategory(outputPath)
      const shouldReadContent = isTextReadable(category) || category === "pdf"
      const content = shouldReadContent ? await readFile(outputPath) : ""
      return buildPreview(ref, projectPath, content)
    } catch (err) {
      console.warn("[chat] failed to auto-open generated output:", err)
      return { ...buildPreview(ref, projectPath), content: `Unable to load generated file: ${ref.path}` }
    }
  }, [projectPath])

  const autoOpenSingleGeneratedOutput = useCallback((conversationId: string, references?: MessageReference[]) => {
    if (useChatStore.getState().activeConversationId !== conversationId) return
    const outputs = (references ?? []).filter((ref) => ref.kind === "workspace")
    if (outputs.length === 0 || !projectPath) return
    const previews = outputs.map((ref) => buildPreview(ref, projectPath))
    setReferencePreview(null)
    setGeneratedOutputPreviews(previews)
    if (outputs.length === 1) {
      void buildGeneratedOutputPreview(outputs[0]).then((preview) => {
        if (preview) {
          setGeneratedOutputPreviews([preview])
          setGeneratedOutputPreview(preview)
        }
      })
    }
  }, [buildGeneratedOutputPreview, projectPath])

  const loadGeneratedOutputPreview = useCallback(async (preview: ChatReferencePreview): Promise<ChatReferencePreview> => {
    const category = getFileCategory(preview.path)
    const shouldReadContent = isTextReadable(category) || category === "pdf"
    if (!shouldReadContent || preview.content) return preview
    try {
      return { ...preview, content: await readFile(preview.path) }
    } catch {
      return preview
    }
  }, [])

  const openGeneratedOutputModal = useCallback((preview: ChatReferencePreview) => {
    void loadGeneratedOutputPreview(preview).then(setGeneratedOutputPreview)
  }, [loadGeneratedOutputPreview])

  const closeGeneratedOutputsPanel = useCallback(() => {
    const currentKey = generatedOutputPreviews.map((preview) => preview.path).join("\n")
    dismissedGeneratedOutputsKeyRef.current = `${activeConversationId ?? ""}:${currentKey}`
    setGeneratedOutputPreviews([])
    setGeneratedOutputPreview(null)
  }, [activeConversationId, generatedOutputPreviews])

  const openGeneratedOutputDirectory = useCallback(() => {
    if (!projectPath) return
    const directory = commonDirectory(generatedOutputPreviews.map((preview) => preview.path))
    if (!directory) return
    void openPathInProject(projectPath, directory).catch((err) => {
      console.error("[chat] failed to open generated output directory:", err)
    })
  }, [generatedOutputPreviews, projectPath])

  const handleOpenReferencePreview = useCallback((preview: ChatReferencePreview, relatedPreviews?: ChatReferencePreview[]) => {
    setContextDetailReferences(null)
    const isGeneratedOutput = preview.source === "Workspace"
      || normalizePath(preview.path).split("/").includes("agent-workspace")
    if (!isGeneratedOutput) {
      setGeneratedOutputPreviews([])
      setGeneratedOutputPreview(null)
      setReferencePreview(preview)
      return
    }
    const previews = relatedPreviews && relatedPreviews.length > 0
      ? relatedPreviews.map((item) =>
          item.path === preview.path
            ? { ...item, content: preview.content }
            : item
        )
      : [preview]
    setReferencePreview(null)
    setGeneratedOutputPreviews(previews)
    openGeneratedOutputModal(preview)
  }, [openGeneratedOutputModal])

  const resetForNewConversation = useCallback(() => {
    setReferencePreview(null)
    setGeneratedOutputPreviews([])
    setGeneratedOutputPreview(null)
    dismissedGeneratedOutputsKeyRef.current = null
  }, [])

  useEffect(() => {
    resetForNewConversation()
  }, [activeConversationId, resetForNewConversation])

  useEffect(() => {
    if (activeStreaming || !latestGeneratedOutputMessage || !projectPath) return
    const outputs = (latestGeneratedOutputMessage.references ?? []).filter((ref) => ref.kind === "workspace")
    if (outputs.length === 0) return
    const previews = outputs.map((ref) => buildPreview(ref, projectPath))
    const currentKey = generatedOutputPreviews.map((preview) => preview.path).join("\n")
    const nextKey = previews.map((preview) => preview.path).join("\n")
    const scopedNextKey = `${activeConversationId ?? ""}:${nextKey}`
    if (dismissedGeneratedOutputsKeyRef.current === scopedNextKey) return
    if (currentKey === nextKey) return
    setReferencePreview(null)
    setGeneratedOutputPreviews(previews)
  }, [activeConversationId, activeStreaming, generatedOutputPreviews, latestGeneratedOutputMessage, projectPath])

  return {
    referencePreview,
    contextDetailReferences,
    generatedOutputPreviews,
    generatedOutputPreview,
    referencePreviewWidth,
    setReferencePreviewWidth,
    handleOpenContextDetails,
    autoOpenSingleGeneratedOutput,
    openGeneratedOutputModal,
    closeGeneratedOutputsPanel,
    openGeneratedOutputDirectory,
    handleOpenReferencePreview,
    resetForNewConversation,
    setGeneratedOutputPreviews,
    setReferencePreview,
    setContextDetailReferences,
    setGeneratedOutputPreview,
  }
}
