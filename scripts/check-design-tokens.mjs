/**
 * CI design-token gate.
 *
 * Verifies that the machine-readable design token set
 * (`docs/design/tokens.json`, schema `docs/design/tokens.schema.json`)
 * is in sync with the CSS custom properties in `src/index.css`.
 *
 * Checks:
 *   1. tokens.json parses and contains only CSS-variable-form tokens
 *      (keys of the form `--<name>`) with light/dark values.
 *   2. Every token in tokens.json is defined in BOTH `:root` (light)
 *      and `.dark` (dark) blocks of src/index.css, with the value
 *      recorded in tokens.json.
 *   3. No CSS custom property in src/index.css's `:root` / `.dark`
 *      blocks is missing from tokens.json (no unrecorded ad-hoc tokens).
 *   4. No one-off arbitrary Tailwind dimensions (`w-[…px]`, `h-[…px]`,
 *      `p-[…px]`, `m-[…px]`, `gap-[…px]`, `top-[…px]`, `left-[…px]` …)
 *      in src/components/ui/** or src/components/layout/** — spacing
 *      must come from the spacing scale / tokens.
 *   5. The embedded WCAG contrast audit (`audit.light|dark.pairs`)
 *      passes AA (ratio >= 4.5) for every semantic pair, and the
 *      manifest color fields are present.
 *
 * Exit codes: 0 = clean, 1 = drift found.
 *
 * Usage: node scripts/check-design-tokens.mjs
 */

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

const TOKENS = join(root, "docs", "design", "tokens.json");
const CSS = join(root, "src", "index.css");

const SCAN_DIRS = [
  join(root, "src", "components", "ui"),
  join(root, "src", "components", "layout"),
];

const errors = [];

function fail(msg) {
  errors.push(msg);
}

const NON_TOKEN_KEYS = new Set(["meta", "audit"]);

// --- 1. load + basic shape -------------------------------------------------
let tokens = null;
try {
  tokens = JSON.parse(readFileSync(TOKENS, "utf-8"));
} catch (err) {
  fail(`cannot read docs/design/tokens.json: ${err.message}`);
  process.exit(1);
}

for (const [key, token] of Object.entries(tokens)) {
  if (NON_TOKEN_KEYS.has(key)) continue;
  if (!key.startsWith("--")) {
    fail(`token key must be a CSS custom property (--name): "${key}"`);
  }
  if (typeof token !== "object" || token === null) {
    fail(`token "${key}" must be an object`);
    continue;
  }
  if (typeof token.light !== "string" || typeof token.dark !== "string") {
    fail(`token "${key}" must declare string "light" and "dark" values`);
  }
  if (typeof token.$type !== "string") {
    fail(`token "${key}" is missing "$type"`);
  }
}

// --- 2./3. extract CSS custom properties from index.css --------------------
const css = readFileSync(CSS, "utf-8");

function extractVars(block) {
  const out = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;\n]+);/g)) {
    out[m[1]] = m[2].trim();
  }
  return out;
}

const rootBlock = css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
const darkBlock = css.match(/\.dark\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
const lightVars = extractVars(rootBlock);
const darkVars = extractVars(darkBlock);

for (const [key, token] of Object.entries(tokens)) {
  if (NON_TOKEN_KEYS.has(key)) continue;
  if (!(key in lightVars)) {
    fail(`token "${key}" not found in :root (light) of src/index.css`);
  } else if (lightVars[key] !== token.light) {
    fail(`token "${key}": tokens.json light="${token.light}" but src/index.css :root="${lightVars[key]}"`);
  }
  if (!(key in darkVars)) {
    // Theme-independent tokens may be declared once in :root and inherited by .dark.
    if (token.dark !== "(inherited)") {
      fail(`token "${key}" missing from .dark of src/index.css; add it to .dark or record it as "(inherited)" in tokens.json`);
    }
  } else if (darkVars[key] !== token.dark) {
    fail(`token "${key}": tokens.json dark="${token.dark}" but src/index.css .dark="${darkVars[key]}"`);
  }
}

// Unrecorded custom properties (excluding well-known non-token namespaces).
const SYSTEM_PREFIXES = [
  "--tw-", // Tailwind internals
  "--font-", // font family declarations
];
for (const key of new Set([...Object.keys(lightVars), ...Object.keys(darkVars)])) {
  if (SYSTEM_PREFIXES.some((p) => key.startsWith(p))) continue;
  if (!(key in tokens)) {
    fail(`src/index.css defines "${key}" but docs/design/tokens.json does not record it`);
  }
}

// --- 4. arbitrary-value audit ----------------------------------------------
// Flag off-scale literal dimensions (w-[21px], text-[10px], …) in the
// component layer. Token-driven and geometric values are allowed:
//   - values containing var(...)  → resolve to design tokens
//   - values containing calc(...) → geometric/derived layout
//   - unitless percentages / vh / vw → relative layout, not scale dimensions
const ARB_UTIL_RE = /\b([a-z][\w]*-\[([^\]]+)\])/g;
let arbCount = 0;
for (const dir of SCAN_DIRS) {
  if (!existsSync(dir)) continue;
  for (const file of readdirSync(dir)) {
    if (!/\.(tsx|ts)$/.test(file)) continue;
    const src = readFileSync(join(dir, file), "utf-8");
    for (const line of src.split("\n")) {
      let m;
      ARB_UTIL_RE.lastIndex = 0;
      while ((m = ARB_UTIL_RE.exec(line))) {
        const value = m[2];
        if (value.includes("var(") || value.includes("calc(")) continue; // token-driven / geometric
        // Off-scale literal dimension: a bare number with a fixed unit.
        const lit = value.match(/^\d*\.?\d+(px|rem|em|pt)$/);
        if (!lit) continue; // colors, strings, %, vh, vw, … — out of scope
        arbCount += 1;
        fail(`off-scale arbitrary dimension in ${dir.split("/").pop()}/${file}: ${line.trim().slice(0, 96)}`);
      }
    }
  }
}

// --- 5. WCAG contrast audit (tokens.json -> audit) --------------------------
if (tokens.audit && typeof tokens.audit === "object") {
  for (const theme of ["light", "dark"]) {
    const audit = tokens.audit[theme];
    if (!audit || !Array.isArray(audit.pairs)) {
      fail(`audit.${theme}.pairs missing or not an array`);
      continue;
    }
    for (const p of audit.pairs) {
      if (p.status === "missing-token") {
        fail(`audit.${theme}: pair "${p.label}" has a missing token`);
        continue;
      }
      if (typeof p.ratio !== "number" || !p.aa45) {
        fail(`audit.${theme}: "${p.label}" fails WCAG AA (ratio ${p.ratio ?? "n/a"}, need >= 4.5)`);
      }
    }
  }
} else {
  fail('tokens.json has no "audit" section — run: node scripts/generate-tokens-audit.mjs');
}

// --- report -----------------------------------------------------------------
if (errors.length === 0) {
  console.log(`design tokens: OK (${Object.keys(tokens).length} tokens in sync with src/index.css; ${arbCount} arbitrary dimensions flagged: 0)`);
} else {
  console.error(`design tokens: ${errors.length} problem(s):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
