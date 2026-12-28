import { fileURLToPath } from "node:url";
import { defineConfig, loadEnv } from "vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { nitro } from "nitro/vite";

// Dev: `npm run dev` on http://localhost:3000.
// Build: Nitro's Vercel preset writes .vercel/output, which Vercel deploys as-is.
// Desktop build: `npm run build:desktop` (KRYPTOS_DESKTOP=1) emits a static SPA
// in dist-desktop/client that the Tauri shell bundles as its frontend.
export default defineConfig(({ command, isPreview, mode }) => {
  // Server-only variables (GROQ_API_KEY, QUOTA_SECRET, UPSTASH_*) live in .env*
  // for local runs. Vite only forwards VITE_* to the client; copy the rest
  // into process.env so the server functions can read them in dev and build.
  // Real process env always wins (CI / Vercel).
  const fileEnv = loadEnv(mode, process.cwd(), "");
  for (const [key, value] of Object.entries(fileEnv)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }

  // Desktop mode: Kryptos Local (Tauri) ships the same UI as a purely static
  // SPA with no SSR/server functions. Local Python sidecars replace the relay.
  const desktop = process.env.KRYPTOS_DESKTOP === "1" || mode === "desktop";
  if (desktop) {
    // The SPA prerender step boots a nested `vite preview` that reloads this
    // config without `--mode desktop`; keep it on the desktop branch so every
    // emitted asset hash matches the built client chunks.
    process.env.KRYPTOS_DESKTOP = "1";
    process.env.VITE_DESKTOP = "1";
  }

  const relayDesktop = fileURLToPath(new URL("./src/lib/relay-desktop.ts", import.meta.url));

  return {
    // The Docling worker uses an ES module with top-level await (wasm ESM
    // integration), so workers must be emitted as ES modules.
    worker: { format: "es" },
    resolve: {
      tsconfigPaths: true,
      ...(desktop
        ? {
            alias: [
              { find: /^@\/lib\/relay$/, replacement: relayDesktop },
              { find: /^@\/lib\/relay-hosted$/, replacement: relayDesktop },
            ],
          }
        : {}),
    },
    optimizeDeps: {
      // docling.rs-wasm imports its wasm as an ES module; pre-bundling the
      // package in dev duplicates its JS glue and breaks the wasm import.
      exclude: ["docling.rs-wasm"],
    },
    build: desktop
      ? {
          outDir: "dist-desktop",
          emptyOutDir: true,
        }
      : undefined,
    plugins: [
      tailwindcss(),
      tanstackStart(
        desktop
          ? { spa: { enabled: true, prerender: { outputPath: "/index.html" } } }
          : undefined,
      ),
      ...(desktop ? [] : command === "build" || isPreview ? [nitro({ preset: "vercel" })] : []),
      viteReact(),
    ],
    ...(desktop
      ? {
          define: {
            // Guarantee the flag survives even if process.env is filtered.
            "import.meta.env.VITE_DESKTOP": JSON.stringify("1"),
          },
        }
      : {}),
  };
});
