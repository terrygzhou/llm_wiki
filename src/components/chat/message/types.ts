import type { MessageReference } from "@/stores/chat-store"

/**
 * A preview of a reference shown in the chat panel's side dialogs.
 * Produced by the panel when the user opens a cited/generated reference;
 * consumed by the reference-preview and generated-output dialogs.
 */
export interface ChatReferencePreview {
  title: string
  path: string
  content: string
  source?: string
  external?: boolean
  snippet?: string
}

export type CitedPage = MessageReference
