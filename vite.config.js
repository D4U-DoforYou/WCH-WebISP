import { defineConfig } from "vite";

// relative base so the dist/ folder works under any sub-path (GitHub Pages etc.)
export default defineConfig({
  base: "./",
  server: { host: "localhost", port: 5173 },
  build: { target: "es2022" },
});
