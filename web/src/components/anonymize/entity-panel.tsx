import {
  AlertTriangle,
  AtSign,
  Building2,
  Calendar,
  Check,
  ChevronDown,
  CircleDollarSign,
  CreditCard,
  Fingerprint,
  Globe,
  Hash,
  Landmark,
  MapPin,
  Package,
  Phone,
  RotateCcw,
  Search,
  ShieldCheck,
  User,
  X,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Popover, PopoverPortal, PopoverPositioner, PopoverPopup, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { ENTITY_KINDS, type EntityKind } from "@/lib/anonymize";
import {
  CATEGORY_LABELS,
  decisionFor,
  effectiveKind,
  isRedacted,
  replacementFor,
  type DecisionMap,
} from "@/lib/anonymize-decisions";
import type { ResidualFinding } from "@/lib/residual-risk";

export type ReviewEntity = {
  token: string;
  kind: EntityKind;
  value: string;
  occurrences: number;
  pages?: number[];
  source?: string;
  score?: number;
};

type EntityPanelProps = {
  entities: ReviewEntity[];
  decisions: DecisionMap;
  activeToken: string | null;
  /** Patterns still in clear after review, from the residual-risk heuristic. */
  residual?: ResidualFinding[];
  busy?: boolean;
  onSelect: (token: string | null) => void;
  onToggle: (token: string, redact: boolean) => void;
  onRename: (token: string, replacement: string) => void;
  onReclassify: (token: string, kind: EntityKind) => void;
  onToggleCategory: (kind: EntityKind, redact: boolean) => void;
  onReset: () => void;
};

const KIND_ICONS: Record<EntityKind, LucideIcon> = {
  PERSON: User,
  ORG: Building2,
  EMAIL: AtSign,
  PHONE: Phone,
  SSN: Hash,
  ID: Fingerprint,
  BANK: Landmark,
  CARD: CreditCard,
  IP: Globe,
  IBAN: Landmark,
  MONEY: CircleDollarSign,
  DATE: Calendar,
  ADDRESS: MapPin,
};

export function EntityPanel({
  entities,
  decisions,
  activeToken,
  residual = [],
  busy = false,
  onSelect,
  onToggle,
  onRename,
  onReclassify,
  onToggleCategory,
  onReset,
}: EntityPanelProps) {
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const searchRef = useRef<HTMLInputElement>(null);

  const hiddenCount = entities.filter((entity) => isRedacted(decisions, entity.token)).length;
  const keptCount = entities.length - hiddenCount;
  const dirty = Object.keys(decisions).length > 0;
  const filtering = query.trim().length > 0;

  const categoryStats = useMemo(() => {
    const stats = new Map<EntityKind, { total: number; redacted: number }>();
    for (const entity of entities) {
      const kind = effectiveKind(entity.kind, decisions, entity.token);
      const stat = stats.get(kind) ?? { total: 0, redacted: 0 };
      stat.total += 1;
      if (isRedacted(decisions, entity.token)) stat.redacted += 1;
      stats.set(kind, stat);
    }
    return stats;
  }, [entities, decisions]);

  const groups = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const visible = needle
      ? entities.filter((entity) => {
          const decision = decisionFor(decisions, entity.token);
          const label = replacementFor(entity, decision);
          const category = CATEGORY_LABELS[effectiveKind(entity.kind, decisions, entity.token)];
          return (
            entity.value.toLowerCase().includes(needle) ||
            entity.token.toLowerCase().includes(needle) ||
            label.toLowerCase().includes(needle) ||
            category.toLowerCase().includes(needle)
          );
        })
      : entities;
    return ENTITY_KINDS.map((kind) => ({
      kind,
      items: visible.filter(
        (entity) => effectiveKind(entity.kind, decisions, entity.token) === kind,
      ),
    })).filter((group) => group.items.length > 0);
  }, [entities, decisions, query]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="border-b border-line/60 px-4 pt-4 pb-3 md:px-5">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-[13px] font-bold text-fg">Review</h2>
            <p className="mt-0.5 text-[11px] text-faint">
              <span className="text-muted">{hiddenCount}</span> hidden ·{" "}
              <span className="text-muted">{keptCount}</span> kept
            </p>
          </div>
          <button
            type="button"
            onClick={onReset}
            disabled={!dirty || busy}
            aria-label="Reset review choices"
            title="Reset"
            className="flex size-7 items-center justify-center rounded-full text-faint transition-colors hover:bg-raised hover:text-fg disabled:opacity-30"
          >
            <RotateCcw className="size-3.5" aria-hidden />
          </button>
        </div>

        {entities.length > 4 && (
          <div className="relative mt-3">
            <Search
              className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint"
              aria-hidden
            />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Find a value…"
              aria-label="Filter detected values"
              className="w-full rounded-lg border border-line/70 bg-surface/60 py-1.5 pr-8 pl-8 text-[12px] text-fg outline-none transition-colors placeholder:text-faint focus:border-muted"
            />
            {filtering && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
                aria-label="Clear filter"
                className="absolute top-1/2 right-2 flex size-4 -translate-y-1/2 items-center justify-center rounded-full text-faint hover:bg-raised hover:text-fg"
              >
                <X className="size-3" aria-hidden />
              </button>
            )}
          </div>
        )}
      </header>

      {entities.length === 0 && residual.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
          <span className="flex size-10 items-center justify-center rounded-full bg-raised/60">
            <ShieldCheck className="size-4.5 text-faint" aria-hidden />
          </span>
          <p className="mt-3 text-[13px] text-muted">Nothing sensitive found</p>
        </div>
      ) : (
        <div className="nice-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          {residual.length > 0 && <ResidualRiskList findings={residual} />}
          {groups.length === 0 ? (
            residual.length === 0 ? (
              <p className="px-5 py-6 text-center text-[12px] text-faint">No matches</p>
            ) : null
          ) : (
            groups.map((group) => {
              const KindIcon = KIND_ICONS[group.kind] ?? Package;
              const stat = categoryStats.get(group.kind) ?? {
                total: group.items.length,
                redacted: 0,
              };
              const allRedacted = stat.total > 0 && stat.redacted === stat.total;
              const showAll =
                filtering ||
                expanded[group.kind] ||
                group.items.length <= 8 ||
                group.items.some((entity) => entity.token === activeToken);
              const shown = showAll ? group.items : group.items.slice(0, 6);
              return (
                <section key={group.kind} className="mt-3 first:mt-2.5">
                  <div className="flex items-center gap-2 px-1.5 py-1.5">
                    <KindIcon className="size-3.5 shrink-0 text-faint" aria-hidden />
                    <span className="truncate text-[11px] font-bold tracking-wide text-muted uppercase">
                      {CATEGORY_LABELS[group.kind]}
                    </span>
                    <span className="text-[10px] tabular-nums text-faint">
                      {filtering ? `${group.items.length}/${stat.total}` : stat.total}
                    </span>
                    <Switch
                      checked={allRedacted}
                      onCheckedChange={(checked) => onToggleCategory(group.kind, checked)}
                      label={`Hide all ${CATEGORY_LABELS[group.kind]}`}
                      disabled={busy || stat.total === 0}
                      className="ml-auto"
                    />
                  </div>
                  <ul className="space-y-1">
                    {shown.map((entity) => (
                      <EntityCard
                        key={entity.token}
                        entity={entity}
                        decisions={decisions}
                        active={activeToken === entity.token}
                        busy={busy}
                        onSelect={onSelect}
                        onToggle={onToggle}
                        onRename={onRename}
                        onReclassify={onReclassify}
                      />
                    ))}
                  </ul>
                  {!showAll && (
                    <button
                      type="button"
                      onClick={() => setExpanded((current) => ({ ...current, [group.kind]: true }))}
                      className="mt-1 flex w-full items-center justify-center gap-1 rounded-lg py-1 text-[11px] text-faint transition-colors hover:bg-raised/40 hover:text-muted"
                    >
                      Show all {group.items.length}
                      <ChevronDown className="size-3" aria-hidden />
                    </button>
                  )}
                </section>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

/** Heuristic checks for identifiers that may still be in clear after review. */
function ResidualRiskList({ findings }: { findings: ResidualFinding[] }) {
  return (
    <section
      aria-label="Residual risk checks"
      className="mx-0.5 mt-2 mb-3 rounded-lg border border-amber-400/30 bg-amber-400/10 px-2.5 py-2"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-400" aria-hidden />
        <div className="min-w-0">
          <p className="text-[11px] font-bold text-amber-400">
            {findings.length} {findings.length === 1 ? "item" : "items"} to double-check
          </p>
          <p className="mt-0.5 text-[10px] leading-relaxed text-muted">
            Patterns still in clear after review. Heuristic — check the context yourself.
          </p>
        </div>
      </div>
      <ul className="mt-2 space-y-1">
        {findings.map((finding) => (
          <li
            key={`${finding.category}-${finding.index}`}
            className="rounded-md bg-bg/40 px-2 py-1.5"
          >
            <div className="flex items-center gap-1.5">
              <span className="rounded bg-amber-400/15 px-1.5 py-0.5 text-[9px] font-bold tracking-wide text-amber-400 uppercase">
                {finding.label}
              </span>
              <span
                className={cn(
                  "text-[9px] font-semibold uppercase",
                  finding.severity === "high" ? "text-danger" : "text-muted",
                )}
              >
                {finding.severity}
              </span>
            </div>
            <p className="mt-1 font-mono text-[11px] break-all text-fg">{finding.value}</p>
            <p className="mt-0.5 text-[10px] leading-relaxed text-faint">{finding.reason}</p>
          </li>
        ))}
      </ul>
    </section>
  );
}

function EntityCard({
  entity,
  decisions,
  active,
  busy,
  onSelect,
  onToggle,
  onRename,
  onReclassify,
}: {
  entity: ReviewEntity;
  decisions: DecisionMap;
  active: boolean;
  busy: boolean;
  onSelect: (token: string | null) => void;
  onToggle: (token: string, redact: boolean) => void;
  onRename: (token: string, replacement: string) => void;
  onReclassify: (token: string, kind: EntityKind) => void;
}) {
  const decision = decisionFor(decisions, entity.token);
  const redacted = decision.redact !== false;
  const kind = decision.kind ?? entity.kind;
  const KindIcon = KIND_ICONS[kind] ?? Package;
  const [categoryOpen, setCategoryOpen] = useState(false);

  return (
    <li
      onClick={() => onSelect(active ? null : entity.token)}
      aria-selected={active}
      className={cn(
        "group cursor-pointer rounded-lg border px-2.5 py-2 transition-colors",
        active ? "border-line bg-raised/50" : "border-transparent hover:bg-raised/40",
      )}
    >
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          role="checkbox"
          aria-checked={redacted}
          aria-label={`${redacted ? "Hide" : "Keep"} ${entity.value}`}
          title={redacted ? "Hidden" : "Kept"}
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            onToggle(entity.token, !redacted);
          }}
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors disabled:opacity-50",
            redacted
              ? "border-lime bg-lime text-ink"
              : "border-line bg-transparent text-transparent hover:border-muted",
          )}
        >
          <Check className="size-3" strokeWidth={3} aria-hidden />
        </button>
        <span className="min-w-0 flex-1 truncate text-[13px] text-fg" title={entity.value}>
          {entity.value || "—"}
        </span>
        <span className="shrink-0 text-[10px] tabular-nums text-faint">
          {entity.occurrences}×
        </span>
        <Popover open={categoryOpen} onOpenChange={setCategoryOpen}>
          <PopoverTrigger
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-raised hover:text-fg data-[open=true]:bg-raised data-[open=true]:text-fg"
            ariaLabel={`Category for ${entity.value}`}
            title="Change category"
            onClick={(event) => event.stopPropagation()}
          >
            <KindIcon className="size-3.5" aria-hidden />
          </PopoverTrigger>
          <PopoverPortal>
            <PopoverPositioner side="top" align="end" className="[data-category-popover=true]">
              <PopoverPopup className="w-44 p-1" data-category-popover="true">
                <div className="px-2 py-1 text-[10px] tracking-wide text-faint uppercase">
                  Category
                </div>
                {ENTITY_KINDS.map((option) => {
                  const OptionIcon = KIND_ICONS[option] ?? Package;
                  const selected = option === kind;
                  return (
                    <button
                      key={option}
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onReclassify(entity.token, option);
                        setCategoryOpen(false);
                      }}
                      className={cn(
                        "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors",
                        selected ? "bg-raised/70 text-fg" : "text-muted hover:bg-raised/50 hover:text-fg",
                      )}
                    >
                      <OptionIcon className="size-3.5 shrink-0" aria-hidden />
                      <span className="min-w-0 flex-1 truncate">{CATEGORY_LABELS[option]}</span>
                      {selected && <Check className="size-3 shrink-0 text-lime" aria-hidden />}
                    </button>
                  );
                })}
              </PopoverPopup>
            </PopoverPositioner>
          </PopoverPortal>
        </Popover>
      </div>
      {redacted && (
        <div className="mt-1 flex items-center gap-2 pl-[26px]" onClick={(event) => event.stopPropagation()}>
          <input
            value={decision.replacement ?? ""}
            maxLength={48}
            disabled={busy}
            placeholder={entity.token}
            aria-label={`Replacement label for ${entity.value}`}
            onChange={(event) => onRename(entity.token, event.target.value)}
            className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-lime outline-none placeholder:text-faint/70 disabled:opacity-50"
          />
        </div>
      )}
    </li>
  );
}
