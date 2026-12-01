// Vector store (ADR-003 §2.4) — Type 2 backing decision.
//
// ADR-001 risk note: the Rust service uses embedded LanceDB; a Node binding of
// equivalent maturity does not exist. Per ADR-001 §1 this is a swappable Type 2
// decision — the vectorstore command surface (upsert/search/delete/revision)
// is fixed, the backing is not. P1 ships a pure-JS JSON-file backing behind
// that surface (brute-force cosine over per-page chunks). It is correct for
// wiki-scale corpora (hundreds–thousands of chunks) and is designed to be
// swapped for sqlite-vec / lancedb-node without touching callers.
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from "node:fs"
import { join, dirname } from "node:path"
import { createHash } from "node:crypto"

export interface ChunkUpsertInput {
  chunkIndex: number
  chunkText: string
  headingPath: string
  embedding: number[]
}

export interface ChunkSearchResult {
  chunkId: string
  pageId: string
  chunkIndex: number
  chunkText: string
  headingPath: string
  score: number
}

export interface VectorStore {
  upsert(projectPath: string, pageId: string, chunks: ChunkUpsertInput[], revision?: string): Promise<void>
  search(projectPath: string, queryEmbedding: number[], topK: number): Promise<ChunkSearchResult[]>
  deletePage(projectPath: string, pageId: string): Promise<void>
  revisionMatch(projectPath: string, pageId: string, fingerprint: string): Promise<number | null>
  saveRevision(projectPath: string, pageId: string, fingerprint: string): Promise<void>
  invalidateRevision(projectPath: string, pageId: string): Promise<void>
  loadRevision(projectPath: string, pageId: string): Promise<string | null>
}

const INDEX_FILE = "vector-index.json"
const REVISION_FILE = "vector-revisions.json"

function indexPath(projectPath: string): string {
  return join(projectPath, ".llm-wiki", INDEX_FILE)
}

function revisionsPath(projectPath: string): string {
  return join(projectPath, ".llm-wiki", REVISION_FILE)
}

function readIndex(projectPath: string): Record<string, Array<{ chunkIndex: number; chunkText: string; headingPath: string; embedding: number[] }>> {
  const path = indexPath(projectPath)
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return {}
  }
}

function writeIndex(projectPath: string, index: Record<string, Array<{ chunkIndex: number; chunkText: string; headingPath: string; embedding: number[] }>>): void {
  const path = indexPath(projectPath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(index))
}

function readRevisions(projectPath: string): Record<string, string> {
  const path = revisionsPath(projectPath)
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return {}
  }
}

function writeRevisions(projectPath: string, revisions: Record<string, string>): void {
  const path = revisionsPath(projectPath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(revisions))
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  if (normA === 0 || normB === 0) return 0
  return dot / (Math.sqrt(normA) * Math.sqrt(normB))
}

function validatePageId(pageId: string): void {
  if (!pageId || pageId.length > 256) throw { status: 400, message: "Invalid page_id: empty or too long" }
  for (const ch of pageId) {
    const code = ch.codePointAt(0) ?? 0
    if (code < 32 || code === 127) throw { status: 400, message: `Invalid page_id: contains disallowed character: ${ch}` }
    if (ch === "\\" || ch === "'" || ch === '"') throw { status: 400, message: `Invalid page_id: contains disallowed character: ${ch}` }
  }
}

export const jsonVectorStore: VectorStore = {
  async upsert(projectPath, pageId, chunks, revision) {
    validatePageId(pageId)
    if (chunks.length === 0) return
    const dim = chunks[0].embedding.length
    if (dim === 0) throw { status: 400, message: "Chunk #0 has empty embedding" }
    for (const chunk of chunks) {
      if (chunk.embedding.length !== dim) throw { status: 400, message: "Chunk embedding dimension mismatch" }
    }
    const index = readIndex(projectPath)
    index[pageId] = chunks.map((c) => ({ chunkIndex: c.chunkIndex, chunkText: c.chunkText, headingPath: c.headingPath, embedding: c.embedding }))
    writeIndex(projectPath, index)
    if (revision) {
      const revisions = readRevisions(projectPath)
      revisions[pageId] = revision
      writeRevisions(projectPath, revisions)
    } else {
      const revisions = readRevisions(projectPath)
      delete revisions[pageId]
      writeRevisions(projectPath, revisions)
    }
  },

  async search(projectPath, queryEmbedding, topK) {
    const index = readIndex(projectPath)
    const results: ChunkSearchResult[] = []
    for (const [pageId, chunks] of Object.entries(index)) {
      for (const chunk of chunks) {
        const score = cosineSimilarity(queryEmbedding, chunk.embedding)
        results.push({
          chunkId: `${pageId}#${chunk.chunkIndex}`,
          pageId,
          chunkIndex: chunk.chunkIndex,
          chunkText: chunk.chunkText,
          headingPath: chunk.headingPath,
          score,
        })
      }
    }
    results.sort((a, b) => b.score - a.score)
    return results.slice(0, Math.max(1, topK))
  },

  async deletePage(projectPath, pageId) {
    validatePageId(pageId)
    const index = readIndex(projectPath)
    delete index[pageId]
    writeIndex(projectPath, index)
    const revisions = readRevisions(projectPath)
    delete revisions[pageId]
    writeRevisions(projectPath, revisions)
  },

  async revisionMatch(projectPath, pageId, fingerprint) {
    validatePageId(pageId)
    const revisions = readRevisions(projectPath)
    if (revisions[pageId] !== fingerprint) return null
    const index = readIndex(projectPath)
    const chunks = index[pageId]
    if (!chunks || chunks.length === 0) return null
    return chunks.length
  },

  async saveRevision(projectPath, pageId, fingerprint) {
    validatePageId(pageId)
    const revisions = readRevisions(projectPath)
    revisions[pageId] = fingerprint
    writeRevisions(projectPath, revisions)
  },

  async invalidateRevision(projectPath, pageId) {
    const revisions = readRevisions(projectPath)
    delete revisions[pageId]
    writeRevisions(projectPath, revisions)
  },

  async loadRevision(projectPath, pageId) {
    const revisions = readRevisions(projectPath)
    return revisions[pageId] ?? null
  },
}

export function fingerprintForPage(content: string): string {
  return createHash("sha256").update(content).digest("hex")
}
