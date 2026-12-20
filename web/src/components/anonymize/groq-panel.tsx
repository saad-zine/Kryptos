import { ChevronDown, Loader2 } from "lucide-react";
import { configuredGroq, GROQ_MODELS } from "@/lib/detect";
import { useVault } from "@/lib/store";

export function GroqPanel({
  open,
  onToggleOpen,
  models,
  fetching,
  error,
  onFetchModels,
}: {
  open: boolean;
  onToggleOpen: () => void;
  models: string[];
  fetching: boolean;
  error: string;
  onFetchModels: () => void;
}) {
  const apiKey = useVault((s) => s.anonymizeGroqKey);
  const model = useVault((s) => s.anonymizeGroqModel);
  const enabled = useVault((s) => s.anonymizeGroqEnabled);
  const setApiKey = useVault((s) => s.setAnonymizeGroqKey);
  const setModel = useVault((s) => s.setAnonymizeGroqModel);
  const setEnabled = useVault((s) => s.setAnonymizeGroqEnabled);

  const ready = configuredGroq(enabled, apiKey, model) !== null;
  const status = enabled ? (ready ? `on · ${model}` : "add a key") : "optional · faster detection";

  return (
    <div className="rounded-xl border border-line/70 bg-surface/40">
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 px-3 py-2 text-left"
      >
        <span className={`inline-block size-1.5 rounded-full ${ready ? "bg-lime" : "bg-faint"}`} />
        <span className="text-[12px] font-bold text-fg">Groq detector</span>
        <span className="min-w-0 truncate text-[11px] text-faint">{status}</span>
        <ChevronDown
          className={`ms-auto size-3.5 shrink-0 text-muted transition-transform ${open ? "rotate-180" : ""}`}
        />
      </button>

      {open && (
        <div className="space-y-3 border-t border-line/60 px-3 py-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="min-w-56 flex-[2] text-[10px] tracking-wide text-faint uppercase">
              Groq API key
              <input
                type="password"
                value={apiKey}
                autoComplete="off"
                onChange={(event) => setApiKey(event.target.value)}
                placeholder="gsk_…"
                className="mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-fg outline-none focus:border-fg"
              />
            </label>
            <label className="min-w-48 flex-[2] text-[10px] tracking-wide text-faint uppercase">
              Model
              <input
                value={model}
                list="groq-detector-models"
                onChange={(event) => setModel(event.target.value)}
                placeholder="llama-3.3-70b-versatile"
                className="mt-1 w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm text-fg outline-none focus:border-fg"
              />
              <datalist id="groq-detector-models">
                {[...new Set([...models, ...GROQ_MODELS])].map((id) => (
                  <option key={id} value={id} />
                ))}
              </datalist>
            </label>
            <button
              type="button"
              onClick={onFetchModels}
              disabled={fetching || apiKey.trim().length < 8}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-2 text-[11px] font-medium text-fg hover:bg-raised disabled:opacity-50"
            >
              {fetching && <Loader2 className="size-3 animate-spin" />}
              {fetching ? "Fetching…" : "Fetch models"}
            </button>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              onClick={() => setEnabled(!enabled)}
              className={`rounded-lg px-3 py-2 text-[12px] font-bold transition-colors ${
                enabled ? "bg-lime text-ink" : "border border-line text-fg hover:bg-raised"
              }`}
            >
              {enabled ? "Groq on" : "Use Groq"}
            </button>
          </div>

          {error && <p className="text-[11px] text-danger">{error}</p>}
          {enabled && !ready && (
            <p className="text-[11px] text-amber-400">
              Paste a Groq API key (and a model) to start detecting with Groq.
            </p>
          )}

          <p className="text-[11px] leading-relaxed text-faint">
            Groq finds the sensitive spans, then Kryptos replaces them locally with tokens. The
            source text is sent to Groq through the app's relay for this detection step; the
            anonymized copy is what leaves for your chat model. The key is stored in this browser.
            Documents over 24k characters stay on the local model.
          </p>
        </div>
      )}
    </div>
  );
}
