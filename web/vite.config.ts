import { defineConfig } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";

// Dev: `npm run dev` on http://localhost:3000.
// Build: Nitro's Vercel preset writes .vercel/output, which Vercel deploys as-is.
export default defineConfig(({ command, isPreview }) => ({
  // The Docling worker uses an ES module with top-level await (wasm ESM
  // integration), so workers must be emitted as ES modules.
  worker: { format: "es" },
  resolve: { tsconfigPaths: true },
  optimizeDeps: {
    // docling.rs-wasm imports its wasm as an ES module; pre-bundling the
    // package in dev duplicates its JS glue and breaks the wasm import.
    exclude: ["docling.rs-wasm"],
  },
  plugins: [
    tailwindcss(),
    tanstackStart(),
    ...(command === "build" || isPreview ? [nitro({ preset: "vercel" })] : []),
    viteReact(),
  ],
}));
