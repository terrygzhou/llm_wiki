export interface QueryPage {
  title: string
  path: string
}

/**
 * Page mapping from the last chat query, kept module-level so the
 * message dispatcher (`extractCitedPages`) can resolve `<!-- cited: n -->`
 * comment markers and `[n]` references back to the pages sent to the LLM.
 *
 * The chat panel resets this on conversation switch and updates it after
 * every send.
 */
export let lastQueryPages: QueryPage[] = []
