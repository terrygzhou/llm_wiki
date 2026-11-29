// prompt.ts — prompt-building blocks + budget math + chunking.
// Split from src/lib/ingest/ingest.ts (M2 of refactor-web-app).

import type { LlmConfig } from "@/stores/wiki-config-store"
import type { MergeFn } from "@/lib/page-merge"
import { GENERATION_WIKI_TYPES } from "@/lib/wiki-page-types"
import { computeContextBudget } from "@/lib/context-budget"
import { buildLanguageDirective } from "@/lib/output-language"
import { PROJECT_LOCAL_TERM_QUERY_RULES } from "@/lib/research-query-grounding"
import { parseFrontmatter } from "@/lib/frontmatter"
import { streamChat } from "@/lib/llm-client"
import { currentWikiDate } from "./commit"


const LONG_SOURCE_MIN_BUDGET = 8_000

const LONG_SOURCE_MAX_SINGLE_PASS_BUDGET = 300_000

const INGEST_GENERATION_TOKENS_DEFAULT = 8_192

const INGEST_GENERATION_TOKENS_128K = 16_384

const INGEST_GENERATION_TOKENS_256K = 24_576

const INGEST_GENERATION_TOKENS_512K = 32_768

const INGEST_ANALYSIS_TOKENS_MIN = 4_096

export const INGEST_ANALYSIS_TOKENS_MAX = 8_192

const CONSERVATIVE_CHARS_PER_OUTPUT_TOKEN = 4

export const REVIEW_STAGE_MIN_SIGNAL_CHARS = 10_000

export const REVIEW_STAGE_MIN_FILE_BLOCKS = 4

interface SourceChunk {
  id: string
  index: number
  total: number
  headingPath: string
  overlapBefore: string
  main: string
}

export interface LongSourcePlan {
  chunked: boolean
  analysis: string
  sourceContext: string
  checkpointPath?: string
}

export interface LongSourceCheckpoint {
  version: 1
  sourceIdentity: string
  sourceHash: string
  sourceLength: number
  sourceBudget: number
  targetChars: number
  overlapChars: number
  chunkTotal: number
  completedThrough: number
  globalDigest: string
  analyses: string[]
  updatedAt: number
}

export function languageRule(sourceContent: string = ""): string {
  return buildLanguageDirective(sourceContent)
}

export function buildDeterministicIngestLog(
  existing: string,
  sourceIdentity: string,
  date = currentWikiDate(),
): string {
  const entry = `## [${date}] ingest | ${sourceIdentity}`
  return existing.trim()
    ? `${existing.trimEnd()}\n\n${entry}\n`
    : `# Wiki Log\n\n${entry}\n`
}

const ENTITY_ANALYSIS_RULES = [
  "Apply a standalone-page significance threshold: page-worthy subjects are central to the source, recur meaningfully, carry substantive claims, or are reusable across the wiki.",
  "Do not mark passing mentions, ordinary story props, unnamed or generic-role people, chapter/part labels, or internal workflow artifacts as page-worthy unless the source makes them independently important knowledge subjects.",
  "For every candidate, output `Page-worthy: yes` or `Page-worthy: no` plus one short justification. Keep non-page-worthy candidates only as context for the source summary.",
  "Canonical naming priority: reuse the exact title of an existing wiki page first; otherwise preserve the source spelling. Widely used localized names may be recorded as aliases, but never invent or phonetically guess a name.",
] as const

const ENTITY_PAGE_RULES = [
  "Create a standalone entity page only for a candidate explicitly marked `Page-worthy: yes`. Keep other mentions as plain prose in the source summary, or as wikilinks only when the target already exists in the current wiki index.",
  "Canonical naming priority: reuse the exact title of an existing wiki page first; otherwise preserve the source spelling. A widely used localized name may be an alias, but never invent or phonetically guess a name.",
  "The opening paragraph of every entity page must answer what the subject is, not merely describe its role in this source.",
  "Prefer an identity supported by the source or existing wiki. If one short identity sentence must use stable, high-confidence public knowledge to identify a well-known subject, clearly label it as independently verifiable background in the mandatory output language so it is not attributed to the imported source. Never add uncertain details; when neither the source nor existing wiki establishes an unambiguous identity, do not create the standalone page.",
] as const

