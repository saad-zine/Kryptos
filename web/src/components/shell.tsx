import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  MarkBlur,
  MarkBoard,
  MarkIncognito,
  MarkKey,
  MarkPencil,
  MarkPlus,
  MarkTrash,
} from "@/components/marks";
import { EnterpriseDialog } from "@/components/enterprise-dialog";
import { ThemeToggleButton } from "@/components/theme-switch";
import { NAV_META, orderedNav, type NavKey } from "@/lib/nav";
import { useVault } from "@/lib/store";

const NAV_ICONS: Record<NavKey, typeof MarkBoard> = {
  dashboard: MarkBoard,
  anonymize: MarkIncognito,
  blur: MarkBlur,
};

const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 440;
const SIDEBAR_DEFAULT = 248;
const SIDEBAR_KEY = "relay-sidebar";

// Per-viewer layout preference. Read after mount so the server render and the
// first client render match; storage can be unavailable, so every access is guarded.
function useSidebar() {
  const [open, setOpen] = useState(true);
  const [width, setWidth] = useState(SIDEBAR_DEFAULT);
  const loaded = useRef(false);

  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(SIDEBAR_KEY) || "null") as {
        open?: boolean;
        width?: number;
      } | null;
      if (saved) {
        if (typeof saved.open === "boolean") setOpen(saved.open);
        if (typeof saved.width === "number") setWidth(clampWidth(saved.width));
      }
    } catch {
      /* storage blocked: keep defaults */
    }
    loaded.current = true;
  }, []);

  useEffect(() => {
    if (!loaded.current) return;
    try {
      localStorage.setItem(SIDEBAR_KEY, JSON.stringify({ open, width }));
    } catch {
      /* ignore */
    }
  }, [open, width]);

  return { open, setOpen, width, setWidth };
}

function clampWidth(w: number) {
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(w)));
}

function ago(ts: number) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 45) return "now";
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

