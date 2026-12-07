import path from "path"
import { readFileSync } from "fs"
import { defineConfig } from "vitest/config"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

const host = process.env.TAURI_DEV_HOST

// Read version from package.json at config-load time so the Settings
// UI can show the running app version without duplicating the string.
const pkgJson = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf-8"))

// https://vitejs.dev/config/
export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],

  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },

  define: {
    __APP_VERSION__: JSON.stringify(pkgJson.version),
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent vite from obscuring rust errors
  clearScreen: false,

  // `vite preview` (serving the production `dist/` build) — bind to all
  // interfaces so the app is reachable from the machine's hostname, LAN IP,
  // and localhost.
  preview: {
    host: true,
    port: 4173,
    strictPort: true,
    // Deployed web shells call the API same-origin (see
    // resolveDefaultBaseUrl in src/lib/platform/web.ts); proxy /api to the
    // local llm-wiki-server so remote browsers need no CORS or per-client
    // configuration.
    proxy: {
      "/api": { target: "http://127.0.0.1:19828" },
    },
  },

  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },

  test: {
    environment: "node",
    // Loads .env.test.local into process.env for real-LLM tests.
    // The loader itself is a no-op if the file is absent, so this is
    // safe to keep on for every test run.
    setupFiles: ["./src/test-helpers/load-test-env.ts"],
    // The server/ directory contains its own node:test suite (run via
    // `npm test` in server/); exclude it from the vitest run.
    exclude: ["**/node_modules/**", "**/dist/**", "server/**", "mcp-server/**"],
  },
}))
