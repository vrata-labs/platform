import { resolve } from "node:path";
import { defineConfig } from "vite";

// A separate, self-contained ES module lets another site pin and serve the exact artifact from its own origin.
export default defineConfig({
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, "src/room-page-admin-embed.ts"),
      formats: ["es"],
      fileName: () => "room-page-admin-v1.js",
      cssFileName: "room-page-admin-v1"
    },
    rollupOptions: {
      output: {
        entryFileNames: "room-page-admin-v1.js",
        assetFileNames: asset => asset.names.some(name => name.endsWith(".css")) ? "room-page-admin-v1.css" : "assets/[name]-[hash][extname]"
      }
    }
  }
});
