import { createHashHistory, createRouter } from "@tanstack/react-router";
import { IS_DESKTOP } from "@/lib/desktop";
import { AppErrorComponent } from "@/lib/error-component";
import { routeTree } from "./routeTree.gen";

export function getRouter() {
  // The prerender step renders the SPA shell in Node, where there is no
  // window/history; use the default (memory) history there and hash history
  // only in the desktop webview.
  const browser = typeof window !== "undefined";
  return createRouter({
    routeTree,
    defaultErrorComponent: AppErrorComponent,
    // Kryptos Local is served from a static bundle (tauri://localhost or a
    // file protocol) with no server-side rewrite, so deep links and reloads
    // must live in the fragment and never hit the asset protocol as a path.
    ...(IS_DESKTOP && browser ? { history: createHashHistory() } : {}),
  });
}