const LONG_SOURCE_ENTITY_RULES = [
  "In each Chunk Analysis, record named-subject mentions and identity evidence without making a final standalone-page decision from one chunk alone.",
  "In Updated Global Digest > Entities, accumulate recurrence across chunks and output for each candidate: canonical name, identity, supporting chunks, significance evidence, and `Page-worthy: yes` or `Page-worthy: no`.",
  ...ENTITY_ANALYSIS_RULES,
] as const

/**
 * Step 1 prompt: AI reads the source and produces a structured analysis.
 * This is the "discussion" step — the AI reasons about the source before writing wiki pages.
 */

export function buildAnalysisPrompt(
  purpose: string,
  index: string,
  sourceContent: string = "",
  schema: string = "",
): string {
  return [
    "You are an expert research analyst. Read the source document and produce a structured analysis.",
    "Do not output chain-of-thought, hidden reasoning, or a thinking transcript. Reason internally and write only the concise final analysis.",
    "",
    languageRule(sourceContent),
    "",
    "Your analysis should cover:",
    "",
    "## Key Entities",
    "List candidate named people, organizations, products, datasets, and tools. For each:",
    "- Name and type",
    "- Role and significance in the source",
    "- Whether it likely already exists in the wiki (check the index)",
    ...ENTITY_ANALYSIS_RULES,
    "",
    "## Key Concepts",
    "List theories, methods, techniques, phenomena. For each:",
    "- Name and brief definition",
    "- Why it matters in this source",
    "- Whether it likely already exists in the wiki",
    "",
    "## Main Arguments & Findings",
    "- What are the core claims or results?",
    "- What evidence supports them?",
    "- How strong is the evidence?",
    "- Which named subject is each claim about? Do not transfer claims, limits, or evaluations from one entity/model/product/method to another just because they share keywords.",
    "- Preserve structured source data verbatim in the analysis when present: include SQL DDL / CREATE TABLE statements, schema definitions, API signatures, configuration, and tables in fenced code blocks or Markdown tables. Do not reduce exact field names, types, constraints, keys, or indexes to prose.",
    "",
    "## Connections to Existing Wiki",
    "- What existing pages does this source relate to?",
    "- Does it strengthen, challenge, or extend existing knowledge?",
    "",
    "## Contradictions & Tensions",
    "- Does anything in this source conflict with existing wiki content?",
    "- Are there internal tensions or caveats?",
    "",
    "## Recommendations",
    "- What wiki pages should be created or updated?",
    "- If the project schema (below) defines page types beyond entity/concept (e.g. goal, habit, reflection, finding, decision, meeting), and the source genuinely contains matching content, recommend pages of those types — name the type explicitly. Only when the source actually supports it; never invent goals/habits/journal entries that aren't in the source.",
    "- What should be emphasized vs. de-emphasized?",
    "- Any open questions worth flagging for the user?",
    "",
    "Be thorough but concise. Focus on what's genuinely important.",
    "",
    "If a folder context is provided, use it as a hint for categorization — the folder structure often reflects the user's organizational intent (e.g., 'papers/energy' suggests the file is an energy-related paper).",
    "",
    schema
      ? `## Project Schema (page types available — map source content to schema-defined types when it fits)\n${schema}`
      : "",
    purpose ? `## Wiki Purpose (for context)\n${purpose}` : "",
    index ? `## Current Wiki Index (for checking existing content)\n${index}` : "",
  ].filter(Boolean).join("\n")
}

