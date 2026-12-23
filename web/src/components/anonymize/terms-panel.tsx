import { BookOpen, Plus, RotateCcw, ShieldCheck, X } from "lucide-react";
import { useState, type FormEvent } from "react";
import { ENTITY_KINDS, type EntityKind } from "@/lib/anonymize";
import { CATEGORY_LABELS } from "@/lib/anonymize-decisions";
import type { SuppressedValue } from "@/lib/feedback";
import { GLOSSARY_MIN_LENGTH, type GlossaryEntry } from "@/lib/glossary";

type TermsPanelProps = {
  glossary: GlossaryEntry[];
  suppressed: SuppressedValue[];
  busy?: boolean;
  onAddTerm: (term: string, kind: EntityKind) => void;
  onRemoveTerm: (id: string) => void;
  onRestore: (value: string) => void;
  onClearSuppressed: () => void;
  onRedetect?: () => void;
};

/**
 * Local rules tab: custom glossary terms that always get masked plus the
 * values the reviewer kept in clear on previous scans. Everything stays in
 * this browser's local vault and is never sent to a provider.
 */
export function TermsPanel({
  glossary,
  suppressed,
  busy = false,
  onAddTerm,
  onRemoveTerm,
  onRestore,
  onClearSuppressed,
  onRedetect,
}: TermsPanelProps) {
  const [term, setTerm] = useState("");
  const [kind, setKind] = useState<EntityKind>("PERSON");
  const [error, setError] = useState("");

  function submit(event: FormEvent) {
    event.preventDefault();
    const clean = term.trim().replace(/\s+/g, " ");
    if (clean.length < GLOSSARY_MIN_LENGTH) {
      setError("Enter at least 2 characters.");
      return;
    }
    onAddTerm(clean, kind);
    setTerm("");
    setError("");
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="border-b border-line/60 px-4 pt-4 pb-3 md:px-5">
        <h2 className="text-[13px] font-bold text-fg">Local rules</h2>
        <p className="mt-0.5 text-[11px] leading-relaxed text-faint">
          Custom terms and kept values remembered on this device.
        </p>
      </header>

      <div className="nice-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-4 md:px-5">
        <section className="pt-3">
          <div className="flex items-center gap-2">
            <BookOpen className="size-3.5 shrink-0 text-muted" aria-hidden />
            <h3 className="text-[11px] font-bold tracking-wide text-muted uppercase">
              Always mask
            </h3>
            <span className="text-[10px] tabular-nums text-faint">{glossary.length}</span>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-faint">
            Names, aliases, codenames or client terms. They are matched before the
            model runs.
          </p>

          <form onSubmit={submit} className="mt-2.5 space-y-2">
            <div className="flex gap-1.5">
              <input
                value={term}
                onChange={(event) => {
                  setTerm(event.target.value);
                  if (error) setError("");
                }}
                maxLength={120}
                disabled={busy}
                placeholder="Add a name, alias or codename…"
                aria-label="Custom term to always mask"
                className="min-w-0 flex-1 rounded-lg border border-line/70 bg-surface/60 px-2.5 py-1.5 text-[12px] text-fg outline-none transition-colors placeholder:text-faint focus:border-muted disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={busy || term.trim().length < GLOSSARY_MIN_LENGTH}
                aria-label="Add custom term"
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-fg px-2.5 py-1.5 text-[11px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:opacity-30"
              >
                <Plus className="size-3" aria-hidden />
                Add
              </button>
            </div>
            <div className="flex items-center gap-2">
              <label htmlFor="glossary-kind" className="text-[11px] text-faint">
                Category
              </label>
              <select
                id="glossary-kind"
                value={kind}
                onChange={(event) => setKind(event.target.value as EntityKind)}
                disabled={busy}
                className="min-w-0 flex-1 rounded-lg border border-line/70 bg-surface/60 px-2 py-1 text-[11px] text-fg outline-none focus:border-muted disabled:opacity-50"
              >
                {ENTITY_KINDS.map((option) => (
                  <option key={option} value={option}>
                    {CATEGORY_LABELS[option]}
                  </option>
                ))}
              </select>
            </div>
            {error && (
              <p role="alert" className="text-[11px] text-danger">
                {error}
              </p>
            )}
          </form>

          {glossary.length > 0 ? (
            <ul className="mt-2.5 space-y-1">
              {glossary.map((entry) => (
                <li
                  key={entry.id}
                  className="flex items-center gap-2 rounded-lg bg-raised/40 px-2.5 py-1.5"
                >
                  <span
                    className="min-w-0 flex-1 truncate text-[12px] text-fg"
                    title={entry.term}
                  >
                    {entry.term}
                  </span>
                  <span className="shrink-0 rounded-full bg-raised px-2 py-0.5 text-[10px] text-muted">
                    {CATEGORY_LABELS[entry.kind]}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRemoveTerm(entry.id)}
                    disabled={busy}
                    aria-label={`Remove ${entry.term}`}
                    title="Remove term"
                    className="flex size-5 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:bg-bg hover:text-danger disabled:opacity-40"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2.5 rounded-lg border border-dashed border-line/60 px-3 py-2 text-[11px] text-faint">
              No custom terms yet.
            </p>
          )}

          {onRedetect && (
            <div className="mt-2.5 flex items-center justify-between gap-2">
              <span className="text-[10px] leading-relaxed text-faint">
                New terms apply on the next scan.
              </span>
              <button
                type="button"
                onClick={onRedetect}
                disabled={busy}
                className="shrink-0 rounded-full border border-line/70 px-2.5 py-1 text-[11px] text-muted transition-colors hover:border-muted hover:text-fg disabled:opacity-40"
              >
                Re-scan now
              </button>
            </div>
          )}
        </section>

        <section className="mt-5 border-t border-line/60 pt-3">
          <div className="flex items-center gap-2">
            <RotateCcw className="size-3.5 shrink-0 text-muted" aria-hidden />
            <h3 className="text-[11px] font-bold tracking-wide text-muted uppercase">
              Kept in clear
            </h3>
            <span className="text-[10px] tabular-nums text-faint">{suppressed.length}</span>
            {suppressed.length > 0 && (
              <button
                type="button"
                onClick={onClearSuppressed}
                disabled={busy}
                className="ms-auto text-[10px] text-faint transition-colors hover:text-danger disabled:opacity-40"
              >
                Clear all
              </button>
            )}
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-faint">
            Values you chose to keep are not flagged again on future scans in this
            browser.
          </p>
          {suppressed.length > 0 ? (
            <ul className="mt-2.5 space-y-1">
              {suppressed.map((entry) => (
                <li
                  key={entry.key}
                  className="flex items-center gap-2 rounded-lg bg-raised/40 px-2.5 py-1.5"
                >
                  <span
                    className="min-w-0 flex-1 truncate text-[12px] text-fg"
                    title={entry.value}
                  >
                    {entry.value}
                  </span>
                  <span className="shrink-0 rounded-full bg-raised px-2 py-0.5 text-[10px] text-muted">
                    {CATEGORY_LABELS[entry.kind]}
                  </span>
                  <button
                    type="button"
                    onClick={() => onRestore(entry.value)}
                    disabled={busy}
                    aria-label={`Detect ${entry.value} again`}
                    title="Flag this value again"
                    className="flex size-5 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:bg-bg hover:text-lime disabled:opacity-40"
                  >
                    <RotateCcw className="size-3" aria-hidden />
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2.5 rounded-lg border border-dashed border-line/60 px-3 py-2 text-[11px] text-faint">
              Nothing suppressed yet. Keeping a flagged value adds it here.
            </p>
          )}
        </section>

        <p className="mt-5 flex items-start gap-1.5 text-[10px] leading-relaxed text-faint">
          <ShieldCheck className="mt-0.5 size-3 shrink-0 text-lime" aria-hidden />
          Stored only in this browser. Never sent to any provider.
        </p>
      </div>
    </div>
  );
}
