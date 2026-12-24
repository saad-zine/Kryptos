import { Check } from "lucide-react";
import type { CSSProperties } from "react";
import { ACCENT_THEMES, setAccentTheme, useAccentTheme } from "@/lib/theme";

export function ThemeCards() {
  const active = useAccentTheme();

  return (
    <fieldset className="mt-4">
      <legend className="sr-only">Accent color</legend>
      <div className="grid gap-3 sm:grid-cols-3">
        {ACCENT_THEMES.map((theme) => {
          const selected = active === theme.id;
          return (
            <label
              key={theme.id}
              data-selected={selected}
              style={{ "--card-accent": theme.accent } as CSSProperties}
              className="theme-card cursor-pointer"
            >
              <input
                type="radio"
                name="accent"
                value={theme.id}
                checked={selected}
                aria-label={`${theme.name}: ${theme.note}`}
                onChange={() => setAccentTheme(theme.id)}
                className="sr-only"
              />

              <div className="theme-card-preview h-[116px] p-3" aria-hidden>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <span
                      className="size-1.5 rounded-full"
                      style={{
                        background: theme.accent,
                        boxShadow: `0 0 8px color-mix(in oklab, ${theme.accent} 85%, transparent)`,
                      }}
                    />
                    <span className="text-[10px] font-bold text-white/90">Anonymize</span>
                  </span>
                  <span className="flex items-center gap-1">
                    <span className="size-1 rounded-full bg-white/15" />
                    <span className="size-1 rounded-full bg-white/15" />
                    <span className="size-1 rounded-full bg-white/15" />
                  </span>
                </div>

                <div className="mt-3.5 space-y-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="h-1.5 w-8 rounded-full bg-white/15" />
                    <span
                      className="rounded-md border px-1.5 py-0.5 text-[9px] leading-none font-bold whitespace-nowrap"
                      style={{
                        borderColor: `color-mix(in oklab, ${theme.accent} 38%, transparent)`,
                        background: `color-mix(in oklab, ${theme.accent} 16%, transparent)`,
                        color: theme.accent,
                      }}
                    >
                      [[PERSON_1]]
                    </span>
                    <span className="h-1.5 flex-1 rounded-full bg-white/10" />
                  </div>
                  <span className="block h-1.5 w-[82%] rounded-full bg-white/10" />
                  <span className="block h-1.5 w-[54%] rounded-full bg-white/[0.07]" />
                </div>

                <div className="mt-4 flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <span
                      className="size-3.5 rounded border"
                      style={{
                        borderColor: `color-mix(in oklab, ${theme.accent} 55%, transparent)`,
                        background: `color-mix(in oklab, ${theme.accent} 12%, transparent)`,
                      }}
                    />
                    <span className="text-[9px] font-medium text-white/45">
                      Preview before sending
                    </span>
                  </span>
                  <span
                    className="grid size-5 place-items-center rounded-full"
                    style={{ backgroundColor: theme.accent, color: theme.ink }}
                  >
                    <svg viewBox="0 0 16 16" className="size-2.5" aria-hidden>
                      <path
                        d="M8 12.5V3.5M4.5 6.5 8 3.5l3.5 3"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </span>
                </div>
              </div>

              <div className="flex flex-1 items-start justify-between gap-2 p-3">
                <span className="min-w-0">
                  <span className="block text-[13px] font-bold text-fg">{theme.name}</span>
                  <span className="mt-1 block text-[11px] leading-relaxed text-muted">
                    {theme.note}
                  </span>
                </span>
                <span
                  className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border transition-colors"
                  style={{
                    borderColor: selected ? theme.accent : "var(--color-line)",
                    backgroundColor: selected ? theme.accent : "transparent",
                    color: theme.ink,
                  }}
                >
                  {selected ? (
                    <Check className="size-3" strokeWidth={3} />
                  ) : (
                    <span
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: theme.accent }}
                    />
                  )}
                </span>
              </div>
            </label>
          );
        })}
      </div>
      <p className="mt-3 text-[11px] leading-relaxed text-faint">
        Accent colors apply in light and dark mode across highlights, focus rings, and masked
        tokens. Selection is saved on this device.
      </p>
    </fieldset>
  );
}
