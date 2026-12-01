import { useCallback } from "react"
import { useTranslation } from "react-i18next"
import type { MessageImage } from "@/stores/chat-store"
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGE_MB,
  MAX_IMAGES_PER_MESSAGE,
  fileToMessageImage,
  isAcceptedImageType,
} from "@/lib/chat/chat-image-utils"

/**
 * Validates + decodes a batch of image files for the chat composer.
 *
 * Files (from paste, drop, or the file picker) are filtered to image
 * types, size- and quota-checked, and returned ready to append to the
 * composer's image list. Rejections set a transient error message rather
 * than throwing — one bad file should never block the good ones in the
 * same batch.
 *
 * The caller owns the `images` state (and any quota bookkeeping) — this
 * hook only does the file → MessageImage conversion pipeline.
 */
export function useImageAttachmentFiles(
  imageInputAvailable: boolean,
  currentImageCount: number,
  onImagesValidated: (accepted: MessageImage[], error: string | null) => void,
) {
  const { t } = useTranslation()

  const addFiles = useCallback(
    async (files: File[]) => {
      const imageFiles = files.filter((f) => f.type.startsWith("image/"))
      if (imageFiles.length === 0) return
      if (!imageInputAvailable) {
        onImagesValidated([], t("chat.imageInputUnavailable"))
        return
      }
      let error: string | null = null
      const accepted: MessageImage[] = []
      // Read current count via the functional updater below; here we
      // pre-compute remaining slots from the latest render's state.
      let remaining = MAX_IMAGES_PER_MESSAGE - currentImageCount
      for (const file of imageFiles) {
        if (remaining <= 0) {
          error = t("chat.tooManyImages", { max: MAX_IMAGES_PER_MESSAGE })
          break
        }
        if (!isAcceptedImageType(file.type)) {
          error = t("chat.unsupportedImageType", { type: file.type || "?" })
          continue
        }
        if (file.size > MAX_IMAGE_BYTES) {
          error = t("chat.imageTooLarge", { max: MAX_IMAGE_MB, name: file.name || "image" })
          continue
        }
        try {
          accepted.push(await fileToMessageImage(file))
          remaining -= 1
        } catch {
          error = t("chat.unsupportedImageType", { type: file.type || "?" })
        }
      }
      onImagesValidated(accepted, error)
    },
    [currentImageCount, imageInputAvailable, onImagesValidated, t],
  )

  return { addFiles }
}
