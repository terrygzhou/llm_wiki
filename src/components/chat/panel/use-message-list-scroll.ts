import { useEffect, useMemo, useRef } from "react"

/**
 * Keeps the chat message list scrolled to the bottom while a conversation
 * grows: on new messages, on streaming-token updates, and on conversation
 * switch.
 *
 * The scroll key joins the stable parts of the list (conversation id,
 * message count, last message id + content length, streaming content
 * length) so the effect fires exactly when the visible content changes —
 * not on unrelated re-renders.
 */
export function useMessageListScroll(
  scrollContainerRef: React.RefObject<HTMLDivElement | null>,
  bottomRef: React.RefObject<HTMLDivElement | null>,
  keyParts: Array<string | number | null | undefined>,
) {
  const scrollKey = useMemo(() => keyParts.join(":"), [keyParts])
  const lastKeyRef = useRef("")

  useEffect(() => {
    const container = scrollContainerRef.current
    if (container) {
      // Preserve position when switching conversations (new key): the
      // user expects the new conversation to start at the top; within a
      // conversation, always stick to the bottom.
      container.scrollTop = container.scrollHeight
    }
    lastKeyRef.current = scrollKey
  }, [scrollKey, scrollContainerRef, bottomRef])

  return { scrollKey, isPinned: () => lastKeyRef.current === scrollKey }
}
