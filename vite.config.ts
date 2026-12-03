import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig(({ mode, command }) => ({
  base: "./",
  // @onair/sdk's generated clients read process.env.NODE_ENV; the browser has no `process`. Every `vite build` is a
  // production build, whatever --mode it names (the devnet preview uses --mode devnet); only the dev server is development.
  define: { "process.env.NODE_ENV": JSON.stringify(command === "build" || mode === "production" ? "production" : "development") },
  plugins: [react()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  build: {
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes("node_modules/lightweight-charts")) return "charts";
          if (id.includes("node_modules/gsap")) return "gsap";
          if (id.includes("node_modules/framer-motion") || id.includes("node_modules/motion-")) return "motion";
          if (id.includes("node_modules/react") || id.includes("node_modules/scheduler")) return "react";
        },
      },
    },
  },
  server: { host: true, port: 5173 },
}));
