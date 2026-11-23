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
      output: {
        // Libraries in chunks of their own: they change far less often than the application, so a new build
        // keeps them cached, and the application chunk is the part that is worth reading in a report.
        codeSplitting: {
          groups: [
            { name: "vendor-react", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: "vendor-dockview", test: /node_modules[\\/]dockview(-core|-react)?[\\/]/, priority: 20 },
            { name: "vendor-uplot", test: /node_modules[\\/]uplot[\\/]/, priority: 20 },
            { name: "vendor-radix", test: /node_modules[\\/](radix-ui|@radix-ui|@floating-ui)[\\/]/, priority: 20 },
            { name: "vendor", test: /node_modules[\\/]/, priority: 10 },
          ],
        },
      },
      onLog(level, log, handler) {
        // The component library marks its modules "use client"; that directive means nothing in this bundle.
        if (log.code === "MODULE_LEVEL_DIRECTIVE") return;
        handler(level, log);
      },
    },
  },
  // Some tests replay whole sessions; with every worker busy they take several times longer than alone.
  test: { environment: "node", include: ["src/**/*.test.ts"], testTimeout: 30_000 },
});
