// Keyword search over the wiki tree (ADR-003 §2.4). Port of
// src-tauri/src/commands/search.rs score_file / tokenize_query / extract_title.
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative, basename, extname } from "node:path"

const MAX_RESULTS = 50
const MAX_SEARCH_FILES = 10000
const RRF_K = 60.0
const FILENAME_EXACT_BONUS = 200.0
const PHRASE_IN_TITLE_BONUS = 50.0
const PHRASE_IN_CONTENT_PER_OCC = 20.0
const MAX_PHRASE_OCC_COUNTED = 10
const TITLE_TOKEN_WEIGHT = 5.0
const CONTENT_TOKEN_WEIGHT = 1.0
const SNIPPET_CONTEXT = 80

export interface SearchImageRef {
  url: string
  alt: string
}

export interface ProjectSearchResult {
  path: string
  title: string
  snippet: string
  titleMatch: boolean
  score: number
  vectorScore?: number | null
  images: SearchImageRef[]
  content?: string
  graphRelatedTo?: string[]
}

export interface ProjectSearchResponse {
  mode: string
  results: ProjectSearchResult[]
  tokenHits: number
  vectorHits: number
  graphHits: number
}

function isQuerySeparator(c: string): boolean {
  if (/\s/.test(c)) return true
  if (/[!"#$%&'()*+,\-./:;<=>?@[\\]^_`{|}~]/.test(c)) return true
  return "，。！？、；：“”‘’（）·～…".includes(c)
}

const STOP_WORDS = new Set([
  "的", "是", "了", "什么", "在", "有", "和", "与", "对", "从",
  "the", "is", "a", "an", "what", "how", "are", "was", "were", "do", "does", "did",
  "be", "been", "being", "have", "has", "had", "it", "its", "in", "on", "at", "to",
  "for", "of", "with", "by", "this", "that", "these", "those",
])

export function tokenizeQuery(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/[\s\p{P}\p{S}，。！？、；：“”‘’（）·～…]+/u)
    .filter((token) => [...token].length > 1)
    .filter((token) => !STOP_WORDS.has(token))
  const out = new Set<string>()
  for (const token of raw) {
    const chars = [...token]
    const hasCjk = chars.some((c) => {
      const code = c.codePointAt(0) ?? 0
      return code >= 0x3400 && code <= 0x9fff
    })
    if (hasCjk && chars.length > 2) {
      for (let i = 0; i < chars.length - 1; i++) out.add(chars[i] + chars[i + 1])
      for (const ch of chars) {
        if (!STOP_WORDS.has(ch)) out.add(ch)
      }
      out.add(token)
    } else {
      out.add(token)
    }
  }
  return [...out].sort()
}

function trimQueryPunctuation(value: string): string {
  return value.trim().replace(/^[\s\p{P}\p{S}，。！？、；：“”‘’（）·～…]+|[\s\p{P}\p{S}，。！？、；：“”‘’（）·～…]+$/gu, "")
}

function tokenMatchScore(text: string, tokens: string[]): number {
  const lower = text.toLowerCase()
  return tokens.filter((token) => lower.includes(token)).length
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let idx = haystack.indexOf(needle)
  while (idx !== -1) {
    count++
    idx = haystack.indexOf(needle, idx + needle.length)
  }
  return count
}

export function extractTitle(content: string, fileName: string): string {
  const hasFrontmatter = content.startsWith("---")
  let inFrontmatter = hasFrontmatter
  let frontmatterClosed = false
  const lines = content.split(/\r?\n/)
  const start = hasFrontmatter ? 1 : 0
  for (let i = start; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (inFrontmatter && trimmed === "---") {
      inFrontmatter = false
      frontmatterClosed = true
      continue
    }
    if (inFrontmatter && trimmed.startsWith("title:")) {
      return trimmed.slice("title:".length).trim().replace(/^["']|["']$/g, "")
    }
    if (hasFrontmatter && !frontmatterClosed) continue
    if (trimmed.startsWith("# ")) return trimmed.slice(2).trim()
  }
  return fileName.replace(/\.md$/i, "").replace(/-/g, " ")
}

export function extractImageRefs(content: string): SearchImageRef[] {
  const out: SearchImageRef[] = []
  const seen = new Set<string>()
  let rest = content
  while (true) {
    const start = rest.indexOf("![")
    if (start === -1) break
    rest = rest.slice(start + 2)
    const altEnd = rest.indexOf("](")
    if (altEnd === -1) break
    const alt = rest.slice(0, altEnd)
    rest = rest.slice(altEnd + 2)
    const urlEnd = rest.indexOf(")")
    if (urlEnd === -1) break
    const url = rest.slice(0, urlEnd)
    if (url.trim() && !/\s/.test(url) && !seen.has(url)) {
      seen.add(url)
      out.push({ url, alt })
    }
    rest = rest.slice(urlEnd + 1)
  }
  return out
}

export function buildSnippet(content: string, query: string): string {
  const lower = content.toLowerCase()
  const q = query.toLowerCase()
  const idx = lower.indexOf(q)
  const matchIdx = idx === -1 ? 0 : idx
  const chars = [...content]
  // Convert byte index to char index.
  const matchChar = [...content.slice(0, matchIdx)].length
  const queryChars = [...query].length || 1
  const startChar = Math.max(0, matchChar - SNIPPET_CONTEXT)
  const endChar = Math.min(chars.length, matchChar + queryChars + SNIPPET_CONTEXT)
  let snippet = chars.slice(startChar, endChar).join("").replace(/\n/g, " ")
  if (startChar > 0) snippet = `...${snippet}`
  if (endChar < chars.length) snippet = `${snippet}...`
  return snippet
}

function extractGraphLinks(content: string): string[] {
  const links: string[] = []
  let rest = content
  while (true) {
    const start = rest.indexOf("[[")
    if (start === -1) break
    rest = rest.slice(start + 2)
    const end = rest.indexOf("]]")
    if (end === -1) break
    const target = rest.slice(0, end).split("|")[0].trim()
    if (target) links.push(target)
    rest = rest.slice(end + 2)
  }
  for (const related of extractRelatedFrontmatter(content)) {
    if (!links.includes(related)) links.push(related)
  }
  return links
}

function extractRelatedFrontmatter(content: string): string[] {
  const normalized = content.replace(/\r\n/g, "\n")
  if (!normalized.startsWith("---\n")) return []
  const rest = normalized.slice(4)
  const end = rest.indexOf("\n---")
  if (end === -1) return []
  const lines = rest.slice(0, end).split("\n")
  const out: string[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    const trimmed = line.trim()
    if (!trimmed.startsWith("related:")) {
      index++
      continue
    }
    const value = trimmed.slice("related:".length).trim()
    if (value.startsWith("[") && value.endsWith("]")) {
      for (const item of value.slice(1, -1).split(",")) {
        const normalized2 = normalizeRelatedValue(item)
        if (normalized2) out.push(normalized2)
      }
    } else if (value === "") {
      index++
      while (index < lines.length) {
        const item = lines[index].trim()
        if (!item.startsWith("-")) break
        const normalized2 = normalizeRelatedValue(item.slice(1))
        if (normalized2) out.push(normalized2)
        index++
      }
      continue
    }
    index++
  }
  return out
}

function normalizeRelatedValue(value: string): string | null {
  let v = value.trim().replace(/^["']|["']$/g, "").trim()
  if (v.startsWith("[[") && v.endsWith("]]")) v = v.slice(2, -2).trim()
  return v || null
}

function walkMarkdownFiles(dir: string, maxFiles: number): string[] {
  const out: string[] = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) continue
        stack.push(full)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        out.push(full)
        if (out.length >= maxFiles) return out
      }
    }
  }
  return out
}

export interface SearchOptions {
  topK?: number
  includeContent?: boolean
  queryEmbedding?: number[] | null
}

export function searchProject(projectPath: string, query: string, options: SearchOptions = {}): ProjectSearchResponse {
  const trimmed = query.trim()
  if (!trimmed) throw { status: 400, message: "query is required" }
  const limit = Math.min(Math.max(options.topK ?? 10, 1), MAX_RESULTS)
  const tokens = tokenizeQuery(trimmed)
  const effectiveTokens = tokens.length > 0 ? tokens : [trimmed.toLowerCase()]
  const queryPhrase = trimQueryPunctuation(trimmed.toLowerCase())
  const includeContent = options.includeContent === true

  const wikiRoot = join(projectPath, "wiki")
  const results: ProjectSearchResult[] = []
  let searched = 0
  if (statSync(wikiRoot, { throwIfNoEntry: false })?.isDirectory()) {
    for (const file of walkMarkdownFiles(wikiRoot, MAX_SEARCH_FILES)) {
      searched++
      if (searched > MAX_SEARCH_FILES) break
      let content: string
      try {
        content = readFileSync(file, "utf8")
      } catch {
        continue
      }
      const relativePath = relative(projectPath, file).replace(/\\/g, "/")
      const title = extractTitle(content, basename(file))
      const fileName = basename(file)
      const titleText = `${title} ${fileName}`
      const titleLower = titleText.toLowerCase()
      const contentLower = content.toLowerCase()
      const stem = fileName.replace(/\.md$/i, "").toLowerCase()

      const filenameExact = queryPhrase !== "" && stem === queryPhrase
      const titleHasPhrase = queryPhrase !== "" && titleLower.includes(queryPhrase)
      const contentPhraseOcc = Math.min(countOccurrences(contentLower, queryPhrase), MAX_PHRASE_OCC_COUNTED)
      const titleTokenScore = tokenMatchScore(titleText, effectiveTokens)
      const contentTokenScore = tokenMatchScore(content, effectiveTokens)

      if (!filenameExact && !titleHasPhrase && contentPhraseOcc === 0 && titleTokenScore === 0 && contentTokenScore === 0) continue

      const score =
        (filenameExact ? FILENAME_EXACT_BONUS : 0) +
        (titleHasPhrase ? PHRASE_IN_TITLE_BONUS : 0) +
        contentPhraseOcc * PHRASE_IN_CONTENT_PER_OCC +
        titleTokenScore * TITLE_TOKEN_WEIGHT +
        contentTokenScore * CONTENT_TOKEN_WEIGHT

      const snippetAnchor = contentPhraseOcc > 0
        ? queryPhrase
        : effectiveTokens.find((t) => contentLower.includes(t)) ?? trimmed

      results.push({
        path: relativePath,
        title,
        snippet: buildSnippet(content, snippetAnchor),
        titleMatch: titleTokenScore > 0 || titleHasPhrase,
        score,
        vectorScore: null,
        images: extractImageRefs(content),
        ...(includeContent ? { content } : {}),
        graphRelatedTo: extractGraphLinks(content),
      })
    }
  }

  results.sort((a, b) => b.score - a.score)
  const top = results.slice(0, limit)
  const tokenHits = top.filter((r) => r.score > 0).length
  return {
    mode: "keyword",
    results: top,
    tokenHits,
    vectorHits: 0,
    graphHits: 0,
  }
}

// Hybrid search: keyword + vector (when a query embedding is available) +
// one-hop graph expansion. Mirrors search_project_inner in search.rs.
import { jsonVectorStore } from "./vector.js"

function fileStem(path: string): string {
  return basename(path).replace(/\.md$/i, "")
}

function vectorPageId(path: string): string | null {
  const normalized = path.replace(/\\/g, "/")
  const wikiRelative = normalized.startsWith("wiki/") ? normalized.slice(5) : normalized
  const stem = wikiRelative.replace(/\.md$/i, "")
  return stem || null
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "")
}

