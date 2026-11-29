/**
 * createTestTransport — a deterministic stand-in for `streamClaudeCodeCli`.
 *
 * Emits the same Tauri event sequence the real CLI transport consumes
 * (`claude-cli:{streamId}` lines + a terminating `:done` event) and drives
 * a caller-supplied `StreamCallbacks` exactly the way the real transport
 * would — so chat/ingest tests can assert against a multi-message stream
 * without spawning the `claude` CLI.
 *
 * Usage:
 *   const transport = createTestTransport()
 *   transport.enqueueDelta("Hello ")
 *   transport.enqueueDelta("world")
 *   transport.enqueueAssistant("Hello world")   // fat assistant event
 *   transport.finish({ code: 0, stderr: "" })
 *   await transport.run({ config, messages, callbacks })
 */
import type { LlmConfig } from "@/stores/wiki-config-store"
import type { ChatMessage } from "@/lib/chat/llm-providers"
import type { StreamCallbacks } from "@/lib/chat/llm-client"

export interface DonePayload {
  code: number | null
  stderr: string
}

/** One line of the stream-json sequence the real transport emits. */
export type TestTransportEvent =
  | { kind: "line"; payload: string }   // a `claude-cli:{streamId}` data line
  | { kind: "done"; payload: DonePayload } // the `:done` event

/**
 * Build a controllable transport. The returned object is pre-armed with a
 * `run()` that resolves a fake `streamId`; the test then pushes events via
 * `feed()` to observe callback invocations in the exact order they would
 * arrive from the real CLI.
 */
export function createTestTransport() {
  const events: TestTransportEvent[] = []

  /** Enqueue a `claude-cli:{streamId}` data line (one stream-json event). */
  function enqueueLine(line: string) {
    events.push({ kind: "line", payload: line })
  }
  /** Enqueue an assistant-text delta via `stream_event` (token-level). */
  function enqueueDelta(text: string) {
    events.push({
      kind: "line",
      payload: JSON.stringify({
        type: "stream_event",
        event: { type: "content_block_delta", delta: { type: "text_delta", text } },
      }),
    })
  }
  /** Enqueue a fat `assistant` event carrying full in-progress text. */
  function enqueueAssistant(text: string) {
    events.push({
      kind: "line",
      payload: JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text }] },
      }),
    })
  }
  /** Enqueue the terminating `:done` event. */
  function finish(done: DonePayload) {
    events.push({ kind: "done", payload: done })
  }

  /**
   * Consume the queued events through a real `createClaudeCodeStreamParser`
   * instance so the callback contract matches the production transport.
   * Resolves once the `:done` event is processed.
   */
  async function run(
    _config: LlmConfig,
    _messages: ChatMessage[],
    callbacks: StreamCallbacks,
  ): Promise<void> {
    const { createClaudeCodeStreamParser, extractClaudeCodeStructuredError } =
      await import("@/lib/chat/claude-cli-transport")
    const parse = createClaudeCodeStreamParser()
    let emittedToken = false

    for (const event of events) {
      if (event.kind === "line") {
        const eventError = extractClaudeCodeStructuredError(event.payload)
        const token = parse(event.payload)
        if (token !== null) {
          emittedToken = true
          callbacks.onToken(token)
        }
        void eventError
      } else {
        // done
        if (event.payload.code !== null && event.payload.code !== 0) {
          callbacks.onError(new Error(`CLI exited ${event.payload.code}`))
        } else if (!emittedToken) {
          callbacks.onError(new Error("CLI completed but returned no content"))
        } else {
          callbacks.onDone()
        }
      }
    }
  }

  return {
    enqueueLine,
    enqueueDelta,
    enqueueAssistant,
    finish,
    run,
    get events(): readonly TestTransportEvent[] {
      return events
    },
  }
}

export type TestTransport = ReturnType<typeof createTestTransport>
