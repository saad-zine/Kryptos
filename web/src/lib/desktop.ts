// Build-time flag for Kryptos Local (the desktop app, `VITE_DESKTOP=1`).
// The hosted website never sets it, so web-only funnel UI stays visible there.
export const IS_DESKTOP = import.meta.env.VITE_DESKTOP === "1";