function normalizeGraphAlias(alias: string): string {
  return alias.trim().toLowerCase().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\.md$/i, "").replace(/\s+/g, " ")
}

export async function searchProjectHybrid(projectPath: string, query: string, options: SearchOptions = {}): Promise<ProjectSearchResponse> {
  const trimmed = query.trim()
  if (!trimmed) throw { status: 400, message: "query is required" }
  const limit = Math.min(Math.max(options.topK ?? 10, 1), MAX_RESULTS)
  const includeContent = options.includeContent === true
  const queryEmbedding = options.queryEmbedding ?? null

  const keyword = searchProject(projectPath, query, { topK: limit, includeContent, queryEmbedding: null })
  const results = [...keyword.results]

  // Token rank map (1-based) for RRF.
  const tokenRank = new Map<string, number>()
  results.forEach((r, idx) => tokenRank.set(normalizePath(r.path), idx + 1))

  let vectorHits = 0
  let vectorRank = new Map<string, number>()
  let vectorScore = new Map<string, number>()
  const pagePathsByVectorId = new Map<string, string>()
  const legacyStemCandidates = new Map<string, string[]>()

  const wikiRoot = join(projectPath, "wiki")
  if (statSync(wikiRoot, { throwIfNoEntry: false })?.isDirectory()) {
    for (const file of walkMarkdownFiles(wikiRoot, MAX_SEARCH_FILES)) {
      const relativePath = relative(projectPath, file).replace(/\\/g, "/")
      const vid = vectorPageId(relativePath)
      if (vid) pagePathsByVectorId.set(vid, relativePath)
      const stem = fileStem(file)
      const list = legacyStemCandidates.get(stem) ?? []
      list.push(relativePath)
      legacyStemCandidates.set(stem, list)
    }
  }

  if (queryEmbedding && queryEmbedding.length > 0) {
    try {
      const raw = await jsonVectorStore.search(projectPath, queryEmbedding, limit * 3)
      if (raw.length > 0) {
        const byPage = new Map<string, typeof raw>()
        for (const chunk of raw) {
          const list = byPage.get(chunk.pageId) ?? []
          list.push(chunk)
          byPage.set(chunk.pageId, list)
        }
        const ranked: Array<{ id: string; score: number }> = []
        for (const [id, chunks] of byPage) {
          chunks.sort((a, b) => b.score - a.score)
          const top = chunks[0].score
          const tail = chunks.slice(1).reduce((sum, c) => sum + c.score, 0)
          const blended = top + Math.min(tail * 0.3, Math.max(1.0 - top, 0))
          ranked.push({ id, score: blended })
        }
        ranked.sort((a, b) => b.score - a.score)
        vectorHits = ranked.length
        ranked.forEach((r, idx) => {
          vectorRank.set(r.id, idx + 1)
          vectorScore.set(r.id, r.score)
        })
        // Materialize vector-only results (not already in keyword results).
        const knownPaths = new Set(results.map((r) => normalizePath(r.path)))
        for (const vr of ranked) {
          const rel = pagePathsByVectorId.get(vr.id) ?? (() => {
            const stems = legacyStemCandidates.get(vr.id)
            return stems && stems.length === 1 ? stems[0] : undefined
          })()
          if (!rel) continue
          const normalizedRel = normalizePath(rel)
          if (knownPaths.has(normalizedRel)) continue
          let content: string
          try {
            content = readFileSync(join(projectPath, rel), "utf8")
          } catch {
            continue
          }
          const fileName = basename(rel)
          const title = extractTitle(content, fileName)
          results.push({
            path: rel,
            title,
            snippet: buildSnippet(content, fileName),
            titleMatch: false,
            score: 0,
            vectorScore: vr.score,
            images: extractImageRefs(content),
            ...(includeContent ? { content } : {}),
            graphRelatedTo: extractGraphLinks(content),
          })
          knownPaths.add(normalizedRel)
        }
      }
    } catch {
      // Vector search failed; fall back to keyword results.
    }
  }

  // Apply RRF scores.
  if (vectorHits > 0) {
    for (const result of results) {
      const token = tokenRank.get(normalizePath(result.path))
      const vid = vectorPageId(result.path) ?? fileStem(result.path)
      const legacyStem = fileStem(result.path)
      const legacyMatch = legacyStemCandidates.get(legacyStem)?.length === 1 && normalizePath(legacyStemCandidates.get(legacyStem)![0]) === normalizePath(result.path)
      const vector = vectorRank.get(vid) ?? (legacyMatch ? vectorRank.get(legacyStem) : undefined)
      let rrf = 0
      if (token !== undefined) rrf += 1 / (RRF_K + token)
      if (vector !== undefined) rrf += 1 / (RRF_K + vector)
      const vScore = vectorScore.get(vid) ?? (legacyMatch ? vectorScore.get(legacyStem) : undefined)
      if (vScore !== undefined) result.vectorScore = vScore
      result.score = rrf
    }
  }

  results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  const top = results.slice(0, limit)

  // One-hop graph expansion (lightweight): for each seed, add neighbors not already present.
  const graphPages = new Map<string, { path: string; title: string; links: string[]; content: string }>()
  if (statSync(wikiRoot, { throwIfNoEntry: false })?.isDirectory()) {
    for (const file of walkMarkdownFiles(wikiRoot, MAX_SEARCH_FILES)) {
      let content: string
      try {
        content = readFileSync(file, "utf8")
      } catch {
        continue
      }
      const relativePath = relative(projectPath, file).replace(/\\/g, "/")
      const title = extractTitle(content, basename(file))
      graphPages.set(normalizePath(relativePath), { path: relativePath, title, links: extractGraphLinks(content), content })
    }
  }
  const aliases = new Map<string, string>()
  for (const [normalizedPath, page] of graphPages) {
    const wikiRelative = page.path.startsWith("wiki/") ? page.path.slice(5) : page.path
    const stem = fileStem(page.path)
    for (const alias of [page.path, wikiRelative, stem, page.title]) {
      aliases.set(normalizeGraphAlias(alias), normalizedPath)
    }
  }
  const adjacency = new Map<string, Set<string>>()
  for (const [source, page] of graphPages) {
    for (const link of page.links) {
      const target = aliases.get(normalizeGraphAlias(link))
      if (!target || source === target) continue
      if (!adjacency.has(source)) adjacency.set(source, new Set())
      adjacency.get(source)!.add(target)
      if (!adjacency.has(target)) adjacency.set(target, new Set())
      adjacency.get(target)!.add(source)
    }
  }
  const seedPaths = top.slice(0, Math.min(limit, 5)).map((r) => normalizePath(r.path))
  const seedSet = new Set(seedPaths)
  const candidateScores = new Map<string, number>()
  const candidateSeeds = new Map<string, Set<string>>()
  for (let rank = 0; rank < seedPaths.length; rank++) {
    const seed = seedPaths[rank]
    const neighbors = adjacency.get(seed)
    if (!neighbors) continue
    for (const neighbor of neighbors) {
      if (seedSet.has(neighbor)) continue
      candidateScores.set(neighbor, (candidateScores.get(neighbor) ?? 0) + 1 / (rank + 1))
      if (!candidateSeeds.has(neighbor)) candidateSeeds.set(neighbor, new Set())
      candidateSeeds.get(neighbor)!.add(seed)
    }
  }
  const graphQuota = limit >= 2 ? Math.max(1, Math.min(limit - 1, Math.ceil(limit * (0.15 + 0.15 * (1 - Math.min(vectorHits, limit) / limit))))) : 0
  const graphCandidates = [...candidateScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, graphQuota)
  const graphHits = graphCandidates.length
  const finalResults = [...top]
  for (const [neighbor, score] of graphCandidates) {
    const page = graphPages.get(neighbor)
    if (!page) continue
    finalResults.push({
      path: page.path,
      title: page.title,
      snippet: buildSnippet(page.content, page.title),
      titleMatch: false,
      score: 0,
      vectorScore: null,
      images: extractImageRefs(page.content),
      ...(includeContent ? { content: page.content } : {}),
      graphRelatedTo: extractGraphLinks(page.content),
    })
  }
  finalResults.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
  const mode = vectorHits > 0 ? "hybrid" : (graphHits > 0 ? "graph" : "keyword")
  return {
    mode,
    results: finalResults.slice(0, limit),
    tokenHits: tokenRank.size,
    vectorHits,
    graphHits,
  }
}
