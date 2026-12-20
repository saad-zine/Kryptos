import type { ReactNode } from "react";
import type { EntityKind } from "@/lib/anonymize";
import type { DocumentEntity } from "@/lib/document-model";
import { labelForKind, labelForSource } from "@/lib/labels";
import {
  REVIEW_SOURCES,
  enabledCount,
  filterEntities,
  kindCounts,
  occurrenceEnabled,
  sourceCounts,
  sourceOfEntity,
  type ProjectedReview,
  type ReviewOverrides,
  type ReviewSource,
} from "@/lib/review";

export function ScoreBadge({ score }: { score: number }) {
  return (
    <span className="rounded-full bg-raised px-1.5 py-0.5 text-[10px] tabular-nums text-muted">
      {Math.round(score * 100)}%
    </span>
  );
}

export function KindBadge({ kind }: { kind: EntityKind }) {
  return (
    <span className="rounded-md border border-line bg-surface px-1.5 py-0.5 text-[10px] font-bold tracking-wide text-fg uppercase">
      {labelForKind(kind)}
    </span>
  );
}

export function SourceBadge({ source }: { source: ReviewSource }) {
  const tone =
    source === "rule"
      ? "border-lime/40 text-fg"
      : source === "model"
        ? "border-line text-muted"
        : source === "groq"
          ? "border-danger/50 text-danger"
          : "border-line text-muted";
  return (
    <span
      className={`rounded-md border bg-transparent px-1.5 py-0.5 text-[10px] font-bold tracking-wide uppercase ${tone}`}
    >
      {labelForSource(source)}
    </span>
  );
}

export function FilterChips({
  entities,
  kindFilter,
  onKindFilter,
  sourceFilter,
  onSourceFilter,
  query,
  onQuery,
  onBulk,
  onAll,
  onReset,
}: {
  entities: DocumentEntity[];
  kindFilter: EntityKind | "ALL";
  onKindFilter: (kind: EntityKind | "ALL") => void;
  sourceFilter: ReviewSource | "ALL";
  onSourceFilter: (source: ReviewSource | "ALL") => void;
  query: string;
  onQuery: (value: string) => void;
  onBulk: (enabled: boolean) => void;
  onAll: (enabled: boolean) => void;
  onReset: () => void;
}) {
  const kinds = kindCounts(entities);
  const sources = sourceCounts(entities);
  return (
    <div className="space-y-2 border-b border-line/60 px-4 py-3">
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label="Filter by entity kind"
      >
        <button
          type="button"
          aria-pressed={kindFilter === "ALL"}
          onClick={() => onKindFilter("ALL")}
          className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition-colors ${
            kindFilter === "ALL" ? "bg-fg text-ink" : "bg-raised text-muted hover:text-fg"
          }`}
        >
          All kinds
        </button>
        {kinds.map(({ kind, count }) => (
          <button
            key={kind}
            type="button"
            aria-pressed={kindFilter === kind}
            onClick={() => onKindFilter(kindFilter === kind ? "ALL" : kind)}
            className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition-colors ${
              kindFilter === kind ? "bg-fg text-ink" : "bg-raised text-muted hover:text-fg"
            }`}
          >
            {labelForKind(kind)} <span className="opacity-60">{count}</span>
          </button>
        ))}
      </div>
      <div
        className="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label="Filter by detection source"
      >
        <button
          type="button"
          aria-pressed={sourceFilter === "ALL"}
          onClick={() => onSourceFilter("ALL")}
          className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition-colors ${
            sourceFilter === "ALL" ? "bg-fg text-ink" : "bg-raised text-muted hover:text-fg"
          }`}
        >
          All sources
        </button>
        {REVIEW_SOURCES.filter((source) =>
          sources.some((item) => item.source === source),
        ).map((source) => {
          const count = sources.find((item) => item.source === source)?.count ?? 0;
          return (
            <button
              key={source}
              type="button"
              aria-pressed={sourceFilter === source}
              onClick={() => onSourceFilter(sourceFilter === source ? "ALL" : source)}
              className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition-colors ${
                sourceFilter === source ? "bg-fg text-ink" : "bg-raised text-muted hover:text-fg"
              }`}
            >
              {labelForSource(source)} <span className="opacity-60">{count}</span>
            </button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          type="search"
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          placeholder="Filter value, kind, source or token…"
          aria-label="Filter detections"
          className="min-w-40 flex-1 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-xs text-fg outline-none placeholder:text-faint focus:border-fg"
        />
        <button
          type="button"
          onClick={() => onBulk(true)}
          className="rounded-lg border border-line px-2.5 py-1.5 text-[11px] font-bold text-fg transition-colors hover:bg-raised"
        >
          Enable shown
        </button>
        <button
          type="button"
          onClick={() => onBulk(false)}
          className="rounded-lg border border-line px-2.5 py-1.5 text-[11px] font-bold text-fg transition-colors hover:bg-raised"
        >
          Disable shown
        </button>
        <button
          type="button"
          onClick={onReset}
          className="rounded-lg px-2.5 py-1.5 text-[11px] font-bold text-muted transition-colors hover:text-fg"
        >
          Reset
        </button>
        <span aria-hidden className="mx-0.5 h-4 w-px bg-line/70" />
        <button
          type="button"
          onClick={() => onAll(true)}
          className="rounded-lg border border-line px-2.5 py-1.5 text-[11px] font-bold text-fg transition-colors hover:bg-raised"
        >
          Show all
        </button>
        <button
          type="button"
          onClick={() => onAll(false)}
          className="rounded-lg border border-line px-2.5 py-1.5 text-[11px] font-bold text-fg transition-colors hover:bg-raised"
        >
          Hide all
        </button>
      </div>
    </div>
  );
}

