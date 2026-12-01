import { useState } from "react"
import { useTranslation } from "react-i18next"
import { convertFileSrc } from "@tauri-apps/api/core"
import { ChevronDown, ChevronRight, FileText, Image as ImageIcon, ListTree, Sparkles } from "lucide-react"
import type { CitedPage, CitedImageInfo } from "./cited-reference-utils"
import {
  REF_TYPE_CONFIG,
  getRefType,
  isAnyTxtReference,
  isGeneratedOutputImage,
  referenceLocator,
  referenceSnippet,
  referenceSourceLabel,
  projectAbsolutePath,
} from "./cited-reference-utils"
import { ReferenceKnowledgeGraph } from "@/components/chat/reference-knowledge-graph"

export interface GeneratedOutputsSectionProps {
  outputs: CitedPage[]
  projectPath: string | null
  onOpenPage: (page: CitedPage) => void
}

export function GeneratedOutputsSection({ outputs, projectPath, onOpenPage }: GeneratedOutputsSectionProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const MAX_COLLAPSED = 3
  const visible = expanded ? outputs : outputs.slice(0, MAX_COLLAPSED)
  const hasMore = outputs.length > MAX_COLLAPSED

  return (
    <div className="rounded-md border border-primary/20 bg-primary/5 text-xs mb-1">
      <button
        type="button"
        onClick={() => hasMore && setExpanded(!expanded)}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-primary transition-colors hover:text-primary/80"
      >
        <Sparkles className="h-3 w-3 shrink-0" />
        <span className="font-medium">{t("chat.generatedOutputs")} ({outputs.length})</span>
        {hasMore && (
          expanded
            ? <ChevronDown className="h-3 w-3 ml-auto" />
            : <ChevronRight className="h-3 w-3 ml-auto" />
        )}
      </button>
      <div className="px-2 pb-1.5">
        {visible.map((page, i) => {
          const refType = getRefType(page.path, page)
          const config = REF_TYPE_CONFIG[refType] ?? REF_TYPE_CONFIG.source
          const Icon = config.icon
          const absoluteOutputPath = projectPath ? projectAbsolutePath(projectPath, page.path) : page.path
          const isImageOutput = isGeneratedOutputImage(absoluteOutputPath)
          const imageSrc = isImageOutput ? convertFileSrc(absoluteOutputPath) : null
          return (
            <div key={page.path} className="flex w-full items-start gap-1.5 rounded text-left" title={page.path}>
              <span className="mt-1 text-caption text-primary/60 w-4 shrink-0 text-right">[{i + 1}]</span>
              <button
                type="button"
                onClick={() => onOpenPage(page)}
                className="flex min-w-0 flex-1 items-start gap-2 rounded px-1 py-1 text-left hover:bg-primary/10 transition-colors"
              >
                {imageSrc ? (
                  <span className="h-14 w-20 shrink-0 overflow-hidden rounded border border-primary/20 bg-background/80">
                    <img
                      src={imageSrc}
                      alt={page.title}
                      loading="lazy"
                      className="h-full w-full object-cover"
                      onError={(event) => { event.currentTarget.style.opacity = "0" }}
                    />
                  </span>
                ) : (
                  <Icon className={`mt-0.5 h-3 w-3 shrink-0 ${config.color}`} />
                )}
                <span className="min-w-0 flex-1 text-foreground/90">
                  <span className="block truncate">{page.title}</span>
                  <span className="mt-0.5 block truncate text-caption text-muted-foreground/75">
                    {referenceLocator(page)}
                  </span>
                </span>
                <span className="shrink-0 rounded border border-primary/20 bg-background/80 px-1 py-0 text-caption text-primary">
                  {t("chat.generatedOutput")}
                </span>
              </button>
            </div>
          )
        })}
        {hasMore && !expanded && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="w-full text-center text-caption text-primary/70 hover:text-primary pt-0.5"
          >
            +{outputs.length - MAX_COLLAPSED} more...
          </button>
        )}
      </div>
    </div>
  )
}

