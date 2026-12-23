// Settings is intentionally not part of the reorderable nav: it lives as a
// single icon at the bottom of the sidebar.
export type NavKey = "dashboard" | "anonymize" | "blur";

export const NAV_META: Record<NavKey, { to: string; label: string }> = {
  dashboard: { to: "/dashboard", label: "Dashboard" },
  anonymize: { to: "/anonymize", label: "Anonymize" },
  blur: { to: "/blur", label: "Face blur" },
};

export const NAV_ORDER_DEFAULT: NavKey[] = ["dashboard", "anonymize", "blur"];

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
