import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        roomAbout: resolve(__dirname, "room-about.html"),
        roomAdmin: resolve(__dirname, "room-admin.html"),
        diagnostics: resolve(__dirname, "diagnostics.html"),
        pluginSandboxProbe: resolve(__dirname, "plugin-sandbox-probe.html")
      }
    }
  },
  worker: {
    format: "es",
    rollupOptions: { output: { entryFileNames: chunk => chunk.name === "public-reader"
      ? "assets/room-plugin-public-reader-[hash].js" : chunk.name === "supervisor-worker"
      ? "assets/room-plugin-kernel-[hash].js" : "assets/room-plugin-worker-[hash].js", inlineDynamicImports: true } }
  }
});
