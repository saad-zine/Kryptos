import { createFileRoute, Link, redirect } from "@tanstack/react-router";
import { ArrowLeft, HardDriveDownload, KeyRound, Layers, ShieldCheck, WifiOff } from "lucide-react";
import { DownloadPanel } from "@/components/download-buttons";
import { MODEL_DOWNLOAD_NOTE, RELEASES_LATEST, RELEASES_PAGE } from "@/lib/downloads";
import { FREE_PER_DAY } from "@/lib/quota-core";
import { IS_DESKTOP } from "@/lib/desktop";

export const Route = createFileRoute("/download")({
  beforeLoad: () => {
    if (IS_DESKTOP) throw redirect({ to: "/chat" });
  },
  head: () => ({
    meta: [
      { title: "Get Kryptos Local — unlimited, on your machine" },
      {
        name: "description",
        content:
          "Download Kryptos Local for Windows, macOS or Linux. Unlimited anonymizing and chat, fine-tuned PII detection on your machine, no account.",
      },
    ],
  }),
  component: DownloadPage,
});

const STEPS = [
  {
    icon: HardDriveDownload,
    title: "Download the installer",
    body: "Pick your platform above. The installer is a few tens of megabytes and unsigned for now, so Windows SmartScreen or macOS Gatekeeper may ask you to confirm the first launch.",
  },
  {
    icon: Layers,
    title: "Download the detector once",
    body: MODEL_DOWNLOAD_NOTE,
  },
  {
    icon: KeyRound,
    title: "Bring your model",
    body: "Add your own API key in Settings for cloud models, or point Kryptos at a local model on your machine. The app itself has no account and no daily limit.",
  },
];

function DownloadPage() {
  return (
    <div className="nice-scroll h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl px-5 py-8 sm:px-8 sm:py-10">
        <Link
          to="/chat"
          className="inline-flex items-center gap-1.5 text-xs text-muted transition-colors hover:text-fg"
        >
          <ArrowLeft className="size-3.5" aria-hidden />
          Back to the app
        </Link>

        <div className="mt-6 flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
          <div className="max-w-2xl">
            <span className="inline-flex items-center gap-2 rounded-full border border-line bg-surface px-3 py-1 text-[11px] font-medium text-muted">
              <ShieldCheck className="size-3.5 text-lime" aria-hidden />
              Kryptos Local · desktop app · free
            </span>
            <h1 className="mt-4 text-3xl font-medium leading-tight tracking-[-0.03em] text-fg sm:text-4xl">
              No daily limit. Nothing leaves your machine.
            </h1>
            <p className="mt-3 max-w-xl text-sm leading-relaxed text-muted">
              The hosted web demo is for trying Kryptos out:{" "}
              {FREE_PER_DAY.anonymize} anonymizations and {FREE_PER_DAY.chat} chat messages per day.
              Kryptos Local is the same workspace wrapped as a desktop app — the fine-tuned PII
              detector runs locally on <span className="font-mono text-fg/80">127.0.0.1</span>, and
              you can anonymize and chat as much as you like.
            </p>
          </div>
        </div>

        <div className="mt-8">
          <DownloadPanel />
        </div>

        <section className="mt-10">
          <h2 className="text-lg font-medium tracking-tight text-fg">Installing takes three steps</h2>
          <div className="mt-4 grid gap-3 md:grid-cols-3">
            {STEPS.map((step, index) => (
              <div key={step.title} className="rounded-2xl border border-line bg-surface/80 p-4">
                <div className="flex items-center gap-2">
                  <span className="flex size-7 items-center justify-center rounded-lg border border-line bg-bg font-mono text-[11px] text-lime">
                    {index + 1}
                  </span>
                  <step.icon className="size-4 text-muted" aria-hidden />
                </div>
                <h3 className="mt-3 text-sm font-semibold text-fg">{step.title}</h3>
                <p className="mt-1.5 text-xs leading-relaxed text-muted">{step.body}</p>
              </div>
            ))}
          </div>
        </section>

        <section className="mt-10 grid gap-3 sm:grid-cols-3">
          {[
            {
              icon: WifiOff,
              title: "Works offline",
              body: "Once the detector is cached, local anonymization needs no network at all.",
            },
            {
              icon: ShieldCheck,
              title: "No account, no tracking",
              body: "No sign-in, no telemetry. History stays in the app's local storage on your computer.",
            },
            {
              icon: KeyRound,
              title: "Your keys stay yours",
              body: "The app talks to your provider directly. Keys never pass through our server.",
            },
          ].map((item) => (
            <div key={item.title} className="rounded-2xl border border-line/70 bg-bg/40 p-4">
              <item.icon className="size-4 text-lime" aria-hidden />
              <h3 className="mt-2.5 text-sm font-medium text-fg">{item.title}</h3>
              <p className="mt-1 text-xs leading-relaxed text-muted">{item.body}</p>
            </div>
          ))}
        </section>

        <footer className="mt-10 border-t border-line/60 pt-5 text-xs leading-relaxed text-muted">
          Installers are published on{" "}
          <a
            href={RELEASES_LATEST}
            target="_blank"
            rel="noreferrer"
            className="text-fg underline decoration-line underline-offset-2 hover:decoration-lime"
          >
            GitHub Releases
          </a>{" "}
          and the app checks that page for updates. Looking for an older build or checksums? See{" "}
          <a
            href={RELEASES_PAGE}
            target="_blank"
            rel="noreferrer"
            className="text-fg underline decoration-line underline-offset-2 hover:decoration-lime"
          >
            all releases
          </a>
          . Kryptos is open source (MIT).
        </footer>
      </div>
    </div>
  );
}
