import { Link } from "@tanstack/react-router";
import { Download, Lock, ShieldCheck, Sparkles, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef } from "react";
import { DownloadCta } from "@/components/download-buttons";
import { IS_DESKTOP } from "@/lib/desktop";
import { formatResetIn, kindLabel, type QuotaKind } from "@/lib/quota-core";
import { useQuotaStore } from "@/lib/quota-client";

function dots(remaining: number, limit: number) {
  return Array.from({ length: limit }, (_, index) => index < remaining);
}

/**
 * Inline free-tier indicator for the hosted web demo.
 * Hidden when the server has no hosted provider configured (local dev / BYOK
 * only deployments), or when the caller is using their own unlimited key.
 */
export function FreeTierBar({
  kind,
  byok = false,
  className = "",
}: {
  kind: QuotaKind;
  byok?: boolean;
  className?: string;
}) {
  const ready = useQuotaStore((s) => s.ready);
  const loading = useQuotaStore((s) => s.loading);
  const snapshot = useQuotaStore((s) => s.snapshot);
  const capabilities = useQuotaStore((s) => s.capabilities);
  const refresh = useQuotaStore((s) => s.refresh);
  const openLimit = useQuotaStore((s) => s.openLimit);

  const hosted = kind === "anonymize" ? capabilities.hostedDetect : capabilities.hostedChat;

  if (byok && kind === "chat") {
    return (
      <div
        className={`inline-flex items-center gap-2 rounded-full border border-line bg-surface/80 px-3 py-1.5 text-[11px] text-muted ${className}`}
      >
        <ShieldCheck className="size-3.5 text-lime" aria-hidden />
        Your own API key · unlimited
      </div>
    );
  }

  if (!ready && loading) {
    return (
      <div
        className={`inline-flex items-center gap-2 rounded-full border border-line bg-surface/60 px-3 py-1.5 text-[11px] text-faint ${className}`}
      >
        <span className="size-1.5 animate-pulse rounded-full bg-faint" aria-hidden />
        Checking free tier…
      </div>
    );
  }

  if (!hosted || !snapshot) return null;

  const bucket = snapshot[kind];
  const remaining = bucket.remaining;
  const exhausted = remaining <= 0;
  const label =
    kind === "anonymize"
      ? "Free anonymizations left today"
      : IS_DESKTOP
        ? "Free hosted chat left today"
        : "Free chat messages left today";

  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`}>
      <button
        type="button"
        onClick={() => {
          void refresh();
          if (exhausted) openLimit(kind, "device");
        }}
        title={`${remaining} of ${bucket.limit} free ${kindLabel(kind)} left today · resets in ${formatResetIn(snapshot.resetAt)}`}
        className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[11px] transition-colors ${
          exhausted
            ? "border-danger/40 bg-danger/10 text-danger hover:bg-danger/15"
            : "border-line bg-surface/80 text-muted hover:bg-raised/70 hover:text-fg"
        }`}
      >
        {exhausted ? (
          <Lock className="size-3.5 shrink-0" aria-hidden />
        ) : (
          <Sparkles className="size-3.5 shrink-0 text-lime" aria-hidden />
        )}
        <span className="font-medium text-fg">
          {exhausted ? "Free limit reached" : `${remaining}/${bucket.limit} free`}
        </span>
        <span className={exhausted ? "text-danger/90" : "text-muted"}>{label}</span>
        <span className="flex items-center gap-1" aria-hidden>
          {dots(remaining, bucket.limit).map((filled, index) => (
            <span
              key={index}
              className={`size-1.5 rounded-full ${filled ? "bg-lime" : "bg-line"}`}
            />
          ))}
        </span>
      </button>
      {exhausted && !IS_DESKTOP && (
        <Link
          to="/download"
          className="inline-flex items-center gap-1.5 rounded-full bg-lime px-3 py-1.5 text-[11px] font-semibold text-ink transition-opacity hover:opacity-90"
        >
          <Download className="size-3.5" aria-hidden />
          Get Kryptos Local
        </Link>
      )}
      {exhausted && IS_DESKTOP && (
        <Link
          to="/settings"
          className="inline-flex items-center gap-1.5 rounded-full bg-lime px-3 py-1.5 text-[11px] font-semibold text-ink transition-opacity hover:opacity-90"
        >
          <Sparkles className="size-3.5" aria-hidden />
          Go unlimited
        </Link>
      )}
    </div>
  );
}

/** Small header chip used in the chat top bar. */
export function FreeQuotaChip({ kind }: { kind: QuotaKind }) {
  const snapshot = useQuotaStore((s) => s.snapshot);
  const capabilities = useQuotaStore((s) => s.capabilities);
  const openLimit = useQuotaStore((s) => s.openLimit);
  const hosted = kind === "anonymize" ? capabilities.hostedDetect : capabilities.hostedChat;
  if (!hosted || !snapshot) return null;
  const bucket = snapshot[kind];
  const exhausted = bucket.remaining <= 0;
  return (
    <button
      type="button"
      onClick={() => openLimit(kind, "device")}
      title={`Resets in ${formatResetIn(snapshot.resetAt)} · ${
        IS_DESKTOP ? "Add your own API key for unlimited chat" : "Kryptos Local removes the limit"
      }`}
      className={`hidden items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors sm:inline-flex ${
        exhausted
          ? "border-danger/40 bg-danger/10 text-danger"
          : "border-line bg-surface/70 text-muted hover:text-fg"
      }`}
    >
      {exhausted ? (
        <Lock className="size-3" aria-hidden />
      ) : (
        <Sparkles className="size-3 text-lime" aria-hidden />
      )}
      {bucket.remaining}/{bucket.limit} free
    </button>
  );
}

