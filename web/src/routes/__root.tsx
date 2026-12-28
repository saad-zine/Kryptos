import { createRootRoute, HeadContent, Outlet, Scripts } from "@tanstack/react-router";
import { DesktopGate } from "@/components/desktop-gate";
import { Shell } from "@/components/shell";
import { IS_DESKTOP } from "@/lib/desktop";
import appCss from "../styles.css?url";

const APP_NAME = "Kryptos";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: APP_NAME },
      { name: "theme-color", content: "#090909" },
      {
        name: "description",
        content: "A local anonymization layer between you and your AI model.",
      },
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", type: "image/svg+xml", href: "/favicon.svg" },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Inter:opsz,wght@14..32,400;14..32,500;14..32,600;14..32,700&family=JetBrains+Mono:wght@400;500;600&display=swap",
      },
    ],
  }),
  component: () => (
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <HeadContent />
        <script
          dangerouslySetInnerHTML={{
            __html:
              '(function(){try{var t=localStorage.getItem("kryptos-theme");if(t===null){t=localStorage.getItem("nemo-theme");if(t!==null){localStorage.setItem("kryptos-theme",t);localStorage.removeItem("nemo-theme")}}var e=document.documentElement;if(t==="light"){e.classList.remove("dark");e.classList.add("light")}else{e.classList.add("dark");e.classList.remove("light")}var a=localStorage.getItem("kryptos-accent");e.dataset.accent=a==="cyan"||a==="violet"||a==="lime"?a:"lime"}catch(e){}})();',
          }}
        />
      </head>
      <body>
        {IS_DESKTOP ? (
          <DesktopGate>
            <Shell>
              <Outlet />
            </Shell>
          </DesktopGate>
        ) : (
          <Shell>
            <Outlet />
          </Shell>
        )}
        <Scripts />
      </body>
    </html>
  ),
});