export function buildGenerationPrompt(
  schema: string,
  purpose: string,
  index: string,
  sourceFileName: string,
  overview?: string,
  sourceContent: string = "",
  sourceSummaryPath?: string,
): string {
  // Use original filename (without extension) as the source summary page name
  const sourceBaseName = sourceFileName.replace(/\.[^.]+$/, "")
  const summaryPath = sourceSummaryPath ?? `wiki/sources/${sourceBaseName}.md`
  const today = currentWikiDate()

  return [
    "You are a wiki maintainer. Based on the analysis provided, generate wiki files.",
    "Do not output chain-of-thought, hidden reasoning, or explanatory preamble. Reason internally and output only the requested FILE/REVIEW blocks.",
    "",
    languageRule(sourceContent),
    "",
    `## IMPORTANT: Source File`,
    `The original source file is: **${sourceFileName}**`,
    `All wiki pages generated from this source MUST include this filename in their frontmatter \`sources\` field.`,
    `Today's date is **${today}**. Use this exact date for all new \`created\`, \`updated\`, and wiki/log.md ingest dates.`,
    "",
    schema
      ? [
          "## Project Schema and Routing (AUTHORITATIVE)",
          schema,
          "",
          "Use this schema as the primary routing rule for page types and directories.",
          "If it defines custom folders or distinctions (for example people, technologies, organizations, methods, or cases), write pages into those schema-defined folders instead of forcing them into wiki/entities/ or wiki/concepts/.",
          "Use wiki/entities/ and wiki/concepts/ only when the schema does not provide a more specific destination.",
          "Every generated page's frontmatter type must match the schema directory used in its FILE path.",
        ].join("\n")
      : "",
    "",
    "## What to generate",
    "",
    `1. A source summary page at **${summaryPath}** (MUST use this exact path)`,
    "2. Entity or schema-defined typed pages for key named things identified in the analysis. Prefer schema-defined directories when present; otherwise use wiki/entities/.",
    "3. Concept or schema-defined typed pages for key ideas, methods, techniques, and abstractions. Prefer schema-defined directories when present; otherwise use wiki/concepts/.",
    "4. A log entry for wiki/log.md (just the new entry to append, format: ## [YYYY-MM-DD] ingest | Title)",
    ...ENTITY_PAGE_RULES,
    "For consolidated long-document analyses, the Final Global Digest is authoritative for `Page-worthy` decisions; per-chunk mention notes are evidence, not page-creation instructions.",
    "Do not generate wiki/index.md or wiki/overview.md. The application maintains aggregate navigation separately so large wikis are never rewritten through model output.",
    "",
    "## Frontmatter Rules (CRITICAL — parser is strict)",
    "",
    "Every page begins with a YAML frontmatter block. Format rules, in order of importance:",
    "",
    "1. The VERY FIRST line of the file MUST be exactly `---` (three hyphens, nothing else).",
    "   Do NOT wrap the file in a ```yaml ... ``` code fence.",
    "   Do NOT prefix it with a `frontmatter:` key or any other line.",
    "2. Each frontmatter line is a `key: value` pair on its own line.",
    "3. The frontmatter ends with another `---` line on its own.",
    "4. The next line after the closing `---` is the start of the page body.",
    "5. Arrays use the standard YAML inline form `[a, b, c]` (no outer brackets around each item).",
    "   Wikilinks belong in the BODY only — never write `related: [[a]], [[b]]` (invalid YAML);",
    "   write `related: [a, b]` with bare slugs.",
    "",
    "Required fields and types:",
    `  • type     — one of the known types (${GENERATION_WIKI_TYPES.join(" | ")}), or a custom type explicitly defined by the project schema`,
    "  • title    — string (quote it if it contains a colon, e.g. `title: \"Foo: Bar\"`)",
    `  • created  — ${today} for new pages (YYYY-MM-DD, no quotes)`,
    `  • updated  — ${today} for new pages (same as created)`,
    "  • tags     — array of bare strings: `tags: [microbiology, ai]`",
    "  • related  — array of bare wiki page slugs: `related: [foo, bar-baz]`. Do NOT include",
    "               `wiki/`, `.md`, or `[[…]]` here — slugs only.",
    `  • sources  — array of source filenames; MUST include "${sourceFileName}".`,
    "",
    "Concrete example of a complete, parseable page (everything between the two `---` lines",
    "is the frontmatter; the heading and prose below are the body):",
    "",
    "    ---",
    "    type: entity",
    "    title: Example Entity",
    `    created: ${today}`,
    `    updated: ${today}`,
    "    tags: [example, demo]",
    "    related: [related-slug-1, related-slug-2]",
    `    sources: ["${sourceFileName}"]`,
    "    ---",
    "",
    "    # Example Entity",
    "",
    "    Body content goes here. Use [[wikilink]] syntax in the body for cross-references.",
    "",
    "Other rules:",
    "- Use [[wikilink]] syntax in the BODY for cross-references between pages",
    "- If you include images, use wiki-root-relative paths such as `media/source-slug/image.png`; never output absolute filesystem paths.",
    "- Preserve subject boundaries: when a source discusses multiple entities/models/products/methods, keep claims, evaluations, limitations, benchmark results, and recommendations attached to the exact subject they describe.",
    "- Do not merge or generalize a claim about one subject into another subject's page solely because they share terms (for example context window size, benchmark name, dataset, architecture, or feature name).",
    "- If a page needs to mention another subject for comparison, write it explicitly as a comparison and cite which source/frontmatter `sources` entry supports that statement.",
    "- Use kebab-case for Latin-script filenames; for Chinese/Japanese/Korean titles keep the CJK characters (do NOT romanize to pinyin/romaji or translate to English)",
    "- Derive filenames from the page title in the mandatory output language, but short proper nouns and technical identifiers take precedence: preserve names such as OpenAI, GPT-5, Transformer, CLIP, ImageNet, PyTorch, CUDA, GitHub, arXiv, React, LanceDB, AnyTXT, MinerU, model names, dataset names, tool names, and code identifiers in their standard original form. Do not put raw URLs, citation strings, or full paper titles directly into file paths; convert surrounding descriptive prose to a safe readable title. For Chinese/Japanese/Korean prose titles, keep readable CJK characters in the filename instead of translating the slug to English.",
    "- Preserve structured source data verbatim: copy SQL DDL / CREATE TABLE statements, schema definitions, API signatures, configuration, and tabular data into fenced code blocks (or Markdown tables) in the source summary page instead of paraphrasing them. Exact column names, types, constraints, primary/foreign keys, and indexes must survive ingest — a prose-only summary that drops them loses the structure the user imported the source to keep.",
    "- Follow the analysis recommendations on what to emphasize",
    "- If the analysis found connections to existing pages, add cross-references",
    "",
    "## Review block types",
    "",
    "After all FILE blocks, optionally emit REVIEW blocks for anything that needs human judgment:",
    "",
    "- contradiction: the analysis found conflicts with existing wiki content",
    "- duplicate: an entity/concept might already exist under a different name in the index",
    "- missing-page: an important concept is referenced but has no dedicated page",
    "- suggestion: ideas for further research, related sources to look for, or connections worth exploring",
    "",
    "Only create reviews for things that genuinely need human input. Don't create trivial reviews.",
    "",
    "## OPTIONS allowed values (only these predefined labels):",
    "",
    "- contradiction: OPTIONS: Create Page | Skip",
    "- duplicate: OPTIONS: Create Page | Skip",
    "- missing-page: OPTIONS: Create Page | Skip",
    "- suggestion: OPTIONS: Create Page | Skip",
    "",
    "The user also has a 'Deep Research' button (auto-added by the system) that triggers web search.",
    "Do NOT invent custom option labels. Only use 'Create Page' and 'Skip'.",
    "",
    "For suggestion and missing-page reviews, the SEARCH field must contain 2-3 web search queries",
    "(concise, context-grounded, suitable for a search engine — NOT titles or sentences).",
    ...PROJECT_LOCAL_TERM_QUERY_RULES,
    "Example:",
    "  SEARCH: automated technical debt detection AI generated code | software quality metrics LLM code generation | static analysis tools agentic software development",
    "",
    purpose ? `## Wiki Purpose\n${purpose}` : "",
    index ? `## Current Wiki Index (preserve all existing entries, add new ones)\n${index}` : "",
    overview ? `## Current Overview (update this to reflect the new source)\n${overview}` : "",
    "",
    // ── OUTPUT FORMAT MUST BE THE LAST SECTION — models weight recent instructions highest ──
    "## Output Format (MUST FOLLOW EXACTLY — this is how the parser reads your response)",
    "",
    "Your ENTIRE response consists of FILE blocks followed by optional REVIEW blocks. Nothing else.",
    "",
    "FILE block template:",
    "```",
    "---FILE: wiki/path/to/page.md---",
    "(complete file content with YAML frontmatter)",
    "---END FILE---",
    "```",
    "",
    "REVIEW block template (optional, after all FILE blocks):",
    "```",
    "---REVIEW: type | Title---",
    "Description of what needs the user's attention.",
    "OPTIONS: Create Page | Skip",
    "PAGES: wiki/page1.md, wiki/page2.md",
    "SEARCH: query 1 | query 2 | query 3",
    "---END REVIEW---",
    "```",
    "",
    "## Output Requirements (STRICT — deviations will cause parse failure)",
    "",
    "1. The FIRST character of your response MUST be `-` (the opening of `---FILE:`).",
    "2. DO NOT output any preamble such as \"Here are the files:\", \"Based on the analysis...\", or any introductory prose.",
    "3. DO NOT echo or restate the analysis — that was stage 1's job. Your job is to emit FILE blocks.",
    "4. DO NOT output markdown tables, bullet lists, or headings outside of FILE/REVIEW blocks.",
    "5. DO NOT output any trailing commentary after the last `---END FILE---` or `---END REVIEW---`.",
    "6. Between blocks, use only blank lines — no prose.",
    "7. FILE block prose (body, explanations, descriptions, section text) must use the mandatory output language specified below. Preserve proper nouns, acronyms, model names, dataset names, tool/library names, code identifiers, URLs, file names, citation strings, paper titles, and technical terms with no widely-used localized equivalent in their standard original form, including in page names and section headings.",
    "",
    "If you start with anything other than `---FILE:`, the entire response will be discarded.",
    "",
    // Repeat the language directive at the very end so it wins the "most
    // recent instruction" tie-breaker. Small-to-medium models otherwise
    // drift back to their training-data language for individual pages.
    "---",
    "",
    languageRule(sourceContent),
  ].filter(Boolean).join("\n")
}

