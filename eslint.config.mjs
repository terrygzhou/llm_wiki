import tseslint from "@typescript-eslint/eslint-plugin"
import tsparser from "@typescript-eslint/parser"
import reactHooks from "eslint-plugin-react-hooks"

/**
 * EyWALink llm-wiki ESLint config.
 *
 * §7.3 (refactor-web-app tasks.md): `@typescript-eslint/no-explicit-any` is
 * `warn` globally so we don't gate the build on legacy `any` usage, but an
 * `error` inside `src/components/` where new code must stay typed.
 *
 * We intentionally run only the `no-explicit-any` rule — the project already
 * builds cleanly under `tsc`/Vite, so core style/undef noise from
 * `eslint:recommended` is out of scope for this milestone.
 */
export default [
  // Ignore generated / vendored content.
  {
    ignores: ["dist/**", "node_modules/**", "mcp-server/**", "extension/**"],
  },

  // TypeScript-aware parsing across all TS/TSX sources.
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: {
      parser: tsparser,
      ecmaVersion: 2022,
      sourceType: "module",
      globals: {
        // Browser + Node globals used across the Tauri/web app.
        console: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        fetch: "readonly",
        process: "readonly",
        URL: "readonly",
        Blob: "readonly",
        IntersectionObserver: "readonly",
        ResizeObserver: "readonly",
        localStorage: "readonly",
        navigator: "readonly",
        document: "readonly",
        window: "readonly",
        HTMLElement: "readonly",
        HTMLDivElement: "readonly",
        HTMLInputElement: "readonly",
        Node: "readonly",
        Text: "readonly",
        Comment: "readonly",
        AbortController: "readonly",
        ReadableStream: "readonly",
        TransformStream: "readonly",
        BroadcastChannel: "readonly",
      },
    },
    plugins: {
      "@typescript-eslint": tseslint,
      "react-hooks": reactHooks,
    },
    rules: {
      // §7.3: `any` is a warning across the repo…
      "@typescript-eslint/no-explicit-any": "warn",
      // React-hooks directives exist in a few files; keep them resolvable
      // without pulling in the plugin (out of scope for §7.3).
      "react-hooks/rules-of-hooks": "off",
      "react-hooks/exhaustive-deps": "off",
    },
  },

  // §7.3: …but an error inside `src/components/` where new code must be typed.
  {
    files: ["src/components/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "error",
    },
  },
]
