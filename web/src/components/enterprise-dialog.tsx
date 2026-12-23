import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { Building2, Check, Mail, X } from "lucide-react";
import { useEffect, useRef } from "react";

export const ENTERPRISE_CONTACT = "hello@kryptos.app";

const CONTACT_SUBJECT = "Kryptos for teams";
const CONTACT_BODY =
  "Hi Kryptos,\n\nWe'd like to talk about the enterprise plan (fully local app).\n\n";

export function EnterpriseDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const reduceMotion = useReducedMotion() ?? false;
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          role="dialog"
          aria-modal="true"
          aria-label="Kryptos for teams"
          initial={reduceMotion ? false : { opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
          onClick={onClose}
        >
          <motion.div
            initial={reduceMotion ? false : { opacity: 0, scale: 0.97, y: 6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: 6 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="w-full max-w-md overflow-hidden rounded-xl border border-line bg-surface shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 px-5 pt-5">
              <div>
                <span className="inline-flex items-center gap-1.5 rounded-full bg-raised px-2.5 py-0.5 text-[11px] font-bold text-muted">
                  <Building2 className="size-3" aria-hidden /> Enterprise
                </span>
                <h2 className="mt-2 text-lg font-bold tracking-tight text-fg">Kryptos for teams</h2>
              </div>
              <button
                ref={closeRef}
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="rounded-lg p-1.5 text-muted transition-colors hover:bg-raised hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>

            <p className="mt-3 px-5 text-[13px] leading-relaxed text-muted">
              The free plan is the online workspace: local detection, in-browser redaction and chat
              with your own key. The enterprise plan is a fully local app — detection, models and
              documents never leave your network.
            </p>

            <div className="mx-5 mt-4 space-y-2">
              <PlanLine label="Free" detail="online workspace · local detection · BYOK chat" />
              <PlanLine
                label="Enterprise"
                detail="fully local app · on-prem models · shared workspace · support"
              />
            </div>

            <div className="flex items-center justify-between gap-3 px-5 py-5">
              <a
                href={`mailto:${ENTERPRISE_CONTACT}?subject=${encodeURIComponent(CONTACT_SUBJECT)}`}
                className="text-[12px] text-muted transition-colors hover:text-fg"
              >
                {ENTERPRISE_CONTACT}
              </a>
              <a
                href={`mailto:${ENTERPRISE_CONTACT}?subject=${encodeURIComponent(
                  CONTACT_SUBJECT,
                )}&body=${encodeURIComponent(CONTACT_BODY)}`}
                className="inline-flex items-center gap-2 rounded-lg bg-lime px-4 py-2 text-xs font-bold text-ink transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lime"
              >
                <Mail className="size-3.5" aria-hidden />
                Talk to us
              </a>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function PlanLine({ label, detail }: { label: string; detail: string }) {
  return (
    <div className="flex items-center gap-2.5 rounded-lg border border-line/70 bg-surface/50 px-3 py-2.5">
      <Check className="size-3.5 shrink-0 text-lime" aria-hidden />
      <span className="text-[12px] text-fg">
        <span className="font-bold">{label}</span>
        <span className="text-muted"> · {detail}</span>
      </span>
    </div>
  );
}
