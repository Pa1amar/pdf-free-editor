import { readFile } from "node:fs/promises";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Только для разработки в обычном браузере: отдаёт системные шрифты Windows
 * по адресу /__fonts/<файл>. В приложении Tauri шрифты читает Rust.
 */
function devFonts(): Plugin {
  return {
    name: "dev-fonts",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/__fonts/", async (req, res) => {
        const file = decodeURIComponent((req.url ?? "").replace(/^\//, ""));
        if (!/^[\w.-]+$/.test(file)) {
          res.statusCode = 400;
          res.end();
          return;
        }
        try {
          res.setHeader("Content-Type", "application/octet-stream");
          res.end(await readFile(`C:/Windows/Fonts/${file}`));
        } catch {
          res.statusCode = 404;
          res.end();
        }
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), devFonts()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  optimizeDeps: { exclude: ["mupdf"] },
  worker: { format: "es" },
  build: { target: "esnext", chunkSizeWarningLimit: 2000 },
});
