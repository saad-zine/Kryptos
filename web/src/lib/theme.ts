import { useSyncExternalStore } from "react";

export type Theme = "dark" | "light";

export type AccentTheme = "lime" | "cyan" | "violet";

export type AccentPreset = {
  id: AccentTheme;
  name: string;
  note: string;
  accent: string;
  ink: string;
};

/** Curated accent colors for dark mode and their deepened light-mode counterparts. */
export const ACCENT_THEMES: readonly AccentPreset[] = [
  {
    id: "lime",
    name: "Acid lime",
    note: "The original high-voltage signal.",
    accent: "#c8ff00",
    ink: "#101910",
  },
  {
    id: "cyan",
    name: "Ion cyan",
    note: "Cool, clinical contrast for focused sessions.",
    accent: "#5fe7ff",
    ink: "#06191f",
  },
  {
    id: "violet",
    name: "Ultraviolet",
    note: "A softer low-glare glow for late nights.",
    accent: "#b79cff",
    ink: "#160f2a",
  },
];

const STORAGE_KEY = "kryptos-theme";
const LEGACY_STORAGE_KEY = "nemo-theme";
const ACCENT_STORAGE_KEY = "kryptos-accent";
const ACCENT_IDS = new Set<string>(ACCENT_THEMES.map((theme) => theme.id));
const listeners = new Set<() => void>();
const accentListeners = new Set<() => void>();

function isAccentTheme(value: string | null): value is AccentTheme {
  return value !== null && ACCENT_IDS.has(value);
}

function readAccent(): AccentTheme {
  if (typeof window === "undefined") return "lime";
  try {
    const saved = localStorage.getItem(ACCENT_STORAGE_KEY);
    return isAccentTheme(saved) ? saved : "lime";
  } catch {
    return "lime";
  }
}

// One-time migration from the pre-rename key, so the saved choice survives.
if (typeof window !== "undefined") {
  try {
    if (localStorage.getItem(STORAGE_KEY) === null) {
      const legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (legacy !== null) {
        localStorage.setItem(STORAGE_KEY, legacy);
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      }
    }
  } catch {
    /* storage blocked: keep the in-memory choice */
  }
}

function current(): Theme {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.classList.contains("light") ? "light" : "dark";
}

let theme: Theme = current();
let accent: AccentTheme = readAccent();

function apply(next: Theme, persist: boolean) {
  theme = next;
  const root = document.documentElement;
  root.classList.toggle("dark", next === "dark");
  root.classList.toggle("light", next === "light");
  root.style.colorScheme = next;
  if (persist) {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      /* storage blocked: keep the in-memory choice */
    }
  }
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", next === "dark" ? "#090909" : "#f4f4f1");
  for (const listener of listeners) listener();
}

function applyAccent(next: AccentTheme, persist: boolean) {
  accent = next;
  document.documentElement.dataset.accent = next;
  if (persist) {
    try {
      localStorage.setItem(ACCENT_STORAGE_KEY, next);
    } catch {
      /* storage blocked: keep the in-memory choice */
    }
  }
  for (const listener of accentListeners) listener();
}

export function setTheme(next: Theme) {
  apply(next, true);
}

export function toggleTheme() {
  apply(theme === "dark" ? "light" : "dark", true);
}

export function setAccentTheme(next: AccentTheme) {
  applyAccent(next, true);
}

export function useTheme() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => theme,
    () => "dark" as const,
  );
}

export function useAccentTheme() {
  return useSyncExternalStore(
    (listener) => {
      accentListeners.add(listener);
      return () => accentListeners.delete(listener);
    },
    () => accent,
    () => "lime" as const,
  );
}

if (typeof document !== "undefined") {
  apply(theme, false);
  applyAccent(accent, false);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEY || event.key === LEGACY_STORAGE_KEY) {
      apply(event.newValue === "light" ? "light" : "dark", false);
      return;
    }
    if (event.key === ACCENT_STORAGE_KEY) {
      applyAccent(isAccentTheme(event.newValue) ? event.newValue : "lime", false);
    }
  });
}
