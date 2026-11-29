// One-off: (a) generate docs/design/tokens.json from src/index.css,
// (b) emit a WCAG contrast audit of key token pairs for both themes,
// (c) derive PWA manifest hex colors. Run: node scripts/generate-tokens-audit.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { oklchToRgbParsed, rgbHex, contrastRatio, relLuminance } from "./oklch-utils.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const css = readFileSync(join(root, "src", "index.css"), "utf-8");

function extractVars(block) {
  const out = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;\n]+);/g)) out[m[1]] = m[2].trim();
  return out;
}
const lightVars = extractVars(css.match(/:root\s*\{([\s\S]*?)\n\}/)[1]);
const darkVars = extractVars(css.match(/\.dark\s*\{([\s\S]*?)\n\}/)[1]);

const TYPE = {
  "--background": "color", "--foreground": "color", "--card": "color", "--card-foreground": "color",
  "--popover": "color", "--popover-foreground": "color", "--primary": "color", "--primary-foreground": "color",
  "--secondary": "color", "--secondary-foreground": "color", "--muted": "color", "--muted-foreground": "color",
  "--accent": "color", "--accent-foreground": "color", "--destructive": "color", "--border": "color",
  "--input": "color", "--ring": "color",
  "--chart-1": "color", "--chart-2": "color", "--chart-3": "color", "--chart-4": "color", "--chart-5": "color",
  "--radius": "dimension",
  "--text-caption": "type",
  "--sidebar": "color", "--sidebar-foreground": "color", "--sidebar-primary": "color",
  "--sidebar-primary-foreground": "color", "--sidebar-accent": "color", "--sidebar-accent-foreground": "color",
  "--sidebar-border": "color", "--sidebar-ring": "color",
  "--window-titlebar-height": "dimension",
};

const DESC = {
  "--window-titlebar-height": "Desktop (Tauri) native titlebar offset. 0px in the web build — kept only so the desktop CSS keeps rendering; the web shell must not read it.",
  "--radius": "Base corner radius; all radii derive from it via calc (sm=0.6×, md=0.8×, lg=1×, xl=1.4× …).",
  "--text-caption": "Micro-copy type step (10px/16px) below the base 14px scale: panel labels, badges, kbd hints. Theme-independent (declared in :root, inherited by .dark). Feeds the `text-caption` utility via the @theme mapping.",
};

const names = [...new Set([...Object.keys(lightVars), ...Object.keys(darkVars)])]
  .filter((k) => !k.startsWith("--tw-") && !k.startsWith("--font-"))
  .sort();

const tokens = {
  meta: { name: "llm-wiki web design tokens", source: "src/index.css (:root / .dark)", notes: "Single source of truth is src/index.css. This file is the machine-readable extract that CI verifies (node scripts/check-design-tokens.mjs). Change CSS + this file together." },
};

for (const name of names) {
  tokens[name] = {
    $type: TYPE[name] ?? "color",
    light: lightVars[name] ?? "(undefined in :root)",
    dark: name in darkVars ? darkVars[name] : "(inherited)",
    description: DESC[name] ?? null,
  };
}

// --- contrast audit ----------------------------------------------------------
const pairs = [
  ["--foreground", "--background", "Body text on background"],
  ["--muted-foreground", "--background", "Muted text on background"],
  ["--primary-foreground", "--primary", "Button label on primary"],
  ["--secondary-foreground", "--secondary", "Secondary label on secondary"],
  ["--card-foreground", "--card", "Card text on card"],
  ["--popover-foreground", "--popover", "Tooltip/popover text"],
  ["--destructive", "--background", "Destructive accent vs background"],
  ["--foreground", "--card", "Text on card surface"],
  ["--sidebar-foreground", "--sidebar", "Sidebar text on sidebar"],
  ["--sidebar-primary-foreground", "--sidebar-primary", "Active sidebar item text"],
];

function auditTheme(theme, vars) {
  const rgb = {};
  for (const k of Object.keys(vars)) {
    if (TYPE[k] === "color") {
      try { rgb[k] = oklchToRgbParsed(vars[k]); } catch { /* non-oklch */ }
    }
  }
  const out = {
    pairs: [],
    manifest: {
      "display-name-background": rgbHex(rgb["--background"]),
      "theme-color": rgbHex(rgb["--background"]),
    },
  };
  for (const [fg, bg, label] of pairs) {
    if (!rgb[fg] || !rgb[bg]) { out.pairs.push({ label, status: "missing-token" }); continue; }
    const ratio = contrastRatio(rgb[fg], rgb[bg]);
    out.pairs.push({
      label,
      fg: { token: fg, srgb: rgbHex(rgb[fg]) },
      bg: { token: bg, srgb: rgbHex(rgb[bg]) },
      ratio: Math.round(ratio * 100) / 100,
      aa45: ratio >= 4.5,
      aaLarge3: ratio >= 3,
    });
  }
  return out;
}

tokens.audit = { note: "WCAG 2.1 contrast checks on semantic pairs, per theme. CI asserts aa45 === true for every pair (AA normal text). Regenerate with: node scripts/generate-tokens-audit.mjs", light: auditTheme("light", lightVars), dark: auditTheme("dark", darkVars) };
writeFileSync(join(root, "docs", "design", "tokens.json"), JSON.stringify(tokens, null, 2) + "\n");
console.log(`wrote docs/design/tokens.json with ${names.length} tokens + contrast audit`);

for (const theme of ["light", "dark"]) {
  console.log(`\n=== ${theme} theme — WCAG contrast audit ===`);
  console.log("| Pair | hex | ratio | AA 4.5 | AA large 3.0 |");
  console.log("|---|---|---|---|---|");
  for (const p of tokens.audit[theme].pairs) {
    if (!p.ratio) { console.log(`| ${p.label} | n/a | — | — | — |`); continue; }
    const aa = p.aa45 ? "PASS" : p.aaLarge3 ? "FAIL (large only)" : "FAIL";
    const aal = p.aaLarge3 ? "PASS" : "FAIL";
    console.log(`| ${p.label} | ${p.fg.srgb} on ${p.bg.srgb} | ${p.ratio.toFixed(2)}:1 | ${aa} | ${aal} |`);
  }
  const m = tokens.audit[theme].manifest;
  console.log(`\nmanifest colors (${theme}): background=${m["display-name-background"]} theme-color=${m["theme-color"]}`);
}