export function buildReviewSuggestionPrompt(
  purpose: string,
  index: string,
  sourceIdentity: string,
  analysis: string,
  sourceContext: string,
  generation: string,
  maxContextSize: number | undefined,
): string {
  const { maxCtx } = computeContextBudget(maxContextSize)
  const sectionCap = Math.max(4_000, Math.floor(maxCtx * 0.15))
  const indexCap = Math.max(3_000, Math.floor(sectionCap * 0.8))
  return [
    "You are identifying high-value follow-up research items for a personal wiki.",
    "Do not output chain-of-thought, hidden reasoning, or explanatory preamble.",
    "",
    languageRule(sourceContext),
    "",
    "Your job is NOT to generate wiki pages. The wiki page generation already happened.",
    "Output only REVIEW blocks for unresolved knowledge gaps that deserve human attention or Deep Research.",
    "",
    "Create REVIEW blocks only for genuinely useful follow-up work:",
    "- missing-page: an important entity/concept is referenced but still lacks a dedicated page",
    "- suggestion: a research question, source type, or comparison that would materially improve the wiki",
    "- contradiction: a conflict or tension that requires user judgment",
    "- duplicate: likely duplicate pages/names that need user review",
    "",
    "Prefer 1-5 high-signal reviews. If there is nothing worth reviewing, output nothing.",
    "For suggestion and missing-page reviews, include a SEARCH line with 2-3 context-grounded web search queries separated by ` | `.",
    ...PROJECT_LOCAL_TERM_QUERY_RULES,
    "Use only these options: OPTIONS: Create Page | Skip",
    "",
    "REVIEW block template:",
    "```",
    "---REVIEW: suggestion | Precise title---",
    "Concise description of the gap and why it matters.",
    "OPTIONS: Create Page | Skip",
    "PAGES: wiki/page1.md, wiki/page2.md",
    "SEARCH: query 1 | query 2 | query 3",
    "---END REVIEW---",
    "```",
    "",
    "Return REVIEW blocks only. Do not output FILE blocks. Do not wrap the response in markdown fences.",
    "",
    purpose ? `## Wiki Purpose\n${purpose}` : "",
    index ? `## Current Wiki Index\n${trimLongText(index, indexCap)}` : "",
    "",
    `## Source\n${sourceIdentity}`,
    "",
    "## Stage 1 Analysis",
    trimLongText(analysis, sectionCap),
    "",
    "## Source Context",
    trimLongText(sourceContext, sectionCap),
    "",
    "## Generated Wiki Output",
    trimLongText(generation, sectionCap),
  ].filter(Boolean).join("\n")
}

