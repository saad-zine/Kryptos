import { useNavigate } from "@tanstack/react-router";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { CornerDownLeft, MessageSquare, Moon, PanelLeft, Search, Sun } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  MarkBlur,
  MarkBoard,
  MarkBook,
  MarkHistory,
  MarkIncognito,
  MarkPlus,
  MarkSettings,
} from "@/components/marks";
import { useVault } from "@/lib/store";
import { toggleTheme, useTheme } from "@/lib/theme";

type SearchItem = {
  id: string;
  group: "Pages" | "Conversations" | "Actions";
  label: string;
  icon: ReactNode;
  hint?: string;
  run: () => void;
};

export function CommandSearch({
  open,
  onClose,
  onToggleSidebar,
}: {
  open: boolean;
  onClose: () => void;
  onToggleSidebar: () => void;
}) {
  const navigate = useNavigate();
  const threads = useVault((s) => s.threads);
  const newThread = useVault((s) => s.newThread);
  const selectThread = useVault((s) => s.selectThread);
  const theme = useTheme();
  const reduceMotion = useReducedMotion() ?? false;

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    const id = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [open]);

  const items = useMemo<SearchItem[]>(() => {
    const q = query.trim().toLowerCase();

    const pages: SearchItem[] = [
      {
        id: "new-session",
        group: "Pages",
        label: "New session",
        icon: <MarkPlus className="size-4" />,
        run: () => {
          newThread();
          void navigate({ to: "/chat" });
        },
      },
      {
        id: "dashboard",
        group: "Pages",
        label: "Dashboard",
        icon: <MarkBoard className="size-4" />,
        run: () => void navigate({ to: "/dashboard" }),
      },
      {
        id: "anonymize",
        group: "Pages",
        label: "Anonymize",
        icon: <MarkIncognito className="size-4" />,
        run: () => void navigate({ to: "/anonymize" }),
      },
      {
        id: "blur",
        group: "Pages",
        label: "Face blur",
        icon: <MarkBlur className="size-4" />,
        run: () => void navigate({ to: "/blur" }),
      },
      {
        id: "history",
        group: "Pages",
        label: "History",
        icon: <MarkHistory className="size-4" />,
        run: () => void navigate({ to: "/history" }),
      },
      {
        id: "docs",
        group: "Pages",
        label: "How it works",
        icon: <MarkBook className="size-4" />,
        run: () => void navigate({ to: "/docs" }),
      },
      {
        id: "settings",
        group: "Pages",
        label: "Settings",
        icon: <MarkSettings className="size-4" />,
        run: () => void navigate({ to: "/settings" }),
      },
    ];

    const conversations: SearchItem[] = threads
      .filter((t) => t.messages && t.messages.length > 0)
      .map((t) => ({
        id: `thread-${t.id}`,
        group: "Conversations",
        label: t.title,
        icon: <MessageSquare className="size-4" strokeWidth={1.75} />,
        run: () => {
          selectThread(t.id);
          void navigate({ to: "/chat" });
        },
      }));

    const actions: SearchItem[] = [
      {
        id: "toggle-theme",
        group: "Actions",
        label: theme === "dark" ? "Light mode" : "Dark mode",
        icon:
          theme === "dark" ? (
            <Sun className="size-4" strokeWidth={1.75} />
          ) : (
            <Moon className="size-4" strokeWidth={1.75} />
          ),
        run: () => toggleTheme(),
      },
      {
        id: "toggle-sidebar",
        group: "Actions",
        label: "Toggle sidebar",
        hint: "Ctrl B",
        icon: <PanelLeft className="size-4" strokeWidth={1.75} />,
        run: () => onToggleSidebar(),
      },
    ];

    const all = [...conversations, ...pages, ...actions];
    if (!q) return all;
    return all.filter(
      (item) =>
        item.label.toLowerCase().includes(q) ||
        item.group.toLowerCase().includes(q),
    );
  }, [query, threads, theme, navigate, newThread, selectThread, onToggleSidebar]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  function execute(item: SearchItem | undefined) {
    if (!item) return;
    item.run();
    onClose();
  }

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIndex((i) => (items.length ? (i + 1) % items.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIndex((i) =>
        items.length ? (i - 1 + items.length) % items.length : 0,
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      execute(items[activeIndex]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  }

  const groups: SearchItem["group"][] = ["Conversations", "Pages", "Actions"];

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="Search"
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={reduceMotion ? undefined : { opacity: 0 }}
          transition={{ duration: 0.14 }}
          onClick={onClose}
          className="fixed inset-0 z-50 flex items-start justify-center bg-black/55 px-4 pt-[12vh] backdrop-blur-[6px]"
        >
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, scale: 0.97, y: -8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={reduceMotion ? undefined : { opacity: 0, scale: 0.98, y: -4 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={onKeyDown}
            className="w-full max-w-lg overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl shadow-black/50"
          >
            <div className="flex items-center gap-2.5 border-b border-line/80 px-4 py-3">
              <Search className="size-4 shrink-0 text-faint" strokeWidth={1.75} />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search"
                aria-label="Search conversations, pages, and actions"
                className="w-full bg-transparent text-[14px] tracking-[-0.01em] text-fg outline-none placeholder:text-faint"
              />
              <kbd className="shrink-0 rounded-md border border-line bg-raised px-1.5 py-0.5 font-mono text-[10px] text-faint">
                ESC
              </kbd>
            </div>

            <div className="nice-scroll max-h-[340px] overflow-y-auto p-2">
              {items.length === 0 ? (
                <p className="px-3 py-6 text-center text-[13px] text-faint">
                  No matches
                </p>
              ) : (
                groups.map((group) => {
                  const slice = items.filter((it) => it.group === group);
                  if (!slice.length) return null;
                  return (
                    <div key={group} className="mb-1.5 last:mb-0">
                      <div className="px-2.5 pt-1.5 pb-1 text-[11px] font-medium text-faint">
                        {group}
                      </div>
                      {slice.map((item) => {
                        const idx = items.indexOf(item);
                        const selected = idx === activeIndex;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onMouseEnter={() => setActiveIndex(idx)}
                            onClick={() => execute(item)}
                            className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[13px] font-medium tracking-[-0.01em] transition-colors ${
                              selected
                                ? "bg-raised text-fg"
                                : "text-muted hover:bg-raised/60 hover:text-fg"
                            }`}
                          >
                            <span
                              className={`shrink-0 ${selected ? "text-lime" : "text-faint"}`}
                            >
                              {item.icon}
                            </span>
                            <span className="min-w-0 flex-1 truncate">
                              {item.label}
                            </span>
                            {item.hint && (
                              <kbd className="shrink-0 rounded border border-line/80 px-1.5 py-0.5 font-mono text-[10px] text-faint">
                                {item.hint}
                              </kbd>
                            )}
                            {selected && (
                              <CornerDownLeft className="size-3.5 shrink-0 text-faint" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  );
                })
              )}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