/**
 * Global "free limit reached" dialog. Mounted once by the shell; opened by the
 * quota client when a hosted run is refused or the user clicks a counter.
 */
export function FreeLimitDialog() {
  const modal = useQuotaStore((s) => s.modal);
  const snapshot = useQuotaStore((s) => s.snapshot);
  const closeLimit = useQuotaStore((s) => s.closeLimit);
  const reduceMotion = useReducedMotion() ?? false;
  const closeRef = useRef<HTMLButtonElement>(null);
  const open = Boolean(modal);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeLimit();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, closeLimit]);

  const kind = modal?.kind ?? "anonymize";
  const reason = modal?.reason ?? "device";
  const title =
    reason === "unavailable"
      ? "Free runs are temporarily unavailable"
      : reason === "ip"
        ? "Free limit reached for your network"
        : `You've used today's free ${kindLabel(kind)}`;
  const resetIn = snapshot ? formatResetIn(snapshot.resetAt) : "";

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="Free daily limit reached"
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={closeLimit}
        >
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, scale: 0.97, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={reduceMotion ? undefined : { opacity: 0, scale: 0.97, y: 8 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="w-full max-w-md overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-4 border-b border-line/70 px-5 pb-4 pt-5">
              <div className="flex items-center gap-3">
                <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-line bg-bg">
                  <Lock className="size-4.5 text-lime" aria-hidden />
                </div>
                <div>
                  <h2 className="text-[15px] font-semibold tracking-tight text-fg">{title}</h2>
                  <p className="mt-0.5 text-xs text-muted">
                    {IS_DESKTOP
                      ? "The free hosted tier is limited to keep it free."
                      : "The web demo is limited to keep it free."}
                    {resetIn ? ` Counters reset in ${resetIn}.` : ""}
                  </p>
                </div>
              </div>
              <button
                ref={closeRef}
                type="button"
                aria-label="Close"
                onClick={closeLimit}
                className="rounded-lg p-1.5 text-faint transition-colors hover:bg-raised hover:text-fg"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>

            <div className="space-y-4 px-5 py-5">
              {snapshot && (
                <div className={`grid gap-2.5 ${IS_DESKTOP ? "grid-cols-1" : "grid-cols-2"}`}>
                  {(IS_DESKTOP ? (["chat"] as const) : (["anonymize", "chat"] as const)).map((item) => {
                    const bucket = snapshot[item];
                    return (
                      <div
                        key={item}
                        className="rounded-xl border border-line/80 bg-bg/60 px-3.5 py-3"
                      >
                        <div className="text-[11px] uppercase tracking-wide text-faint">
                          {item === "anonymize" ? "Anonymize" : "Chat"}
                        </div>
                        <div className="mt-1 flex items-baseline gap-1.5">
                          <span
                            className={`text-xl font-semibold ${bucket.remaining <= 0 ? "text-danger" : "text-fg"}`}
                          >
                            {bucket.remaining}
                          </span>
                          <span className="text-xs text-muted">of {bucket.limit} left today</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {IS_DESKTOP ? (
                <div className="rounded-xl border border-line/80 bg-bg/60 p-4">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-fg">
                    <Sparkles className="size-4 text-lime" aria-hidden />
                    Unlimited chat with your own key or local model
                  </h3>
                  <p className="mt-2 text-xs leading-relaxed text-muted">
                    Anonymization and redaction stay unlimited on this computer. Add your own API
                    key or connect an OpenAI-compatible local model in Settings for unlimited chat.
                  </p>
                  <div className="mt-4">
                    <Link
                      to="/settings"
                      onClick={closeLimit}
                      className="inline-flex items-center gap-1.5 rounded-full bg-lime px-3.5 py-2 text-xs font-semibold text-ink transition-opacity hover:opacity-90"
                    >
                      Open Settings
                    </Link>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-line/80 bg-bg/60 p-4">
                  <h3 className="flex items-center gap-2 text-sm font-semibold text-fg">
                    <Download className="size-4 text-lime" aria-hidden />
                    Kryptos Local — unlimited, on your machine
                  </h3>
                  <p className="mt-2 text-xs leading-relaxed text-muted">
                    Same app, no daily limit and no account. The fine-tuned detector runs locally on{" "}
                    <span className="font-mono text-fg/80">127.0.0.1</span>; bring your own model key
                    or connect a local model.
                  </p>
                  <div className="mt-4">
                    <DownloadCta />
                  </div>
                </div>
              )}

              <p className="text-center text-[11px] text-faint">
                {IS_DESKTOP ? (
                  <>
                    Free hosted chat is 3 messages per UTC day. Add your own API key in{" "}
                    <Link
                      to="/settings"
                      onClick={closeLimit}
                      className="text-muted underline decoration-line underline-offset-2 hover:text-fg"
                    >
                      Settings
                    </Link>{" "}
                    for unlimited chat.
                  </>
                ) : (
                  <>
                    Prefer to stay in the browser? Add your own API key in{" "}
                    <Link
                      to="/settings"
                      onClick={closeLimit}
                      className="text-muted underline decoration-line underline-offset-2 hover:text-fg"
                    >
                      Settings
                    </Link>{" "}
                    — bring-your-own-key chat stays unlimited.
                  </>
                )}
              </p>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
