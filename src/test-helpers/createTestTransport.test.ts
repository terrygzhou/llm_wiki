/**
 * Verifies that `createTestTransport` emits the same multi-message event
 * sequence as the real `claude-cli-transport` and drives `StreamCallbacks`
 * correctly.
 */
import { describe, it, expect } from "vitest"
import { createTestTransport } from "./createTestTransport"
import { mockLlmConfig, mockChatMessages, mockStreamCallbacks } from "./fixtures/mock-llm-response"

describe("createTestTransport", () => {
  it("emits text from two consecutive stream_event deltas", async () => {
    const t = createTestTransport()
    const cb = mockStreamCallbacks()
    t.enqueueDelta("Hello ")
    t.enqueueDelta("world")
    t.finish({ code: 0, stderr: "" })
    await t.run(mockLlmConfig(), mockChatMessages, cb)
    expect(cb.onToken).toHaveBeenCalledTimes(2)
    expect(cb.onToken.mock.calls[0]?.[0]).toBe("Hello ")
    expect(cb.onToken.mock.calls[1]?.[0]).toBe("world")
    expect(cb.onDone).toHaveBeenCalledTimes(1)
    expect(cb.onError).not.toHaveBeenCalled()
  })

  it("skips the fat assistant event after deltas have already covered it", async () => {
    const t = createTestTransport()
    const cb = mockStreamCallbacks()
    t.enqueueDelta("Full text")
    t.enqueueAssistant("Full text") // duplicate after delta — should not re-emit
    t.finish({ code: 0, stderr: "" })
    await t.run(mockLlmConfig(), mockChatMessages, cb)
    // Only the delta token is emitted once; the duplicate assistant is skipped.
    expect(cb.onToken).toHaveBeenCalledTimes(1)
    expect(cb.onDone).toHaveBeenCalledTimes(1)
  })

  it("calls onError when the CLI exits with a non-zero code", async () => {
    const t = createTestTransport()
    const cb = mockStreamCallbacks()
    t.enqueueDelta("partial")
    t.finish({ code: 1, stderr: "some stderr" })
    await t.run(mockLlmConfig(), mockChatMessages, cb)
    expect(cb.onError).toHaveBeenCalledTimes(1)
    expect(cb.onDone).not.toHaveBeenCalled()
  })

  it("calls onError when the CLI exits 0 but emitted no content", async () => {
    const t = createTestTransport()
    const cb = mockStreamCallbacks()
    t.finish({ code: 0, stderr: "" })
    await t.run(mockLlmConfig(), mockChatMessages, cb)
    expect(cb.onError).toHaveBeenCalledTimes(1)
    expect(cb.onDone).not.toHaveBeenCalled()
  })
})
