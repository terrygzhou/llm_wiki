/**
 * Shared LLM response fixtures.
 *
 * `mockLlmResponse` returns a realistic multi-block assistant response in
 * the `LlmConfig`/`ChatMessage`/`StreamCallbacks` shape used across the
 * chat/ingest code. Tests that need "a stream of three text chunks" or
 * "an error at the second message" can spread the exported constants.
 */
import { vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-config-store"
import type { ChatMessage } from "@/lib/chat/llm-providers"
import type { StreamCallbacks } from "@/lib/chat/llm-client"

/** Mock stream callbacks with `vi.fn()` spies so tests can assert call order. */
export interface MockStreamCallbacks extends Record<"onToken" | "onDone" | "onError", ReturnType<typeof vi.fn>> {
  /** Plain-function shape compatible with the real `StreamCallbacks` interface. */
  toPlain(): StreamCallbacks
}

export const mockLlmConfig = (overrides: Partial<LlmConfig> = {}): LlmConfig => ({
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-4o-mini",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128000,
  ...overrides,
})

export const mockChatMessages: ChatMessage[] = [
  { role: "user", content: "Explain the wiki architecture." },
]

export const mockAssistantText = "The wiki is a set of markdown files."

/**
 * Return an object with `vi.fn()` spies for each `StreamCallbacks` method.
 * Tests can assert on `cb.onToken.mock.calls` etc.
 */
export function mockStreamCallbacks() {
  const onToken = vi.fn()
  const onDone = vi.fn()
  const onError = vi.fn()
  const callbacks = {
    onToken,
    onDone,
    onError,
    /** Cast to the real `StreamCallbacks` interface for use with production code. */
    toStreamCallbacks: (): StreamCallbacks => ({ onToken, onDone, onError }),
  }
  return callbacks
}
