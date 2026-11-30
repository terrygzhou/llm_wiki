import { useCallback, useEffect, useMemo, useState } from "react"
import { openUrl } from "@tauri-apps/plugin-opener"
import { useWikiFilesStore } from "@/stores/wiki-files-store"
import { readFile } from "@/commands/fs"
import { getFileName } from "@/lib/utils/path-utils"
import { normalizePath } from "@/lib/utils/path-utils"
import { findRawSourceForImage, imageUrlToAbsolute } from "@/lib/utils/raw-source-resolver"
import { isTextReadable, getFileCategory } from "@/lib/utils/file-types"
import type { MessageReference } from "@/stores/chat-store"
import type { ChatReferencePreview } from "./types"
import {
  CITED_IMAGE_RE,
  extractCitedPages,
  displayExternalPath,
  isAnyTxtReference,
  referenceSourceLabel,
  projectAbsolutePath,
  type CitedPage,
  type CitedImageInfo,
} from "./cited-reference-utils"
import { GeneratedOutputsSection, CitedPagesSection } from "./cited-references-list"
export function CitedReferencesPanel({
  content,
  savedReferences,
  onOpenReferencePreview,
  onOpenContextDetails,
}: {
  content: string
  savedReferences?: CitedPage[]
  onOpenReferencePreview?: (preview: ChatReferencePreview, relatedPreviews?: ChatReferencePreview[]) => void
  onOpenContextDetails?: (references: MessageReference[]) => void
}) {
  const project = useWikiFilesStore((s) => s.project)
  const openFileInPreview = useWikiFilesStore((s) => s.openFileInPreview)
  const setPendingScrollImageSrc = useWikiFilesStore((s) => s.setPendingScrollImageSrc)
  /**
   * Per-cited-page image info: count + first image URL. We can't
   * hang this off `CitedPage` directly because `extractCitedPages`
   * is sync and works on the AI's text response, never seeing the
   * underlying page. So we fetch the page contents lazily here.
   * Same path → same info, so a tiny in-component map keyed by
   * path is plenty.
   */
  const [imageInfos, setImageInfos] = useState<Record<string, CitedImageInfo>>({})

  // Use saved references first (persisted with message), fall back to dynamic extraction
  const generatedOutputs = useMemo(() => (
    (savedReferences ?? []).filter((page) => page.kind === "workspace")
  ), [savedReferences])
  const citedPages = useMemo(() => {
    if (savedReferences && savedReferences.length > 0) {
      return savedReferences.filter((page) => page.kind !== "workspace")
    }
    return extractCitedPages(content)
  }, [content, savedReferences])
  const contextReferences = savedReferences && savedReferences.length > 0
    ? savedReferences
    : citedPages

  // Async-fetch each cited page's content once and extract image
  // info: count + first URL. Done in parallel; failures are
  // silently treated as { count: 0, firstUrl: null } (page may
  // not exist on disk yet, e.g. a citation the LLM hallucinated).
  useEffect(() => {
    if (!project || citedPages.length === 0) return
    const pp = normalizePath(project.path)
    let cancelled = false
    Promise.all(
      citedPages.map(async (page) => {
        if (page.kind === "external" || page.kind === "workspace") {
          return [page.path, { count: 0, firstUrl: null }] as const
        }
        const id = getFileName(page.path.replace(/^wiki\//, "").replace(/\.md$/, ""))
        const candidates = [
          `${pp}/${page.path}`,
          `${pp}/wiki/entities/${id}.md`,
          `${pp}/wiki/concepts/${id}.md`,
          `${pp}/wiki/sources/${id}.md`,
          `${pp}/wiki/queries/${id}.md`,
          `${pp}/wiki/synthesis/${id}.md`,
          `${pp}/wiki/comparisons/${id}.md`,
          `${pp}/wiki/${id}.md`,
        ]
        for (const candidate of candidates) {
          try {
            const text = await readFile(candidate)
            const re = new RegExp(CITED_IMAGE_RE.source, CITED_IMAGE_RE.flags)
            const matches = [...text.matchAll(re)]
            const info: CitedImageInfo = {
              count: matches.length,
              firstUrl: matches.length > 0 ? matches[0][1] : null,
            }
            return [page.path, info] as const
          } catch {
            // try next candidate
          }
        }
        return [page.path, { count: 0, firstUrl: null }] as const
      }),
    ).then((entries) => {
      if (cancelled) return
      const next: Record<string, CitedImageInfo> = {}
      for (const [path, info] of entries) next[path] = info
      setImageInfos(next)
    })
    return () => {
      cancelled = true
    }
  }, [project, citedPages])

  /**
   * Open the raw source file for a page's first image and stage a
   * scroll target so the markdown preview lands on that image.
   */
  const handleJumpToImageSource = useCallback(
    async (firstUrl: string, fallbackPath: string) => {
      if (!project) return
      const pp = normalizePath(project.path)
      const rawPath = await findRawSourceForImage(firstUrl, pp)
      if (rawPath) {
        try {
          const content = await readFile(rawPath)
          setPendingScrollImageSrc(imageUrlToAbsolute(firstUrl, pp))
          if (onOpenReferencePreview) {
            onOpenReferencePreview({
              title: getFileName(rawPath),
              path: rawPath,
              content,
            })
          } else {
            openFileInPreview(rawPath, content)
          }
          console.log(`[refs:image-jump] ${firstUrl} → raw source ${rawPath}`)
          return
        } catch (err) {
          console.warn(`[refs:image-jump] failed to read ${rawPath}:`, err)
        }
      }
      // Fallback: open the wiki summary itself with same scroll
      // target — at least the safety-net section will scroll into
      // view there.
      try {
        const fallbackAbsPath = projectAbsolutePath(pp, fallbackPath)
        const content = await readFile(fallbackAbsPath)
        setPendingScrollImageSrc(firstUrl)
        if (onOpenReferencePreview) {
          onOpenReferencePreview({
            title: getFileName(fallbackAbsPath),
            path: fallbackAbsPath,
            content,
          })
        } else {
          openFileInPreview(fallbackAbsPath, content)
        }
      } catch (err) {
        console.warn(`[refs:image-jump] fallback also failed:`, err)
      }
    },
    [project, setPendingScrollImageSrc, openFileInPreview, onOpenReferencePreview],
  )

  const openCitedPage = useCallback(async (page: CitedPage) => {
    if (page.kind === "workspace") {
      if (!project) return
      const pp = normalizePath(project.path)
      const workspacePath = projectAbsolutePath(pp, page.path)
      const relatedOutputPreviews = generatedOutputs.map((output) => {
        const outputPath = projectAbsolutePath(pp, output.path)
        return {
          title: output.title,
          path: outputPath,
          source: output.source ?? "Workspace",
          content: output.path === page.path ? page.snippet ?? "" : "",
          snippet: output.snippet,
        }
      })
      try {
        const category = getFileCategory(workspacePath)
        const shouldReadContent = isTextReadable(category) || category === "pdf"
        const content = shouldReadContent ? await readFile(workspacePath) : ""
        if (onOpenReferencePreview) {
          onOpenReferencePreview({
            title: page.title,
            path: workspacePath,
            source: page.source ?? "Workspace",
            content,
            snippet: page.snippet,
          }, relatedOutputPreviews)
        } else {
          openFileInPreview(workspacePath, content)
        }
      } catch (err) {
        console.warn("[chat refs] failed to open workspace reference:", err)
        if (onOpenReferencePreview) {
          onOpenReferencePreview({
            title: page.title,
            path: workspacePath,
            source: page.source ?? "Workspace",
            content: `Unable to load generated file: ${page.path}`,
            snippet: page.snippet,
          }, relatedOutputPreviews)
        }
      }
      return
    }
    if (page.kind === "external") {
      const target = page.url || page.path
      const displayPath = displayExternalPath(page)
      const previewPath = `${isAnyTxtReference(page) ? "anytxt" : "external"}-preview://${encodeURIComponent(target || page.title)}`
      const previewContent = [
        `# ${page.title}`,
        "",
        `**Source:** ${referenceSourceLabel(page)}`,
        `**Path:** ${displayPath}`,
        "",
        "## Preview",
        "",
        page.snippet?.trim() || "(No preview fragment returned.)",
      ].join("\n")
      if (onOpenReferencePreview) {
        onOpenReferencePreview({
          title: page.title,
          path: displayPath,
          source: referenceSourceLabel(page),
          external: true,
          content: previewContent,
          snippet: page.snippet ?? "",
        })
        return
      }
      if (isAnyTxtReference(page)) {
        openFileInPreview(previewPath, previewContent)
        useWikiFilesStore.getState().setExternalPreview({
          title: page.title,
          path: previewPath,
          source: referenceSourceLabel(page),
          url: displayPath,
          snippet: page.snippet ?? "",
        })
        return
      }
      if (target) {
        await openUrl(target).catch((err) => {
          console.warn("[chat refs] failed to open external reference:", err)
        })
      }
      return
    }
    if (!project) return
    const pp = normalizePath(project.path)
    const id = getFileName(page.path.replace(/^wiki\//, "").replace(/\.md$/, ""))
    const candidates = [
      projectAbsolutePath(pp, page.path),
      `${pp}/wiki/entities/${id}.md`,
      `${pp}/wiki/concepts/${id}.md`,
      `${pp}/wiki/sources/${id}.md`,
      `${pp}/wiki/queries/${id}.md`,
      `${pp}/wiki/synthesis/${id}.md`,
      `${pp}/wiki/comparisons/${id}.md`,
      `${pp}/wiki/${id}.md`,
    ]
    for (const candidate of candidates) {
      try {
        const content = await readFile(candidate)
        if (onOpenReferencePreview) {
          onOpenReferencePreview({
            title: page.title,
            path: candidate,
            content,
          })
        } else {
          openFileInPreview(candidate, content)
        }
        return
      } catch {
        // try next
      }
    }
    const fallbackPath = projectAbsolutePath(pp, page.path)
    const fallbackContent = `Unable to load: ${page.path}`
    if (onOpenReferencePreview) {
      onOpenReferencePreview({
        title: page.title,
        path: fallbackPath,
        content: fallbackContent,
      })
    } else {
      openFileInPreview(fallbackPath, fallbackContent)
    }
  }, [project, generatedOutputs, onOpenReferencePreview, openFileInPreview])

  if (citedPages.length === 0 && generatedOutputs.length === 0) return null

  const projectPath = project ? normalizePath(project.path) : null

  return (
    <div className="space-y-1">
      {generatedOutputs.length > 0 && (
        <GeneratedOutputsSection
          outputs={generatedOutputs}
          projectPath={projectPath}
          onOpenPage={openCitedPage}
        />
      )}
      {citedPages.length > 0 && (
        <CitedPagesSection
          pages={citedPages}
          imageInfos={imageInfos}
          onOpenPage={openCitedPage}
          onJumpToImageSource={handleJumpToImageSource}
          onOpenContextDetails={onOpenContextDetails ? (refs) => onOpenContextDetails(refs as MessageReference[]) : undefined}
          contextReferences={contextReferences}
        />
      )}
    </div>
  )
}
