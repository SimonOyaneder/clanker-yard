import { fileURLToPath } from "node:url"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

export default defineConfig(({ mode }) => ({
  ...(mode === "web" && {
    root: fileURLToPath(new URL("./web", import.meta.url)),
    build: { outDir: "../dist/web", emptyOutDir: true },
  }),
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: { port: 8890 },
}))