type TruncatedFileRepairContext = {
  readonly schema: string
  readonly purpose: string
  readonly analysis: string
  readonly sourceContext: string
  readonly maxContextSize: number | undefined
}

export function buildTruncatedFileRepairPrompt(
  paths: readonly string[],
  sourceIdentity: string,
  context: TruncatedFileRepairContext,
): string {
  const { schema, purpose, analysis, sourceContext, maxContextSize } = context
  const { maxCtx } = computeContextBudget(maxContextSize)
  const sectionCap = Math.max(4_000, Math.floor(maxCtx * 0.12))
  return [
    "You are repairing truncated wiki FILE blocks from an earlier generation.",
    "Return exactly one complete FILE block for each requested path and no other files.",
    "Every block must end with `---END FILE---`. Do not output a preamble, REVIEW blocks, or trailing commentary.",
    "Preserve the requested paths exactly and include the source identity in each page's frontmatter `sources` field.",
    "",
    languageRule(sourceContext),
    "",
    "## Requested paths",
    ...paths.map((path) => `- ${path}`),
    "",
    `## Source identity\n${sourceIdentity}`,
    schema ? `## Project schema\n${trimLongText(schema, sectionCap)}` : "",
    purpose ? `## Wiki purpose\n${trimLongText(purpose, sectionCap)}` : "",
    `## Stage 1 analysis\n${trimLongText(analysis, sectionCap)}`,
    `## Source context\n${trimLongText(sourceContext, sectionCap)}`,
  ].filter(Boolean).join("\n")
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

export function computeIngestSourceBudget(
  maxContextSize: number | undefined,
  stableContextLength: number,
): number {
  const { maxCtx, responseReserve } = computeContextBudget(maxContextSize)
  const stableReserve = Math.min(Math.floor(maxCtx * 0.25), Math.max(12_000, stableContextLength))
  const instructionReserve = Math.max(12_000, Math.floor(maxCtx * 0.08))
  const available = maxCtx - responseReserve - stableReserve - instructionReserve
  const upper = Math.min(LONG_SOURCE_MAX_SINGLE_PASS_BUDGET, Math.max(LONG_SOURCE_MIN_BUDGET, Math.floor(maxCtx * 0.6)))
  return clampNumber(Math.floor(available), LONG_SOURCE_MIN_BUDGET, upper)
}

export function computeIngestGenerationMaxTokens(maxContextSize: number | undefined): number {
  const { maxCtx } = computeContextBudget(maxContextSize)
  if (maxCtx >= 512_000) return INGEST_GENERATION_TOKENS_512K
  if (maxCtx >= 256_000) return INGEST_GENERATION_TOKENS_256K
  if (maxCtx >= 128_000) return INGEST_GENERATION_TOKENS_128K
  return INGEST_GENERATION_TOKENS_DEFAULT
}

export function computeIngestAnalysisMaxTokens(maxContextSize: number | undefined): number {
  const { responseReserve } = computeContextBudget(maxContextSize)
  const reservedOutputTokens = Math.floor(
    responseReserve / CONSERVATIVE_CHARS_PER_OUTPUT_TOKEN,
  )
  return clampNumber(
    reservedOutputTokens,
    INGEST_ANALYSIS_TOKENS_MIN,
    INGEST_ANALYSIS_TOKENS_MAX,
  )
}

export function computeIngestReviewMaxTokens(maxContextSize: number | undefined): number {
  return Math.min(8_192, Math.max(4_096, Math.floor(computeIngestGenerationMaxTokens(maxContextSize) / 2)))
}

function splitOversizedBlock(block: string, targetChars: number): string[] {
  if (block.length <= targetChars * 1.25) return [block]

  const pieces = block.match(/[^.!?。！？\n]+[.!?。！？]?|\n+/g) ?? [block]
  const out: string[] = []
  let current = ""
  for (const piece of pieces) {
    if (current && current.length + piece.length > targetChars) {
      out.push(current.trim())
      current = ""
    }
    if (piece.length > targetChars) {
      for (let i = 0; i < piece.length; i += targetChars) {
        const slice = piece.slice(i, i + targetChars).trim()
        if (slice) out.push(slice)
      }
    } else {
      current += piece
    }
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function semanticBlocks(content: string, targetChars: number): Array<{ text: string; headingPath: string }> {
  const blocks: Array<{ text: string; headingPath: string }> = []
  const headingStack: string[] = []
  let paragraph: string[] = []
  let paragraphHeading = ""

  const currentHeadingPath = () => headingStack.filter(Boolean).join(" > ")
  const flushParagraph = () => {
    const text = paragraph.join("\n").trim()
    if (text) {
      for (const piece of splitOversizedBlock(text, targetChars)) {
        blocks.push({ text: piece, headingPath: paragraphHeading })
      }
    }
    paragraph = []
  }

  for (const line of content.replace(/\r\n/g, "\n").split("\n")) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line)
    if (heading) {
      flushParagraph()
      const depth = heading[1].length
      headingStack.length = depth - 1
      headingStack[depth - 1] = heading[2].trim()
      blocks.push({ text: line.trim(), headingPath: currentHeadingPath() })
      paragraphHeading = currentHeadingPath()
      continue
    }

    if (line.trim() === "") {
      flushParagraph()
      paragraphHeading = currentHeadingPath()
      continue
    }

    if (paragraph.length === 0) paragraphHeading = currentHeadingPath()
    paragraph.push(line)
  }
  flushParagraph()

  return blocks
}

function overlapSuffix(text: string, maxChars: number): string {
  if (!text || maxChars <= 0) return ""
  if (text.length <= maxChars) return text
  const raw = text.slice(-maxChars)
  const paragraphBreak = raw.search(/\n\s*\n/)
  if (paragraphBreak > 0 && raw.length - paragraphBreak > maxChars * 0.4) {
    return raw.slice(paragraphBreak).trim()
  }
  const sentenceBreak = raw.search(/[.!?。！？]\s+/)
  if (sentenceBreak > 0 && raw.length - sentenceBreak > maxChars * 0.4) {
    return raw.slice(sentenceBreak + 1).trim()
  }
  return raw.trim()
}

export function splitSourceIntoSemanticChunks(
  content: string,
  targetChars: number,
  overlapChars: number,
): SourceChunk[] {
  const target = Math.max(1_000, targetChars)
  const blocks = semanticBlocks(content, target)
  if (blocks.length === 0) return []

  const rawChunks: Array<{ main: string; headingPath: string }> = []
  let current: string[] = []
  let currentLength = 0
  let currentHeading = blocks[0]?.headingPath ?? ""

  const flush = () => {
    const main = current.join("\n\n").trim()
    if (main) rawChunks.push({ main, headingPath: currentHeading })
    current = []
    currentLength = 0
  }

  for (const block of blocks) {
    const nextLength = currentLength + block.text.length + (current.length > 0 ? 2 : 0)
    if (current.length > 0 && nextLength > target) {
      flush()
    }
    if (current.length === 0) currentHeading = block.headingPath
    current.push(block.text)
    currentLength += block.text.length + (current.length > 1 ? 2 : 0)
  }
  flush()

  return rawChunks.map((chunk, idx) => ({
    id: `chunk-${idx + 1}`,
    index: idx + 1,
    total: rawChunks.length,
    headingPath: chunk.headingPath,
    overlapBefore: idx > 0 ? overlapSuffix(rawChunks[idx - 1].main, overlapChars) : "",
    main: chunk.main,
  }))
}

export function trimLongText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars).trimEnd()}\n\n[...trimmed for prompt budget...]`
}

export function trimInlineStatus(text: string, maxChars = 240): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars).trimEnd()}...`
}

