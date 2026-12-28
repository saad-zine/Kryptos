import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ChevronRight, Download, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CommandSearch } from "@/components/command-search";
import { FreeLimitDialog } from "@/components/free-tier";
import {
  KryptosLogo,
  MarkBlur,
  MarkBoard,
  MarkHistory,
  MarkIncognito,
  MarkMore,
  MarkPencil,
  MarkPlus,
  MarkSearch,
  MarkSettings,
  MarkTrash,
} from "@/components/marks";
import { ThemeToggleButton } from "@/components/theme-switch";
import { NAV_META, orderedNav, type NavKey } from "@/lib/nav";
import { IS_DESKTOP } from "@/lib/desktop";
import { useQuotaStore } from "@/lib/quota-client";
import { useVault } from "@/lib/store";

const NAV_ICONS: Record<NavKey, typeof MarkBoard> = {
  dashboard: MarkBoard,
  anonymize: MarkIncognito,
  blur: MarkBlur,
};

const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 420;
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

  const refreshQuota = useQuotaStore((s) => s.refresh);
  const [clearConfirm, setClearConfirm] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [morePos, setMorePos] = useState<{ top: number; left: number } | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const { open, setOpen, width, setWidth } = useSidebar();
  const [dragging, setDragging] = useState(false);
  const reduceMotion = useReducedMotion() ?? false;
  const nav = orderedNav(useVault((s) => s.navOrder));

  useEffect(() => {
    setMoreOpen(false);
  }, [path, open]);

  useEffect(() => {
    void refreshQuota();
  }, [refreshQuota]);

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (moreMenuRef.current?.contains(target) || moreBtnRef.current?.contains(target)) return;
      setMoreOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  function toggleMore(el: HTMLButtonElement) {
    if (moreOpen) {
      setMoreOpen(false);
      return;
    }
    const zoom = parseFloat(getComputedStyle(document.documentElement).zoom || "1") || 1;
    const rect = el.getBoundingClientRect();
    setMorePos({ top: rect.top / zoom, left: (rect.right + 10) / zoom });
    setMoreOpen(true);
  }

  // Ctrl+B / Cmd+B toggles the sidebar; Ctrl+K / Cmd+K opens search.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        const key = e.key.toLowerCase();
        if (key === "b") {
          e.preventDefault();
          setOpen((v) => !v);
        } else if (key === "k") {
          e.preventDefault();
          setSearchOpen((v) => !v);
        }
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

  const visible = useMemo(
    () => threads.filter((t) => t.messages && t.messages.length > 0),
    [threads],
  );

  const ToggleIcon = open ? PanelLeftClose : PanelLeftOpen;

  const goHome = () => {
    newThread();
    void navigate({ to: "/chat" });
  };

  return (
    <div className={`flex h-app bg-bg text-fg ${dragging ? "cursor-col-resize select-none" : ""}`}>
      <aside
        id="app-sidebar"
        aria-label="Sidebar"
        style={{ width: open ? width : 64 }}
        className={`relative hidden shrink-0 overflow-hidden bg-bg md:flex ${
          dragging ? "" : "transition-[width] duration-200 ease-out motion-reduce:transition-none"
        }`}
      >
        {open ? (
          <div className="flex h-full flex-col" style={{ width, minWidth: width }}>
            <div className="flex h-12 shrink-0 items-center justify-between px-3">
              <button
                type="button"
                onClick={goHome}
                aria-label="Kryptos home"
                title="New session"
                className="flex h-8 items-center rounded-xl px-2 transition-colors hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
              >
                <KryptosLogo />
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-controls="app-sidebar"
                aria-expanded={true}
                aria-label="Collapse sidebar"
                title="Collapse sidebar"
                className="rounded-xl p-1.5 text-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
              >
                <ToggleIcon className="size-4" strokeWidth={1.75} />
              </button>
            </div>

            <div className="mt-1 flex flex-col gap-0.5 px-2.5">
              <button
                type="button"
                onClick={goHome}
                className={`group flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium tracking-[-0.01em] transition-colors ${
                  path.startsWith("/chat")
                    ? "bg-raised text-fg"
                    : "text-muted hover:bg-raised/60 hover:text-fg"
                }`}
              >
                <MarkPlus
                  className={`nav-icon size-4 ${path.startsWith("/chat") ? "text-lime" : ""}`}
                />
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
                    className={`group flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium tracking-[-0.01em] transition-colors ${
                      active
                        ? "bg-raised text-fg"
                        : "text-muted hover:bg-raised/60 hover:text-fg"
                    }`}
                  >
                    <Icon className={`nav-icon size-4 ${active ? "text-lime" : ""}`} />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
              <button
                ref={moreBtnRef}
                type="button"
                onClick={(e) => toggleMore(e.currentTarget)}
                aria-expanded={moreOpen}
                aria-haspopup="menu"
                aria-controls="sidebar-more"
                className={`group flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium tracking-[-0.01em] transition-colors ${
                  moreOpen || path.startsWith("/history")
                    ? "bg-raised/70 text-fg"
                    : "text-muted hover:bg-raised/60 hover:text-fg"
                }`}
              >
                <MarkMore
                  className={`nav-icon size-4 ${path.startsWith("/history") ? "text-lime" : ""}`}
                />
                <span>More</span>
                <ChevronRight
                  aria-hidden
                  className={`ms-auto size-3.5 text-faint transition-transform duration-150 ${
                    moreOpen ? "translate-x-0.5 text-fg" : ""
                  }`}
                />
              </button>
            </div>

            <div className="mt-5 flex items-center justify-between px-4 text-[11px] font-medium text-faint">
              <span>Conversations{visible.length > 0 ? ` · ${visible.length}` : ""}</span>
              {clearConfirm ? (
                <span className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      clearThreads();
                      setClearConfirm(false);
                    }}
                    className="text-danger hover:text-danger/80"
                  >
                    Clear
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
                    className="rounded-md p-0.5 text-faint transition-colors hover:text-danger"
                  >
                    <MarkTrash className="size-3.5" />
                  </button>
                )
              )}
            </div>

            <div className="nice-scroll mt-1.5 min-h-0 flex-1 overflow-y-auto px-2.5 pb-4">
              {visible.length > 0 ? (
                <div className="flex flex-col gap-0.5">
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
                </div>
              ) : (
                <p className="px-2.5 py-1.5 text-[12px] text-faint">
                  No conversations yet.
                </p>
              )}
            </div>

            <div className="mt-auto flex items-center px-3 pb-3 pt-2">
              <Link
                to="/settings"
                aria-label="Settings"
                title="Settings"
                className={`flex size-8 items-center justify-center rounded-xl transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                  path.startsWith("/settings")
                    ? "bg-raised text-fg"
                    : "text-muted hover:bg-raised hover:text-fg"
                }`}
              >
                <MarkSettings className="nav-icon size-4" />
              </Link>
            </div>
          </div>
        ) : (
          <div className="flex h-full w-16 flex-col items-center pb-3">
            <div className="flex h-12 w-full shrink-0 items-center justify-center">
              <button
                type="button"
                onClick={goHome}
                aria-label="Kryptos home"
                title="New session"
                className="flex size-8 items-center justify-center rounded-xl transition-colors hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
              >
                <KryptosLogo />
              </button>
            </div>
            <button
              type="button"
              onClick={() => setOpen(true)}
              aria-controls="app-sidebar"
              aria-expanded={false}
              aria-label="Expand sidebar"
              title="Expand sidebar"
              className="mt-1 rounded-xl p-2 text-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
            >
              <ToggleIcon className="size-4" strokeWidth={1.75} />
            </button>
            <div className="mt-2 flex flex-col items-center gap-1">
              <button
                type="button"
                onClick={goHome}
                aria-label="New session"
                title="New session"
                className={`rounded-xl p-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                  path.startsWith("/chat")
                    ? "bg-raised text-lime"
                    : "text-muted hover:bg-raised hover:text-fg"
                }`}
              >
                <MarkPlus className="nav-icon size-4" />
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
                    className={`rounded-xl p-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                      active
                        ? "bg-raised text-lime"
                        : "text-muted hover:bg-raised hover:text-fg"
                    }`}
                  >
                    <Icon className="nav-icon size-4" />
                  </Link>
                );
              })}
              <button
                ref={open ? undefined : moreBtnRef}
                type="button"
                title="More"
                aria-label="More"
                aria-expanded={moreOpen}
                aria-haspopup="menu"
                aria-controls="sidebar-more"
                onClick={(e) => toggleMore(e.currentTarget)}
                className={`rounded-xl p-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                  moreOpen || path.startsWith("/history")
                    ? "bg-raised text-lime"
                    : "text-muted hover:bg-raised hover:text-fg"
                }`}
              >
                <MarkMore className="nav-icon size-4" />
              </button>
            </div>
            <div className="mt-auto flex flex-col items-center">
              <Link
                to="/settings"
                aria-label="Settings"
                title="Settings"
                className={`rounded-xl p-2 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime ${
                  path.startsWith("/settings")
                    ? "bg-raised text-lime"
                    : "text-muted hover:bg-raised hover:text-fg"
                }`}
              >
                <MarkSettings className="nav-icon size-4" />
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
            className={`absolute inset-y-0 right-0 z-10 w-1.5 translate-x-1/2 cursor-col-resize outline-none hover:bg-line/70 focus-visible:bg-line/70 ${
              dragging ? "bg-line/80" : ""
            }`}
          />
        )}
      </aside>

      <div className="relative flex min-w-0 flex-1 flex-col bg-bg">
        <header className="flex h-12 shrink-0 items-center gap-2 bg-bg px-2.5 md:px-3">
          <button
            type="button"
            onClick={goHome}
            aria-label="Kryptos home"
            className="flex size-8 shrink-0 items-center justify-center rounded-xl hover:bg-raised md:hidden"
          >
            <KryptosLogo />
          </button>

          <nav
            aria-label="Main"
            className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto no-scrollbar md:hidden"
          >
            <button
              type="button"
              onClick={goHome}
              className={`shrink-0 rounded-xl px-2.5 py-1.5 text-[13px] font-medium ${
                path.startsWith("/chat") ? "bg-raised text-fg" : "text-muted"
              }`}
            >
              New
            </button>
            {nav.map((key) => (
              <Link
                key={key}
                to={NAV_META[key].to}
                className={`shrink-0 rounded-xl px-2.5 py-1.5 text-[13px] font-medium ${
                  path.startsWith(NAV_META[key].to) ? "bg-raised text-fg" : "text-muted"
                }`}
              >
                {NAV_META[key].label}
              </Link>
            ))}
          </nav>

          <button
            type="button"
            onClick={() => setSearchOpen(true)}
            aria-label="Search"
            title="Search (Ctrl+K)"
            className="group ml-auto flex h-8 items-center gap-2 rounded-full border border-line/80 bg-surface px-3 text-[12px] font-medium text-muted transition-colors hover:border-line hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime md:ml-0 md:w-64 md:justify-between"
          >
            <span className="flex items-center gap-2">
              <MarkSearch className="size-3.5 text-faint transition-colors group-hover:text-muted" />
              <span className="hidden sm:inline">Search</span>
            </span>
            <kbd className="hidden rounded border border-line/80 bg-bg px-1.5 py-0.5 font-mono text-[10px] leading-none text-faint md:inline-block">
              Ctrl K
            </kbd>
          </button>

          <span className="flex shrink-0 items-center md:ml-auto">
            <ThemeToggleButton className="rounded-xl hover:bg-raised" />
          </span>
        </header>

        <main className="min-h-0 flex-1 overflow-hidden border-t border-line/70 bg-surface md:rounded-tl-[20px] md:border-l">
          <motion.div
            key={path}
            initial={reduceMotion ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
            className="h-full"
          >
            {children}
          </motion.div>
        </main>
      </div>

      <AnimatePresence>
        {moreOpen && morePos && (
          <motion.div
            ref={moreMenuRef}
            id="sidebar-more"
            role="menu"
            initial={reduceMotion ? false : { opacity: 0, x: -6, scale: 0.98 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={reduceMotion ? undefined : { opacity: 0, x: -4, scale: 0.98 }}
            transition={{ duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
            style={{ top: morePos.top, left: morePos.left }}
            className="fixed z-40 w-48 rounded-2xl border border-line bg-surface p-1.5 shadow-2xl shadow-black/50"
          >
            <Link
              to="/history"
              role="menuitem"
              onClick={() => setMoreOpen(false)}
              className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium tracking-[-0.01em] transition-colors ${
                path.startsWith("/history")
                  ? "bg-raised text-fg"
                  : "text-muted hover:bg-raised/70 hover:text-fg"
              }`}
            >
              <MarkHistory
                className={`size-4 ${path.startsWith("/history") ? "text-lime" : "text-faint"}`}
              />
              History
            </Link>
            {!IS_DESKTOP && (
            <Link
              to="/download"
              role="menuitem"
              onClick={() => setMoreOpen(false)}
              className={`flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[13px] font-medium tracking-[-0.01em] transition-colors ${
                path.startsWith("/download")
                  ? "bg-raised text-fg"
                  : "text-muted hover:bg-raised/70 hover:text-fg"
              }`}
            >
              <Download
                className={`size-4 ${path.startsWith("/download") ? "text-lime" : "text-faint"}`}
                aria-hidden
              />
              Kryptos Local
              <span className="ml-auto rounded-full bg-lime/15 px-1.5 py-0.5 text-[10px] font-semibold text-lime">
                Free
              </span>
            </Link>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      <CommandSearch
        open={searchOpen}
        onClose={() => setSearchOpen(false)}
        onToggleSidebar={() => setOpen((v) => !v)}
      />
      <FreeLimitDialog />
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
    : "text-muted hover:bg-raised/60 hover:text-fg";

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
        className="flex items-center rounded-xl bg-raised px-2.5 py-1"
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
      <div className="flex items-center gap-2 rounded-xl bg-raised px-2.5 py-1.5 text-[13px]">
        <span className="min-w-0 flex-1 truncate text-fg">Delete “{title}”?</span>
        <button
          type="button"
          onClick={() => deleteThread(id)}
          className="shrink-0 rounded-lg px-1.5 text-[12px] text-danger hover:bg-bg"
        >
          Delete
        </button>
        <button
          type="button"
          autoFocus
          onClick={() => setMode("idle")}
          className="shrink-0 rounded-lg px-1.5 text-[12px] text-muted hover:bg-bg hover:text-fg"
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div
      className={`group flex items-center rounded-xl text-[13px] font-medium tracking-[-0.01em] transition-colors ${tone}`}
    >
      <button
        type="button"
        onClick={onOpen}
        onDoubleClick={() => {
          setName(title);
          setMode("rename");
        }}
        className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left"
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span
          className="shrink-0 text-[11px] font-normal tabular-nums text-faint group-focus-within:hidden group-hover:hidden"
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
          className="rounded-lg p-1 text-faint hover:bg-bg hover:text-fg"
        >
          <MarkPencil className="nav-icon size-3.5" />
        </button>
        <button
          type="button"
          aria-label={`Delete ${title}`}
          title="Delete"
          onClick={() => setMode("confirm")}
          className="rounded-lg p-1 text-faint hover:bg-bg hover:text-danger"
        >
          <MarkTrash className="nav-icon size-3.5" />
        </button>
      </div>
    </div>
  );
}
