import { defineConfig } from "vitest/config";

// Cross-origin isolation gives the page a 5 µs `performance.now()` (100 µs otherwise), which the benchmark
// mode needs. Every asset is served from the same origin, so the headers cost nothing.
const isolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

export default defineConfig({
  server: { host: "127.0.0.1", port: 8502, strictPort: true, headers: isolation },
  preview: { host: "127.0.0.1", port: 8502, strictPort: true, headers: isolation },
  build: {
    target: "es2023",
    chunkSizeWarningLimit: 1500,
    rolldownOptions: {
      onLog(level, log, handler) {
        // The component library marks its modules "use client"; that directive means nothing in this bundle.
        if (log.code === "MODULE_LEVEL_DIRECTIVE") return;
        handler(level, log);
      },
    },
  },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