export function hashTextHex(text: string): string {
  // 64-bit FNV-1a over UTF-16 code units. This is a stability key, not
  // a security primitive; validation also checks source length/chunk
  // shape before resuming a checkpoint.
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  for (let i = 0; i < text.length; i++) {
    hash ^= BigInt(text.charCodeAt(i))
    hash = BigInt.asUintN(64, hash * prime)
  }
  return hash.toString(16).padStart(16, "0")
}

export function buildChunkAnalysisSystemPrompt(
  purpose: string,
  schema: string,
  index: string,
  sourceContent: string,
): string {
  return [
    "You are analyzing a long source document for a personal wiki.",
    "Do not output chain-of-thought, hidden reasoning, or a thinking transcript.",
    "Analyze only the current MAIN CHUNK. Use overlap and digest for context only.",
    "Keep stable names consistent with the existing wiki and prior digest.",
    "",
    languageRule(sourceContent),
    "",
    "Output exactly two markdown sections:",
    "",
    "## Chunk Analysis",
    "- Concise summary of the main chunk",
    "- New or updated entities",
    "- New or updated concepts",
    "- Any schema-defined page types beyond entity/concept that the main chunk genuinely supports",
    "- Claims, findings, evidence, contradictions",
    "- Exact structured data from this chunk, when present: preserve SQL DDL / CREATE TABLE statements, schema definitions, API signatures, configuration, and tables verbatim in fenced code blocks or Markdown tables; retain field names, types, constraints, keys, and indexes",
    "- Open questions or research gaps",
    "",
    "## Updated Global Digest",
    "A compact document-level digest that incorporates this chunk and preserves prior cross-chunk context.",
    "Keep this digest structured under: Summary, Entities, Concepts, Schema-Typed Candidates, Claims, Evidence, Contradictions, Open Questions, Cross-Chunk Relations.",
    "Entity handling rules:",
    ...LONG_SOURCE_ENTITY_RULES.map((rule) => `- ${rule}`),
    "Use schema-defined types only when the source actually supports them; never invent goals, habits, journal entries, decisions, or similar user-authored records that are not present in the source.",
    "",
    "Stable project context follows. It changes rarely and should be treated as background:",
    purpose ? `## Wiki Purpose\n${purpose}` : "",
    schema ? `## Wiki Schema\n${schema}` : "",
    index ? `## Current Wiki Index\n${trimLongText(index, 40_000)}` : "",
  ].filter(Boolean).join("\n")
}

