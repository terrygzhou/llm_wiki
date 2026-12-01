// Knowledge graph (ADR-003 §2.10) — port of api_server.rs graph builder.
import { readFileSync, readdirSync, statSync } from "node:fs"
import { join, relative, basename, extname } from "node:path"
import { extractTitle, extractImageRefs } from "./search.js"

export interface ApiGraphNode {
  id: string
  label: string
  type: string
  path: string
  linkCount: number
}

export interface ApiGraphEdge {
  source: string
  target: string
  weight: number
}

function walkMarkdownFiles(dir: string): string[] {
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
      }
    }
  }
  out.sort()
  return out
}

function wikiPageId(wikiRoot: string, path: string): string {
  const rel = relative(wikiRoot, path).replace(/\\/g, "/")
  return rel.replace(/\.md$/i, "")
}

function extractType(content: string): string {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.startsWith("type:")) {
      return trimmed.slice("type:".length).trim().replace(/^["']|["']$/g, "").toLowerCase()
    }
  }
  return "other"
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
        const v = normalizeRelatedValue(item)
        if (v) out.push(v)
      }
    } else if (value === "") {
      index++
      while (index < lines.length) {
        const item = lines[index].trim()
        if (!item.startsWith("-")) break
        const v = normalizeRelatedValue(item.slice(1))
        if (v) out.push(v)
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

function nameAliasKeys(raw: string): string[] {
  let normalized = raw.trim().replace(/\\/g, "/").toLowerCase()
  normalized = normalized.replace(/^\/+|\/+$/g, "")
  if (normalized.startsWith("./")) normalized = normalized.slice(2)
  if (normalized.startsWith("wiki/")) normalized = normalized.slice(5)
  if (normalized.endsWith(".md")) normalized = normalized.slice(0, -3)
  if (!normalized) return []
  const slugged = normalized.replace(/ /g, "-")
  return slugged === normalized ? [normalized] : [normalized, slugged]
}

function linkAliasKeys(raw: string): string[] {
  const target = raw.split("|")[0].split("#")[0].trim()
  return nameAliasKeys(target)
}

interface GraphAliases {
  exactIds: Map<string, string>
  ids: Map<string, string | null>
  stems: Map<string, string | null>
  titles: Map<string, string | null>
}

function insertGraphAlias(aliases: Map<string, string | null>, keys: string[], id: string): void {
  for (const key of keys) {
    const existing = aliases.get(key)
    if (existing === undefined) aliases.set(key, id)
    else if (existing !== id) aliases.set(key, null)
  }
}

function graphAliases(raw: Map<string, { title: string; path: string }>): GraphAliases {
  const exactIds = new Map<string, string>()
  const ids = new Map<string, string | null>()
  const stems = new Map<string, string | null>()
  const titles = new Map<string, string | null>()
  for (const [id, { title, path }] of raw) {
    exactIds.set(id, id)
    insertGraphAlias(ids, nameAliasKeys(id), id)
    const canonicalPath = path.replace(/^wiki\//, "").replace(/\.md$/i, "")
    insertGraphAlias(ids, nameAliasKeys(canonicalPath), id)
    const stem = id.split("/").pop()
    if (stem) insertGraphAlias(stems, nameAliasKeys(stem), id)
    insertGraphAlias(titles, nameAliasKeys(title), id)
  }
  return { exactIds, ids, stems, titles }
}

function resolveLink(raw: string, aliases: GraphAliases): string | null {
  const exact = raw.split("|")[0].split("#")[0].trim()
  const exactHit = aliases.exactIds.get(exact)
  if (exactHit) return exactHit
  const keys = linkAliasKeys(raw)
  for (const tier of [aliases.ids, aliases.stems, aliases.titles]) {
    for (const key of keys) {
      const resolved = tier.get(key)
      if (resolved) return resolved
    }
  }
  return null
}

export function buildGraph(projectPath: string): { nodes: ApiGraphNode[]; edges: ApiGraphEdge[] } {
  const wikiRoot = join(projectPath, "wiki")
  const files = walkMarkdownFiles(wikiRoot)
  const stemCounts = new Map<string, number>()
  for (const path of files) {
    const stem = basename(path).replace(/\.md$/i, "")
    stemCounts.set(stem, (stemCounts.get(stem) ?? 0) + 1)
  }
  const raw = new Map<string, { title: string; nodeType: string; path: string; links: string[] }>()
  for (const path of files) {
    let content: string
    try {
      content = readFileSync(path, "utf8")
    } catch {
      continue
    }
    const relativeId = wikiPageId(wikiRoot, path)
    const stem = basename(path).replace(/\.md$/i, "")
    const id = stemCounts.get(stem) === 1 ? stem : relativeId
    if (!id) continue
    const title = extractTitle(content, basename(path))
    const nodeType = extractType(content)
    const relativePath = relative(projectPath, path).replace(/\\/g, "/")
    const links = extractGraphLinks(content)
    raw.set(id, { title, nodeType, path: relativePath, links })
  }
  for (const [id, value] of [...raw]) {
    if (value.nodeType === "query") raw.delete(id)
  }
  const aliases = graphAliases(raw)
  const linkCount = new Map<string, number>([...raw.keys()].map((id) => [id, 0]))
  const seen = new Set<string>()
  const edges: ApiGraphEdge[] = []
  for (const [source, { links }] of raw) {
    for (const link of links) {
      const target = resolveLink(link, aliases)
      if (!target || target === source) continue
      const key = source < target ? `${source}::${target}` : `${target}::${source}`
      if (seen.has(key)) continue
      seen.add(key)
      linkCount.set(source, (linkCount.get(source) ?? 0) + 1)
      linkCount.set(target, (linkCount.get(target) ?? 0) + 1)
      edges.push({ source, target, weight: 1.0 })
    }
  }
  const nodes = [...raw.entries()].map(([id, { title, nodeType, path }]) => ({
    id,
    label: title,
    type: nodeType,
    path,
    linkCount: linkCount.get(id) ?? 0,
  }))
  return { nodes, edges }
}

export interface GraphQuery {
  q?: string | null
  nodeType?: string | null
  edgeScope?: "page" | "filtered"
  offset: number
  limit: number
}

export function selectGraphPage(nodes: ApiGraphNode[], edges: ApiGraphEdge[], query: GraphQuery): { nodes: ApiGraphNode[]; edges: ApiGraphEdge[]; totalCount: number; hasMore: boolean } {
  const q = query.q?.toLowerCase() ?? null
  const nodeType = query.nodeType?.toLowerCase() ?? null
  const pagedEdges = query.edgeScope === "filtered"
  const matches = (node: ApiGraphNode) =>
    (q === null || node.id.toLowerCase().includes(q) || node.label.toLowerCase().includes(q)) &&
    (nodeType === null || node.type === nodeType)
  const totalCount = nodes.filter(matches).length
  const filteredIds = pagedEdges ? new Set(nodes.filter(matches).map((n) => n.id)) : null
  const pageNodes = nodes.filter(matches).slice(query.offset, query.offset + query.limit)
  const pageIds = new Set(pageNodes.map((n) => n.id))
  const pageEdges = edges.filter((edge) => {
    if (!pageIds.has(edge.source)) return false
    if (pagedEdges) return filteredIds!.has(edge.target)
    return pageIds.has(edge.target)
  })
  return {
    nodes: pageNodes,
    edges: pageEdges,
    totalCount,
    hasMore: query.offset + pageNodes.length < totalCount,
  }
}