export interface CitedPagesSectionProps {
  pages: CitedPage[]
  imageInfos: Record<string, CitedImageInfo>
  onOpenPage: (page: CitedPage) => void
  onJumpToImageSource: (firstUrl: string, fallbackPath: string) => void
  onOpenContextDetails?: (references: CitedPage[]) => void
  /**
   * The full reference set to hand the "Details" button — when the panel
   * has persisted `savedReferences`, that supersedes the dynamic
   * `pages` (cited pages) extraction. Defaults to `pages` when omitted.
   */
  contextReferences?: CitedPage[]
}

export function CitedPagesSection({
  pages,
  imageInfos,
  onOpenPage,
  onJumpToImageSource,
  onOpenContextDetails,
  contextReferences,
}: CitedPagesSectionProps) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const MAX_COLLAPSED = 3
  const visible = expanded ? pages : pages.slice(0, MAX_COLLAPSED)
  const hasMore = pages.length > MAX_COLLAPSED

  return (
    <div className="rounded-md border border-border/60 bg-muted/30 text-xs mb-1">
      <div className="flex items-center px-2 py-1 text-muted-foreground">
        <button
          type="button"
          onClick={() => hasMore && setExpanded(!expanded)}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left hover:text-foreground transition-colors"
        >
          <FileText className="h-3 w-3 shrink-0" />
          <span className="font-medium">{t("chat.references")} ({pages.length})</span>
          {hasMore && (
            expanded
              ? <ChevronDown className="h-3 w-3 ml-auto" />
              : <ChevronRight className="h-3 w-3 ml-auto" />
          )}
        </button>
        {onOpenContextDetails && (
          <button
            type="button"
            onClick={() => onOpenContextDetails(contextReferences ?? pages)}
            className="ml-2 inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-caption hover:bg-accent hover:text-foreground"
            title={t("chat.contextDetails")}
          >
            <ListTree className="h-3 w-3" />
            {t("chat.details")}
          </button>
        )}
      </div>
      <div className="px-2 pb-1.5">
        <ReferenceKnowledgeGraph references={pages} onOpenReference={onOpenPage} />
        {visible.map((page, i) => {
          const refType = getRefType(page.path, page)
          const config = REF_TYPE_CONFIG[refType] ?? REF_TYPE_CONFIG.source
          const Icon = config.icon
          const info = imageInfos[page.path]
          const hasImages = (info?.count ?? 0) > 0
          return (
            <div
              key={page.path}
              className="flex w-full items-center gap-1.5 rounded text-left"
              title={page.kind === "external" ? `${referenceSourceLabel(page)}: ${referenceLocator(page)}` : page.path}
            >
              <span className="text-caption text-muted-foreground/60 w-4 shrink-0 text-right">[{i + 1}]</span>
              {hasImages && info?.firstUrl && (
                <button
                  type="button"
                  onClick={() => onJumpToImageSource(info.firstUrl!, page.path)}
                  className="flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-caption text-blue-600 hover:bg-blue-100/40 dark:text-blue-400 dark:hover:bg-blue-900/30 transition-colors"
                  title={`Open original document at first image (${info.count} image${info.count === 1 ? "" : "s"} on this page)`}
                >
                  <ImageIcon className="h-3 w-3" />
                  {info.count}
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenPage(page)}
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left hover:bg-accent/50 transition-colors"
              >
                <Icon className={`h-3 w-3 shrink-0 ${config.color}`} />
                <span className="min-w-0 flex-1 text-foreground/80">
                  <span className="block truncate">{page.title}</span>
                  {page.kind === "external" && (
                    <span className="mt-0.5 block truncate text-caption text-muted-foreground/75">
                      {referenceLocator(page)}
                    </span>
                  )}
                  {isAnyTxtReference(page) && referenceSnippet(page) && (
                    <span className="mt-0.5 line-clamp-2 whitespace-normal text-caption leading-4 text-muted-foreground">
                      {referenceSnippet(page)}
                    </span>
                  )}
                </span>
                {page.kind === "external" && (
                  <span className="shrink-0 rounded border border-border/60 bg-background/80 px-1 py-0 text-caption text-muted-foreground">
                    {referenceSourceLabel(page)}
                  </span>
                )}
              </button>
            </div>
          )
        })}
        {hasMore && !expanded && (
          <button
            type="button"
            onClick={() => setExpanded(true)}
            className="w-full text-center text-caption text-muted-foreground hover:text-primary pt-0.5"
          >
            +{pages.length - MAX_COLLAPSED} more...
          </button>
        )}
      </div>
    </div>
  )
}