export function ReviewPanel({
  review,
  entities,
  overrides,
  kindFilter,
  sourceFilter,
  onKindFilter,
  onSourceFilter,
  query,
  onQuery,
  onBulk,
  onAll,
  onReset,
  onToggleEntity,
  onToggleOccurrence,
  selectedOccurrenceId,
  onSelectOccurrence,
  activePage,
  onPageChange,
  showOriginals = false,
  busy = false,
  preview,
}: {
  review: ProjectedReview;
  entities: DocumentEntity[];
  overrides: ReviewOverrides;
  kindFilter: EntityKind | "ALL";
  sourceFilter: ReviewSource | "ALL";
  onKindFilter: (kind: EntityKind | "ALL") => void;
  onSourceFilter: (source: ReviewSource | "ALL") => void;
  query: string;
  onQuery: (value: string) => void;
  onBulk: (enabled: boolean) => void;
  onAll: (enabled: boolean) => void;
  onReset: () => void;
  onToggleEntity: (entity: DocumentEntity) => void;
  onToggleOccurrence: (entity: DocumentEntity, occurrenceId: string) => void;
  selectedOccurrenceId?: string | null;
  onSelectOccurrence?: (occurrenceId: string) => void;
  activePage: number;
  onPageChange: (index: number) => void;
  showOriginals?: boolean;
  busy?: boolean;
  /** Optional custom visual preview (e.g. the image canvas review). */
  preview?: ReactNode;
}) {
  const visible = filterEntities(entities, {
    kind: kindFilter,
    source: sourceFilter,
    query,
  });
  const activeReviewPage = review.pages[activePage] ?? review.pages[0];

  return (
    <section className="flex min-h-0 flex-col" aria-label="Review detections">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs tracking-wide text-faint uppercase">
        <span>Reviewed copy · leaves the machine</span>
        <span role="status" aria-live="polite" className="text-[11px] normal-case text-muted">
          {review.enabledValues} of {review.totalValues} values · {review.enabledOccurrences} of{" "}
          {review.totalOccurrences} occurrences hidden
        </span>
      </div>
      <FilterChips
        entities={entities}
        kindFilter={kindFilter}
        onKindFilter={onKindFilter}
        sourceFilter={sourceFilter}
        onSourceFilter={onSourceFilter}
        query={query}
        onQuery={onQuery}
        onBulk={onBulk}
        onAll={onAll}
        onReset={onReset}
      />
      {review.pages.length > 1 && !preview && (
        <div
          className="flex flex-wrap items-center gap-1.5 border-b border-line/60 px-4 py-2"
          role="tablist"
          aria-label="Review pages"
        >
          {review.pages.map((page) => (
            <button
              key={page.index}
              type="button"
              role="tab"
              aria-selected={page.index === activePage}
              onClick={() => onPageChange(page.index)}
              className={`rounded-full px-2.5 py-1 text-[11px] font-bold transition-colors ${
                page.index === activePage ? "bg-fg text-ink" : "bg-raised text-muted hover:text-fg"
              }`}
            >
              Page {page.index + 1}
            </button>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
        {preview && <div className="mb-4">{preview}</div>}
        {activeReviewPage && (
          <div className="mb-4 rounded-xl border border-line/60 bg-surface/40 p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[10px] font-bold tracking-wide text-faint uppercase">
              <span>
                Side-by-side
                {review.pages.length > 1 ? ` · page ${activeReviewPage.index + 1}` : ""}
              </span>
              {showOriginals && (
                <span
                  role="alert"
                  className="rounded-full bg-danger/10 px-2 py-0.5 text-[10px] normal-case text-danger"
                >
                  Originals shown — review only, export disabled
                </span>
              )}
            </div>
            <div className="grid gap-3 md:grid-cols-2">
              <div aria-label="Source with detected spans">
                <div className="mb-1 text-[10px] tracking-wide text-faint uppercase">Source</div>
                <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                  {activeReviewPage.sourceSegments.map((segment, index) =>
                    segment.type === "text" ? (
                      <span key={index}>{segment.text}</span>
                    ) : (
                      <button
                        key={`${segment.occurrenceId}-${index}`}
                        type="button"
                        aria-label={`Inspect ${segment.value} occurrence ${segment.index}`}
                        aria-pressed={selectedOccurrenceId === segment.occurrenceId}
                        onClick={() => onSelectOccurrence?.(segment.occurrenceId)}
                        title={`${labelForKind(segment.kind)} · ${labelForSource(segment.source)} · ${Math.round(segment.score * 100)}% · ${segment.token}`}
                        className={`mx-0.5 rounded px-1 text-fg underline decoration-dotted underline-offset-2 transition-colors ${
                          segment.enabled
                            ? "bg-lime/20 hover:bg-lime/35"
                            : "bg-raised line-through decoration-danger/70 hover:bg-raised/80"
                        } ${
                          selectedOccurrenceId === segment.occurrenceId ? "ring-1 ring-lime" : ""
                        }`}
                      >
                        {segment.value}
                      </button>
                    ),
                  )}
                </p>
              </div>
              <div aria-label="Reviewed anonymized output">
                <div className="mb-1 text-[10px] tracking-wide text-faint uppercase">
                  {showOriginals ? "Originals (review only)" : "Output"}
                </div>
                <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                  {activeReviewPage.outputSegments.map((segment, index) =>
                    segment.type === "text" ? (
                      <span key={index}>{segment.text}</span>
                    ) : (
                      <button
                        key={`${segment.occurrenceId}-${index}`}
                        type="button"
                        aria-label={`Inspect ${segment.token} occurrence ${segment.index}`}
                        aria-pressed={selectedOccurrenceId === segment.occurrenceId}
                        onClick={() => onSelectOccurrence?.(segment.occurrenceId)}
                        title={`${labelForKind(segment.kind)} · click to inspect ${segment.token}`}
                        className={`mx-0.5 rounded px-1 font-mono text-xs transition-colors ${
                          segment.enabled && !showOriginals
                            ? "bg-lime/25 text-fg hover:bg-lime/40"
                            : "text-muted hover:bg-raised"
                        } ${
                          selectedOccurrenceId === segment.occurrenceId ? "ring-1 ring-lime" : ""
                        }`}
                      >
                        {showOriginals ? segment.value : segment.display}
                      </button>
                    ),
                  )}
                </p>
              </div>
            </div>
          </div>
        )}
        <div className="mb-2 text-[10px] font-bold tracking-wide text-faint uppercase">
          Detections ({visible.length} of {entities.length})
        </div>
        {visible.length === 0 ? (
          <p className="rounded-xl border border-dashed border-line/70 px-4 py-6 text-center text-xs text-muted">
            {entities.length === 0
              ? "Run analysis to see detected values."
              : "No detection matches these filters."}
          </p>
        ) : (
          <ul className="space-y-2" aria-label="Detected values">
            {visible.map((entity) => {
              const count = enabledCount(entity, overrides);
              const enabled = count > 0;
              const source = sourceOfEntity(entity);
              const selected = entity.occurrences.some(
                (occurrence) => occurrence.id === selectedOccurrenceId,
              );
              return (
                <li
                  key={entity.id}
                  id={`hit-${entity.id}`}
                  aria-current={selected ? "true" : undefined}
                  className={`rounded-xl border px-3 py-2 transition-colors ${
                    selected ? "border-lime/60 bg-lime/5" : "border-line/60 bg-surface/40"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="checkbox"
                      checked={enabled}
                      disabled={busy}
                      aria-label={`Include ${entity.value}`}
                      onChange={() => onToggleEntity(entity)}
                      className="size-4 accent-lime"
                    />
                    <span
                      className={`min-w-0 flex-1 truncate font-mono text-xs text-fg ${
                        enabled ? "" : "text-muted line-through"
                      }`}
                    >
                      {entity.value}
                    </span>
                    <KindBadge kind={entity.kind} />
                    <SourceBadge source={source} />
                    <ScoreBadge score={entity.occurrences[0]?.score ?? 0} />
                    <code className="rounded bg-raised px-1.5 py-0.5 text-[11px] text-fg">
                      {entity.token}
                    </code>
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-[10px] tracking-wide text-faint uppercase">
                      Occurrences {count}/{entity.occurrences.length}
                    </span>
                    {entity.occurrences.map((occurrence, index) => {
                      const on = occurrenceEnabled(entity, occurrence, overrides);
                      return (
                        <button
                          key={occurrence.id}
                          type="button"
                          aria-pressed={on}
                          aria-label={`${on ? "Exclude" : "Include"} occurrence ${index + 1} of ${entity.value}`}
                          disabled={busy}
                          onClick={() => onToggleOccurrence(entity, occurrence.id)}
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold transition-colors disabled:opacity-50 ${
                            on
                              ? "bg-lime/20 text-fg hover:bg-lime/30"
                              : "bg-raised text-muted hover:text-fg"
                          } ${
                            selectedOccurrenceId === occurrence.id ? "ring-1 ring-lime" : ""
                          }`}
                        >
                          #{index + 1}
                          {occurrence.page > 0 ? ` p${occurrence.page + 1}` : ""}
                        </button>
                      );
                    })}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
