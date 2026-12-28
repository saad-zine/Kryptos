import { Loader2, ShieldCheck, Zap } from "lucide-react";
import { Popover, PopoverPortal, PopoverPositioner, PopoverPopup, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { IS_DESKTOP } from "@/lib/desktop";
import { configuredGroq, GROQ_MODELS } from "@/lib/detect";
import { useVault } from "@/lib/store";

/**
 * Groq detector, collapsed into a small trigger chip. The full controls
 * (key, model, switch) open in a popover next to the trigger.
 */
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
  const only = useVault((s) => s.anonymizeGroqOnly);
  const setApiKey = useVault((s) => s.setAnonymizeGroqKey);
  const setModel = useVault((s) => s.setAnonymizeGroqModel);
  const setEnabled = useVault((s) => s.setAnonymizeGroqEnabled);
  const setOnly = useVault((s) => s.setAnonymizeGroqOnly);

  const ready = configuredGroq(enabled, apiKey, model) !== null;

  return (
    <Popover open={open} onOpenChange={() => onToggleOpen()}>
      <PopoverTrigger
        className="w-full items-center gap-2 rounded-lg px-2 py-2 text-[12px] text-muted hover:bg-raised/50 hover:text-fg data-[open=true]:bg-raised/50 data-[open=true]:text-fg"
        ariaExpanded={open}
      >
        <Zap className="size-3.5 shrink-0" aria-hidden />
        <span className="font-bold text-fg">Groq</span>
        <span className="truncate text-faint">
          {enabled ? (ready ? `${only ? "pure · " : ""}${model}` : "add a key") : "optional"}
        </span>
        <span
          aria-hidden
          className={`ml-auto size-1.5 shrink-0 rounded-full ${
            enabled ? (ready ? "bg-lime" : "bg-faint") : "bg-faint/50"
          }`}
        />
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverPositioner side="bottom" align="start">
          <PopoverPopup className="w-80 p-2" role="dialog" aria-label="Groq detector">
            <div className="space-y-3 p-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-fg">
                  <Zap className="size-3.5 text-faint" aria-hidden />
                  Groq detector
                </span>
                <span className="truncate text-[11px] text-faint">
                  {enabled ? (ready ? (only ? `pure LLM · ${model}` : model) : "add a key") : "off"}
                </span>
              </div>

              <label className="block">
                <span className="text-[11px] text-muted">API key</span>
                <input
                  type="password"
                  value={apiKey}
                  autoComplete="off"
                  onChange={(event) => setApiKey(event.target.value)}
                  placeholder="gsk_…"
                  className="mt-1 w-full rounded-lg border border-line bg-bg/60 px-2.5 py-1.5 text-[12px] text-fg outline-none placeholder:text-faint/70 focus:border-muted"
                />
              </label>

              <div className="flex items-end gap-2">
                <label className="block min-w-0 flex-1">
                  <span className="text-[11px] text-muted">Model</span>
                  <input
                    value={model}
                    list="groq-detector-models"
                    onChange={(event) => setModel(event.target.value)}
                    placeholder="llama-3.3-70b-versatile"
                    className="mt-1 w-full rounded-lg border border-line bg-bg/60 px-2.5 py-1.5 text-[12px] text-fg outline-none placeholder:text-faint/70 focus:border-muted"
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
                  title="Fetch models from Groq"
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-line px-2.5 py-2 text-[11px] font-medium text-muted transition-colors hover:border-muted hover:text-fg disabled:opacity-40"
                >
                  <Loader2 className={`size-3 ${fetching ? "animate-spin" : "opacity-0"}`} aria-hidden />
                  {fetching ? "Fetching" : "Fetch"}
                </button>
              </div>

              {error && <p className="text-[11px] text-danger">{error}</p>}

              <div className="flex items-center justify-between gap-3 border-t border-line/60 pt-3">
                <span className="text-[12px] text-muted">Use Groq for detection</span>
                <Switch
                  checked={enabled}
                  onCheckedChange={(value: boolean) => {
                    setEnabled(value);
                    if (!value) setOnly(false);
                  }}
                  label="Use Groq for detection"
                />
              </div>

              {enabled && (
                <div className="flex items-start justify-between gap-3">
                  <span className="flex flex-col">
                    <span className="text-[12px] text-muted">Pure LLM mode</span>
                    <span className="text-[10.5px] leading-snug text-faint">
                      Groq only — no local model, regex rules or glossary
                    </span>
                  </span>
                  <Switch checked={only} onCheckedChange={setOnly} label="Pure LLM mode" />
                </div>
              )}

              <p className="text-[10.5px] leading-relaxed text-faint">
                {IS_DESKTOP
                  ? "No key? Kryptos Local runs the fine-tuned detector on your machine with no limit. Add a Groq key above to use Groq for detection too."
                  : "No key? The web demo includes 3 free anonymizations a day using the hosted detector. Kryptos Local runs the fine-tuned model on your machine with no limit."}
              </p>
              <p className="flex items-center gap-1.5 text-[10.5px] text-faint">
                <ShieldCheck className="size-3 shrink-0" aria-hidden />
                {IS_DESKTOP
                  ? "Detection only · key stays on this computer"
                  : "Detection only · key stays in this browser"}
              </p>
            </div>
          </PopoverPopup>
        </PopoverPositioner>
      </PopoverPortal>
    </Popover>
  );
}