export function buildChunkAnalysisUserPrompt(
  sourceIdentity: string,
  folderContext: string | undefined,
  chunk: SourceChunk,
  globalDigest: string,
): string {
  return [
    `Source file: ${sourceIdentity}`,
    folderContext ? `Folder context: ${folderContext}` : "",
    `Chunk: ${chunk.index}/${chunk.total}`,
    chunk.headingPath ? `Heading path: ${chunk.headingPath}` : "",
    "",
    "## Current Global Digest",
    globalDigest || "(No prior digest yet.)",
    "",
    chunk.overlapBefore ? "## Previous Overlap Context\n" + chunk.overlapBefore : "",
    "",
    "## MAIN CHUNK TO ANALYZE",
    chunk.main,
    "",
    "Return only the two requested sections. Do not repeat overlap-only facts unless the main chunk supports them.",
  ].filter(Boolean).join("\n")
}

export function buildPageMerger(llmConfig: LlmConfig): MergeFn {
  return async (existingContent, incomingContent, sourceFileName, signal) => {
    const systemPrompt = buildPageMergeSystemPrompt()
    const sanitizeProvenance = (value: string) => value
      .replace(/[\r\n#`]+/g, " ")
      .replace(/---+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240)
    const safeSourceFileName = sanitizeProvenance(sourceFileName)
    const existingSources = parseFrontmatter(existingContent).frontmatter?.sources
    const existingProvenance = Array.isArray(existingSources)
      ? existingSources
        .filter((source): source is string => typeof source === "string")
        .map(sanitizeProvenance)
        .filter(Boolean)
        .join(", ")
        .slice(0, 1_000)
      : "sources listed in the existing page frontmatter"

    const userMessage = [
      `## Previously collected material (provenance: ${existingProvenance || "existing page sources"})`,
      "",
      existingContent,
      "",
      "---",
      "",
      `## Additional material (provenance: ${safeSourceFileName || "additional source"})`,
      "",
      incomingContent,
      "",
      "---",
      "",
      "Now output the merged file. Start with `---` on the first line.",
    ].join("\n")

    let result = ""
    let streamError: Error | null = null
    await new Promise<void>((resolve) => {
      streamChat(
        llmConfig,
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userMessage },
        ],
        {
          onToken: (token: string) => {
            result += token
          },
          onDone: () => resolve(),
          onError: (err: Error) => {
            streamError = err
            resolve()
          },
        },
        signal,
        { temperature: 0.1 },
      ).catch((err: unknown) => {
        // Defensive: streamChat returns a Promise<void>; if it rejects
        // (instead of going through onError), surface that too.
        streamError = err instanceof Error ? err : new Error(String(err))
        resolve()
      })
    })
    if (streamError) throw streamError
    return result
  }
}

