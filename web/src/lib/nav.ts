export type NavKey = "dashboard" | "anonymize" | "history" | "blur" | "docs" | "settings";

export const NAV_META: Record<NavKey, { to: string; label: string }> = {
  dashboard: { to: "/dashboard", label: "Dashboard" },
  anonymize: { to: "/anonymize", label: "Anonymize" },
  history: { to: "/history", label: "History" },
  blur: { to: "/blur", label: "Face blur" },
  docs: { to: "/docs", label: "How it works" },
  settings: { to: "/settings", label: "Settings" },
};

export const NAV_ORDER_DEFAULT: NavKey[] = [
  "dashboard",
  "anonymize",
  "history",
  "blur",
  "settings",
  "docs",
];

export function orderedNav(order: NavKey[]): NavKey[] {
  const seen = new Set<NavKey>();
  const result: NavKey[] = [];
  for (const key of order) {
    if (!(key in NAV_META) || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  for (const key of NAV_ORDER_DEFAULT) {
    if (!seen.has(key)) result.push(key);
  }
  return result;
}
