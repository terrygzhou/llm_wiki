import { afterEach, describe, expect, it, vi } from "vitest"
import { readPdfBytes } from "./file-preview"
import { setPlatform } from "@/lib/platform"
import type { Platform } from "@/lib/platform"

/** Minimal platform stub: only the fs channel the PDF path uses. */
function stubPlatform(overrides: { size?: number; base64?: string; mimeType?: string }): Platform {
  return {
    kind: "web",
    fs: {
      getFileSize: vi.fn(async () => overrides.size ?? 0),
      readFileAsBase64: vi.fn(async () => ({
        base64: overrides.base64 ?? "",
        mimeType: overrides.mimeType ?? "application/pdf",
      })),
    },
  } as unknown as Platform
}

afterEach(() => {
  setPlatform(null)
})

describe("readPdfBytes (web build PDF path)", () => {
  it("reads bytes through the platform fs channel and decodes them", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]) // %PDF
    const base64 = Buffer.from(bytes).toString("base64")
    setPlatform(stubPlatform({ size: bytes.length, base64 }))

    const result = await readPdfBytes("/project/raw/sources/doc.pdf", "too large")
    expect([...result]).toEqual([...bytes])
  })

  it("rejects files above the inline limit before reading", async () => {
    const platform = stubPlatform({ size: 128 * 1024 * 1024 + 1 })
    setPlatform(platform)

    await expect(readPdfBytes("/project/raw/sources/big.pdf", "too large")).rejects.toThrow("too large")
    expect(platform.fs.readFileAsBase64 as ReturnType<typeof vi.fn>).not.toHaveBeenCalled()
  })

  it("propagates platform read failures (e.g. service unreachable)", async () => {
    const platform = stubPlatform({ size: 10 })
    platform.fs.readFileAsBase64 = vi.fn(async () => { throw new Error("llm-wiki service rejected GET /files/metadata: HTTP 404") })
    setPlatform(platform)

    await expect(readPdfBytes("/project/raw/sources/missing.pdf", "too large")).rejects.toThrow(/HTTP 404/)
  })
})