export function buildPageMergeSystemPrompt(): string {
  return [
    "You are merging source-backed material for the same wiki page into one coherent document.",
    "The inputs are internal containers, not revisions or competing versions.",
    "Either input may mention additional subjects for comparison or context.",
    "",
    "Output ONE merged version that:",
    "- Preserves every factual claim from both inputs (do not drop content)",
    "- Eliminates redundancy when both inputs state the same fact",
    "- Preserves subject/source boundaries: if either input mentions other entities/models/products/methods for comparison, keep those comparisons attribution-exact and do not fold them into claims about the main page subject",
    "- When claims conflict or apply to different subjects, keep them separated; attribute a claim to a real source filename only when the supporting file is unambiguous, otherwise do not guess",
    "- When in doubt whether two similar-looking claims describe the same fact, prefer keeping them separate",
    "- Reorganizes sections so the structure is logical for the merged topic,",
    "  not just a concatenation of the two inputs",
    "- Uses consistent markdown structure (headings, tables, lists, callouts)",
    "- Keeps `[[wikilink]]` references intact",
    "- Never describe the merge inputs as existing/new/original/old versions in headings, prose, notes, or table columns",
    "- Never create comparison sections/tables about the merge inputs themselves",
    "- Never invent URLs, citations, source names, or placeholder references",
    "",
    "Output requirements:",
    "- The FIRST character of your response MUST be `-` (the opening of `---`)",
    "- Output the COMPLETE file: YAML frontmatter + body",
    "- No preamble (no \"Here is the merged version:\"), no analysis prose",
    "- The caller will overwrite `sources`/`tags`/`related`/`updated` with",
    "  deterministic values — your job is the body and any other fields",
  ].join("\n")
}
