import { createFileRoute } from "@tanstack/react-router";
import { FileCheck2, ScanFace, Bot, ShieldCheck, type LucideIcon } from "lucide-react";
import { DocumentInspector } from "@/components/docs/document-inspector";
import { IS_DESKTOP } from "@/lib/desktop";
import { PatientDocument } from "@/components/docs/sample-document";

export const Route = createFileRoute("/docs")({
  component: () => <div className="nice-scroll h-full min-h-0 overflow-y-auto"><HowItWorks /></div>,
});

/**
 * Calm, neutral explainer: what Kryptos does and where the protected content
 * goes. Embedded in Settings and also reachable standalone at /docs.
 */
export function HowItWorks() {
  return (
    <div className="mx-auto max-w-3xl">
      <p className="text-[15px] leading-relaxed text-muted">
        Personal notes, documents and photos carry details that other people and AI services
        rarely need. Kryptos keeps the context and replaces the details before they leave your
        hands.
      </p>
      <p className="mt-3 text-[13px] leading-relaxed text-muted">
        {IS_DESKTOP ? (
          <>
            Kryptos Local runs everything on this machine: the fine-tuned detector, OCR, face
            cover and masking. There is no account and no daily limit. Add your own AI provider
            key in Settings (or point it at a local model) when you want to chat.
          </>
        ) : (
          <>
            On this hosted demo you get 3 anonymizations and 3 chat messages per day. Masking runs
            in your browser, and the free hosted detector uses a server-side model for the first
            pages of a document. Install <span className="text-fg">Kryptos Local</span> to run the
            fine-tuned detector on your own machine with no daily limit.
          </>
        )}
      </p>

      <div className="mt-6 grid gap-4 sm:grid-cols-2">
        <figure>
          <figcaption className="mb-2 flex items-baseline gap-2 text-xs">
            <span className="font-medium text-fg">Before</span>
            <span className="text-faint">Original note</span>
          </figcaption>
          <div className="relative h-[300px] rounded-lg border border-line/70 bg-[#fffdf4] text-[#273026]">
            <PatientDocument revealed />
          </div>
        </figure>

        <figure>
          <figcaption className="mb-2 flex items-baseline gap-2 text-xs">
            <span className="font-medium text-fg">After</span>
            <span className="text-faint">Anonymized · hover to compare</span>
          </figcaption>
          <DocumentInspector />
        </figure>
      </div>

      <div className="mt-6 overflow-hidden rounded-xl border border-line/70 bg-surface/40">
        <div className="flex items-start gap-3 border-b border-line/60 px-4 py-3.5">
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-raised text-fg">
            <ShieldCheck className="size-4" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-[13px] font-bold text-fg">Protected before it leaves</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">
              {IS_DESKTOP
                ? "Redaction, face cover and chat masking run on this machine. Only the anonymized text you choose to send reaches your AI provider."
                : "Redaction, face cover and chat masking run in your browser. Kryptos Local runs the full detector on your machine; the web demo also offers a capped free hosted detector."}
            </p>
          </div>
        </div>
        <div className="grid gap-0 sm:grid-cols-3">
          <Step icon={FileCheck2} label="Anonymized documents" />
          <Step icon={ScanFace} label="Blurred faces" />
          <Step icon={Bot} label="Private chat · BYOK" />
        </div>
      </div>
    </div>
  );
}

function Step({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <div className="flex items-center gap-3 px-4 py-3.5 sm:border-r sm:border-line/60 sm:last:border-r-0 border-t border-line/60 sm:border-t-0">
      <Icon className="size-4 shrink-0 text-muted" aria-hidden />
      <span className="text-[13px] text-fg">{label}</span>
    </div>
  );
}