export function Shell({ children }: { children: ReactNode }) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const threads = useVault((s) => s.threads);
  const activeId = useVault((s) => s.activeId);
  const newThread = useVault((s) => s.newThread);
  const clearThreads = useVault((s) => s.clearThreads);
  const selectThread = useVault((s) => s.selectThread);
  const navigate = useNavigate();

  const [query, setQuery] = useState("");
  const [clearConfirm, setClearConfirm] = useState(false);
  const [enterpriseOpen, setEnterpriseOpen] = useState(false);
  const { open, setOpen, width, setWidth } = useSidebar();
  const [dragging, setDragging] = useState(false);
  const reduceMotion = useReducedMotion() ?? false;
  const nav = orderedNav(useVault((s) => s.navOrder));

  // Ctrl+B / Cmd+B toggles the sidebar, like most editors.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setOpen]);

  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    // Pointer coordinates are in screen pixels; the layout is zoomed, so convert.
    const zoom = parseFloat(getComputedStyle(document.documentElement).zoom || "1") || 1;
    const startX = e.clientX;
    const startW = width;
    setDragging(true);
    const move = (ev: PointerEvent) => setWidth(clampWidth(startW + (ev.clientX - startX) / zoom));
    const up = () => {
      setDragging(false);
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  }

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return threads
      .filter((t) => t.messages && t.messages.length > 0)
      .filter((t) => !q || t.title.toLowerCase().includes(q));
  }, [threads, query]);

  const ToggleIcon = open ? PanelLeftClose : PanelLeftOpen;

  return (
    <div className={`flex h-app bg-surface text-fg ${dragging ? "cursor-col-resize select-none" : ""}`}>
      <aside
        id="app-sidebar"
        aria-label="Sidebar"
        style={{ width: open ? width : 68 }}
        className={`relative hidden shrink-0 overflow-hidden border-r border-line/80 bg-surface/95 backdrop-blur md:flex ${
          open ? "" : "transition-[width] duration-200 ease-out motion-reduce:transition-none"
        } ${dragging ? "" : "transition-[width] duration-200 ease-out motion-reduce:transition-none"}`}
      >
        {open ? (
          <div className="flex h-full flex-col" style={{ width, minWidth: width }}>
            <div className="flex items-center justify-between px-3 pt-3 pb-2">
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-controls="app-sidebar"
                aria-expanded={true}
                aria-label="Collapse sidebar"
                title="Collapse sidebar"
                className="rounded-lg p-2 text-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
              >
                <ToggleIcon className="size-4" />
              </button>
            </div>

            <div className="flex flex-col gap-0.5 px-2">
              <button
                type="button"
                onClick={() => {
                  newThread();
                  void navigate({ to: "/chat" });
                }}
                className={`group flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] font-bold transition-colors ${
                  path.startsWith("/chat") ? "text-fg" : "text-muted hover:bg-raised/60 hover:text-fg"
                }`}
              >
                <MarkPlus className={`nav-icon size-4 ${path.startsWith("/chat") ? "text-lime" : ""}`} />
                New session
              </button>
              {nav.map((key) => {
                const item = NAV_META[key];
                const Icon = NAV_ICONS[key];
                const active = path.startsWith(item.to);
                return (
                  <Link
                    key={key}
                    to={item.to}
                    className={`group flex items-center gap-2.5 rounded-md px-2 py-1.5 text-[13px] font-bold transition-colors ${
                      active ? "text-fg" : "text-muted hover:bg-raised/60 hover:text-fg"
                    }`}
                  >
                    <Icon className={`nav-icon size-4 ${active ? "text-lime" : ""}`} />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </div>

            <div className="mt-5 flex items-center justify-between px-4 text-[10px] font-bold tracking-[0.14em] text-faint uppercase">
              <span>Conversations {visible.length}</span>
              {clearConfirm ? (
                <span className="flex items-center gap-2 tracking-normal normal-case">
                  <button
                    type="button"
                    onClick={() => {
                      clearThreads();
                      setClearConfirm(false);
                    }}
                    className="text-danger hover:text-danger/80"
                  >
                    Clear all
                  </button>
                  <button
                    type="button"
                    onClick={() => setClearConfirm(false)}
                    className="text-muted hover:text-fg"
                  >
                    Cancel
                  </button>
                </span>
              ) : (
                threads.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setClearConfirm(true)}
                    aria-label="Remove all conversations"
                    title="Remove all conversations"
                    className="text-faint transition-colors hover:text-danger"
                  >
                    <MarkTrash className="size-3.5" />
                  </button>
                )
              )}
            </div>

            {visible.length > 0 && (
              <div className="mt-1.5 px-2">
                <label className="group flex items-center gap-2 rounded-md px-2 py-1.5 text-muted transition-colors hover:bg-raised/60 focus-within:text-fg">
                  <svg
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    className="size-3.5 shrink-0 text-faint"
                    aria-hidden
                  >
                    <circle cx="7" cy="7" r="4.5" />
                    <path d="m10.5 10.5 3 3" />
                  </svg>
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Filter"
                    aria-label="Filter conversations"
                    className="w-full bg-transparent text-[12px] font-bold text-fg outline-none placeholder:text-faint"
                  />
                </label>
              </div>
            )}

            <div className="nice-scroll mt-1 min-h-0 flex-1 overflow-y-auto px-2 pb-4">
              {visible.map((t) => (
                <ThreadRow
                  key={t.id}
                  id={t.id}
                  title={t.title}
                  updatedAt={t.updatedAt}
                  active={path.startsWith("/chat") && t.id === activeId}
                  onOpen={() => {
                    selectThread(t.id);
                    void navigate({ to: "/chat" });
                  }}
                />
              ))}
              {visible.length === 0 && (
                <p className="px-2 py-1.5 text-[12px] text-faint">
                  {query.trim() ? "No conversations match." : "No conversations yet."}
                </p>
              )}
            </div>

            <div className="mt-auto flex items-center px-3 pb-3">
              <Link
                to="/settings"
                aria-label="Settings"
                title="Settings"
                className={`flex size-8 items-center justify-center rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                  path.startsWith("/settings")
                    ? "bg-raised text-fg"
                    : "text-muted hover:bg-raised hover:text-fg"
                }`}
              >
                <MarkKey className="nav-icon size-4" />
              </Link>
            </div>
          </div>
        ) : (
          <div className="flex h-full w-[68px] flex-col py-3">
            <div className="flex items-center px-3 pb-2">
              <button
                type="button"
                onClick={() => setOpen(true)}
                aria-controls="app-sidebar"
                aria-expanded={false}
                aria-label="Expand sidebar"
                title="Expand sidebar"
                className="rounded-lg p-2 text-muted transition-colors hover:text-lime focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
              >
                <ToggleIcon className="size-4" />
              </button>
            </div>
            <div className="flex flex-col items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  newThread();
                  void navigate({ to: "/chat" });
                }}
                aria-label="New session"
                title="New session"
                className={`rounded-md p-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                  path.startsWith("/chat") ? "text-lime" : "text-muted hover:text-lime"
                }`}
              >
                <MarkPlus className={`nav-icon size-4 ${path.startsWith("/chat") ? "text-lime" : ""}`} />
              </button>
              {nav.map((key) => {
                const Icon = NAV_ICONS[key];
                const item = NAV_META[key];
                const active = path.startsWith(item.to);
                return (
                  <Link
                    key={key}
                    to={item.to}
                    title={item.label}
                    aria-label={item.label}
                    className={`rounded-md p-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                      active ? "text-lime" : "text-muted hover:text-lime"
                    }`}
                  >
                    <Icon className="nav-icon size-4" />
                  </Link>
                );
              })}
            </div>
            <div className="mt-auto flex flex-col items-center gap-2">
              <Link
                to="/settings"
                aria-label="Settings"
                title="Settings"
                className={`rounded-md p-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                  path.startsWith("/settings") ? "text-lime" : "text-muted hover:text-lime"
                }`}
              >
                <MarkKey className="nav-icon size-4" />
              </Link>
            </div>
          </div>
        )}
        {open && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            aria-valuemin={SIDEBAR_MIN}
            aria-valuemax={SIDEBAR_MAX}
            aria-valuenow={width}
            tabIndex={0}
            title="Drag to resize · double-click to reset"
            onPointerDown={startResize}
            onDoubleClick={() => setWidth(SIDEBAR_DEFAULT)}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") setWidth((w) => clampWidth(w - 16));
              if (e.key === "ArrowRight") setWidth((w) => clampWidth(w + 16));
            }}
            className={`absolute inset-y-0 right-0 z-10 w-1.5 translate-x-1/2 cursor-col-resize outline-none hover:bg-line focus-visible:bg-line ${
              dragging ? "bg-line" : ""
            }`}
          />
        )}
      </aside>

      <div className="relative flex min-w-0 flex-1 flex-col">
        <header className="flex h-11 shrink-0 items-center gap-1.5 border-b border-line px-2.5 md:px-3">
          <nav aria-label="Main" className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto md:hidden">
            <button
              type="button"
              onClick={() => {
                newThread();
                void navigate({ to: "/chat" });
              }}
              className={`shrink-0 rounded-md px-2 py-1.5 text-[13px] font-bold ${
                path.startsWith("/chat") ? "text-fg" : "text-muted"
              }`}
            >
              New
            </button>
            {nav.map((key) => (
              <Link
                key={key}
                to={NAV_META[key].to}
                className={`shrink-0 rounded-md px-2 py-1.5 text-[13px] font-bold ${
                  path.startsWith(NAV_META[key].to) ? "text-fg" : "text-muted"
                }`}
              >
                {NAV_META[key].label}
              </Link>
            ))}
          </nav>
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setEnterpriseOpen(true)}
              className="inline-flex items-center gap-1 rounded-full border border-line/70 px-2.5 py-1 text-[11px] font-bold text-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
            >
              Free
              <span className="text-[9px] font-normal text-faint">plan</span>
            </button>
            <ThemeToggleButton />
          </span>
        </header>
        <main className="min-h-0 flex-1 overflow-hidden">
          <motion.div
            key={path}
            initial={reduceMotion ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            className="h-full"
          >
            {children}
          </motion.div>
        </main>
      </div>

      <EnterpriseDialog open={enterpriseOpen} onClose={() => setEnterpriseOpen(false)} />
    </div>
  );
}

