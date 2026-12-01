import { useRef } from "react"
import { X, ImagePlus } from "lucide-react"
import { useTranslation } from "react-i18next"
import type { MessageImage } from "@/stores/chat-store"
import { MAX_IMAGES_PER_MESSAGE, messageImageToDataUrl } from "@/lib/chat/chat-image-utils"

export interface ImageAttachmentsProps {
  images: MessageImage[]
  imageError: string | null
  imageInputAvailable: boolean
  isStreaming: boolean
  onFilesPicked: (files: File[]) => void
  onRemoveImage: (index: number) => void
  attachImageToggleClass: string
}

/**
 * The composer's image strip: the thumbnail row, validation error,
 * the hidden file picker, and the "attach image" toggle button.
 *
 * Lives in the input toolbar area of `chat-input.tsx` — one block for
 * everything that concerns an attached image.
 */
export function ImageAttachments({
  images,
  imageError,
  imageInputAvailable,
  isStreaming,
  onFilesPicked,
  onRemoveImage,
  attachImageToggleClass,
}: ImageAttachmentsProps) {
  const { t } = useTranslation()
  const fileInputRef = useRef<HTMLInputElement>(null)

  const handleFilePick = (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : []
    onFilesPicked(files)
    // Reset so picking the same file again still fires onChange.
    event.target.value = ""
  }

  return (
    <>
      {images.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2 px-1">
          {images.map((img, i) => (
            <div key={i} className="group relative h-16 w-16 overflow-hidden rounded-md border border-border/70">
              <img
                src={messageImageToDataUrl(img)}
                alt=""
                className="h-full w-full object-cover"
              />
              <button
                type="button"
                onClick={() => onRemoveImage(i)}
                className="absolute right-0.5 top-0.5 rounded-full bg-background/80 p-0.5 text-muted-foreground opacity-0 shadow-sm transition-opacity hover:text-destructive group-hover:opacity-100"
                title={t("chat.removeImage")}
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          ))}
        </div>
      )}
      {imageError && (
        <p className="mb-1 px-1 text-xs text-destructive">{imageError}</p>
      )}
      {images.length > 0 && !imageError && (
        <p className="mb-1 px-1 text-xs text-muted-foreground">
          {t("chat.imageVisionHint")}
        </p>
      )}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        multiple
        className="hidden"
        onChange={handleFilePick}
      />
      <span
        className="inline-flex"
        title={!imageInputAvailable ? t("chat.imageInputUnavailable") : t("chat.attachImage")}
      >
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={isStreaming || !imageInputAvailable || images.length >= MAX_IMAGES_PER_MESSAGE}
          className={attachImageToggleClass}
        >
          <ImagePlus className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{t("chat.attachImage")}</span>
        </button>
      </span>
    </>
  )
}
