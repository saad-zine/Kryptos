import { Link } from "@tanstack/react-router";
import { ArrowUpRight, Check, Download, Monitor, Terminal } from "lucide-react";
import { useState } from "react";
import { useDetectedOS } from "@/components/use-detected-os";
import { MODEL_DOWNLOAD_NOTE, RELEASES_PAGE, orderedDownloads } from "@/lib/downloads";

/**
 * Compact OS-aware primary download button + "all downloads" link.
 * Used in the limit-reached modal and the sidebar menu.
 */
export function DownloadCta({
  compact = false,
  onNavigate,
}: {
  compact?: boolean;
  onNavigate?: () => void;
}) {
  const os = useDetectedOS();
  const ordered = orderedDownloads(os);
  const primary = ordered[0];
  return (
    <div className={compact ? "flex flex-wrap items-center gap-2" : "flex flex-col gap-2.5"}>
      <a
        href={primary.href}
        className="inline-flex items-center justify-center gap-2 rounded-xl bg-lime px-4 py-2.5 text-sm font-semibold text-ink transition-opacity hover:opacity-90"
      >
        <Download className="size-4" aria-hidden />
        {primary.label}
      </a>
      <Link
        to="/download"
        onClick={onNavigate}
        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-line bg-surface px-4 py-2.5 text-sm font-medium text-fg transition-colors hover:bg-raised"
      >
        All downloads & install steps
        <ArrowUpRight className="size-3.5 text-muted" aria-hidden />
      </Link>
    </div>
  );
}

/** Full download page body: every platform, requirements and install steps. */
export function DownloadPanel() {
  const os = useDetectedOS();
  const ordered = orderedDownloads(os);
  const [copied, setCopied] = useState(false);

  async function copyDev() {
    try {
      await navigator.clipboard.writeText("git clone https://github.com/saad-zine/Kryptos.git && cd Kryptos && uv sync");
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* clipboard unavailable */
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,0.85fr)]">
      <div className="space-y-3">
        {ordered.map((asset, index) => (
          <a
            key={asset.os}
            href={asset.href}
            className={`group flex items-center gap-4 rounded-2xl border p-4 transition-colors ${
              index === 0
                ? "border-lime/40 bg-surface hover:border-lime/70"
                : "border-line bg-surface/70 hover:border-line/80 hover:bg-surface"
            }`}
          >
            <div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-line bg-bg text-fg">
              <Monitor className="size-5" aria-hidden />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold text-fg">{asset.label}</span>
                {index === 0 && os !== "unknown" && (
                  <span className="rounded-full bg-lime/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-lime">
                    Your system
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-muted">{asset.requirement}</p>
              <p className="mt-1 font-mono text-[11px] text-faint">{asset.file}</p>
            </div>
            <Download
              className="size-4 shrink-0 text-faint transition-colors group-hover:text-lime"
              aria-hidden
            />
          </a>
        ))}
        <p className="px-1 text-xs leading-relaxed text-muted">{MODEL_DOWNLOAD_NOTE}</p>
      </div>

      <div className="space-y-3">
        <div className="rounded-2xl border border-line bg-surface p-5">
          <h3 className="text-sm font-semibold text-fg">What you get with Kryptos Local</h3>
          <ul className="mt-3 space-y-2.5 text-[13px] leading-relaxed text-muted">
            {[
              "Unlimited anonymize and chat runs, no daily limit.",
              "The fine-tuned PII model runs on your machine on 127.0.0.1.",
              "Bring your own key or point it at a local model — no account, no telemetry.",
              "History stays in the app's local storage.",
              "Auto-updates from GitHub Releases.",
            ].map((line) => (
              <li key={line} className="flex items-start gap-2.5">
                <Check className="mt-0.5 size-3.5 shrink-0 text-lime" aria-hidden />
                <span>{line}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="rounded-2xl border border-line bg-surface p-5">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-fg">
            <Terminal className="size-4 text-muted" aria-hidden />
            Developers on Windows, macOS or Linux
          </h3>
          <p className="mt-2 text-xs leading-relaxed text-muted">
            Prefer the source? Clone the repo and start the local stack with one command.
          </p>
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-line bg-bg p-3">
            <code className="min-w-0 flex-1 break-all font-mono text-[11px] leading-relaxed text-fg">
              git clone https://github.com/saad-zine/Kryptos.git &amp;&amp; cd Kryptos &amp;&amp; uv sync
            </code>
            <button
              type="button"
              onClick={() => void copyDev()}
              className="shrink-0 rounded-lg border border-line px-2 py-1 text-[11px] text-muted hover:text-fg"
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          <a
            href={RELEASES_PAGE}
            target="_blank"
            rel="noreferrer"
            className="mt-3 inline-flex items-center gap-1.5 text-xs text-muted hover:text-fg"
          >
            All releases on GitHub
            <ArrowUpRight className="size-3" aria-hidden />
          </a>
        </div>
      </div>
    </div>
  );
}
