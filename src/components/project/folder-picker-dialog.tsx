// Server-side folder picker for the web build (EYWA-100).
//
// The web app cannot show a native OS dialog, so it browses the server's
// local filesystem through GET /api/v1/fs/browse (WebPlatform.browseDirectory)
// and lets the user navigate to a project folder on the machine running the
// server (e.g. Pop!_OS). Desktop builds keep using the native dialog via
// platform.ui.pickFolder and never mount this component.
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { ArrowUp, Folder, FolderOpen } from "lucide-react"
import { getPlatform } from "@/lib/platform"
import type { WebPlatform } from "@/lib/platform/web"

interface FolderPickerDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  onSelect: (path: string) => void
  /** Starting directory; defaults to the server's home directory (`~`). */
  initialPath?: string
  title?: string
}

interface BrowseEntry {
  name: string
  path: string
  isDir: boolean
}

export function FolderPickerDialog({
  open, onOpenChange, onSelect, initialPath, title,
}: FolderPickerDialogProps) {
  const { t } = useTranslation()
  const [currentPath, setCurrentPath] = useState(initialPath || "~")
  const [pathInput, setPathInput] = useState(initialPath || "")
  const [entries, setEntries] = useState<BrowseEntry[]>([])
  const [parent, setParent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")

  const load = useCallback(async (path: string) => {
    setLoading(true)
    setError("")
    try {
      const platform = getPlatform()
      if (platform.kind !== "web") {
        throw new Error(t("errors.generic"))
      }
      const result = await (platform as WebPlatform).browseDirectory(path)
      setCurrentPath(result.path)
      setPathInput(result.path)
      setParent(result.parent)
      setEntries(result.entries)
    } catch (e) {
      setError((e as Error).message)
      setEntries([])
      setParent(null)
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    if (open) void load(initialPath || "~")
  }, [open, initialPath, load])

  function handleGo() {
    const target = pathInput.trim()
    if (target) void load(target)
  }

  function handleUp() {
    if (parent) void load(parent)
  }

  function handleSelectCurrent() {
    onSelect(currentPath)
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{title ?? t("folderPicker.title")}</DialogTitle>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="icon"
            onClick={handleUp}
            disabled={!parent || loading}
            title={t("folderPicker.up")}
            aria-label={t("folderPicker.up")}
          >
            <ArrowUp className="h-4 w-4" />
          </Button>
          <Input
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                handleGo()
              }
            }}
            placeholder={t("folderPicker.pathPlaceholder")}
            aria-label={t("folderPicker.pathPlaceholder")}
          />
          <Button type="button" variant="outline" onClick={handleGo} disabled={loading}>
            {t("folderPicker.go")}
          </Button>
        </div>

        <ScrollArea className="h-64 rounded-md border">
          <div className="p-1">
            {loading && (
              <p className="px-3 py-2 text-sm text-muted-foreground">
                {t("folderPicker.loading")}
              </p>
            )}
            {!loading && error && (
              <p className="px-3 py-2 text-sm text-destructive" role="alert">
                {error}
              </p>
            )}
            {!loading && !error && entries.length === 0 && (
              <p className="px-3 py-2 text-sm text-muted-foreground">
                {t("folderPicker.empty")}
              </p>
            )}
            {!loading &&
              !error &&
              entries.map((entry) =>
                entry.isDir ? (
                  <button
                    key={entry.path}
                    type="button"
                    className="flex w-full items-center gap-2 rounded px-3 py-1.5 text-left text-sm hover:bg-accent"
                    onClick={() => void load(entry.path)}
                    title={entry.path}
                  >
                    <Folder className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="truncate">{entry.name}</span>
                  </button>
                ) : (
                  <div
                    key={entry.path}
                    className="flex items-center gap-2 px-3 py-1.5 text-sm text-muted-foreground"
                    title={entry.path}
                  >
                    <FolderOpen className="h-4 w-4 shrink-0 opacity-50" />
                    <span className="truncate">{entry.name}</span>
                  </div>
                ),
              )}
          </div>
        </ScrollArea>

        <DialogFooter className="sm:justify-between">
          <span className="truncate text-xs text-muted-foreground" title={currentPath}>
            {currentPath}
          </span>
          <Button type="button" onClick={handleSelectCurrent} disabled={loading || !!error}>
            {t("folderPicker.select")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}