function ThreadRow({
  id,
  title,
  updatedAt,
  active,
  onOpen,
}: {
  id: string;
  title: string;
  updatedAt: number;
  active: boolean;
  onOpen: () => void;
}) {
  const renameThread = useVault((s) => s.renameThread);
  const deleteThread = useVault((s) => s.deleteThread);
  const [mode, setMode] = useState<"idle" | "rename" | "confirm">("idle");
  const [name, setName] = useState(title);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (mode === "rename") input.current?.select();
  }, [mode]);

  const tone = active
    ? "bg-raised text-fg"
    : "text-muted hover:bg-raised/80 hover:text-fg";

  if (mode === "rename") {
    const commit = () => {
      renameThread(id, name);
      setMode("idle");
    };
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          commit();
        }}
        className="flex items-center rounded-md bg-raised px-2 py-1"
      >
        <input
          ref={input}
          value={name}
          maxLength={80}
          aria-label="Conversation name"
          onChange={(e) => setName(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setName(title);
              setMode("idle");
            }
          }}
          className="w-full bg-transparent py-0.5 text-[13px] text-fg outline-none"
        />
      </form>
    );
  }

  if (mode === "confirm") {
    return (
      <div className="flex items-center gap-2 rounded-md bg-raised px-2 py-1.5 text-[13px]">
        <span className="min-w-0 flex-1 truncate text-fg">Delete “{title}”?</span>
        <button
          type="button"
          onClick={() => deleteThread(id)}
          className="shrink-0 rounded px-1.5 text-[12px] text-danger hover:bg-bg"
        >
          Delete
        </button>
        <button
          type="button"
          autoFocus
          onClick={() => setMode("idle")}
          className="shrink-0 rounded px-1.5 text-[12px] text-muted hover:bg-bg hover:text-fg"
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div
      className={`group flex items-center rounded-md text-[13px] font-bold transition-colors ${tone}`}
    >
      <button
        type="button"
        onClick={onOpen}
        onDoubleClick={() => {
          setName(title);
          setMode("rename");
        }}
        className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span
          className="shrink-0 text-[11px] text-faint group-focus-within:hidden group-hover:hidden"
          suppressHydrationWarning
        >
          {ago(updatedAt)}
        </span>
      </button>
      <div className="hidden shrink-0 items-center pe-1 group-focus-within:flex group-hover:flex">
        <button
          type="button"
          aria-label={`Rename ${title}`}
          title="Rename"
          onClick={() => {
            setName(title);
            setMode("rename");
          }}
          className="rounded p-1 text-faint hover:bg-bg hover:text-fg"
        >
          <MarkPencil className="nav-icon size-3.5" />
        </button>
        <button
          type="button"
          aria-label={`Delete ${title}`}
          title="Delete"
          onClick={() => setMode("confirm")}
          className="rounded p-1 text-faint hover:bg-bg hover:text-danger"
        >
          <MarkTrash className="nav-icon size-3.5" />
        </button>
      </div>
    </div>
  );
}
