// Kryptos Local onboarding gate.
//
// The packaged desktop app has no reachable server, so the first launch runs
// entirely through the Tauri shell:
//   1. check whether the on-device model bundle is installed (`model_status`),
//   2. download it once with live progress (`models-progress` events),
//   3. spawn and health-check the Python sidecars on 127.0.0.1,
//   4. render the app only when every engine answers `/health`.
// In a plain browser preview (`npm run dev:desktop`) there is no Tauri bridge,
// so the gate steps aside and renders the app directly.

import {
  ArrowUpRight,
  CheckCircle2,
  CircleAlert,
  Download,
  LoaderCircle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  hasDesktopBridge,
  invokeDesktop,
  listenDesktop,
  type DownloadProgress,
  type EngineRole,
  type EngineRuntime,
  type EngineSpawnInfo,
  type ModelStatus,
  type UpdateInfo,
} from "@/lib/tauri";

type Phase = "checking" | "setup" | "downloading" | "starting" | "ready";

const ENGINE_ROLES: { role: EngineRole; title: string; detail: string }[] = [
  {
    role: "detect",
    title: "Privacy detector",
    detail: "127.0.0.1:8123 · fine-tuned PII model",
  },
  {
    role: "relay",
    title: "BYOK relay",
    detail: "127.0.0.1:8124 · chat, model list, Groq detection",
  },
  {
    role: "imaging",
    title: "Imaging engine",
    detail: "127.0.0.1:8765 · OCR, face blur, PDF export",
  },
];

const ENGINE_START_TIMEOUT_MS = 240_000;
const ENGINE_CRASH_GRACE_MS = 6_000;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  const megabytes = bytes / (1024 * 1024);
  if (megabytes >= 1024) return `${(megabytes / 1024).toFixed(2)} GB`;
  return `${megabytes.toFixed(megabytes >= 100 ? 0 : 1)} MB`;
}

function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
}

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds < 60) return `${Math.ceil(seconds)}s left`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m left`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m left`;
}

function errorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error instanceof Error && error.message) return error.message;
  return "Something went wrong. Please try again.";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function roleTitle(role: string): string {
  return ENGINE_ROLES.find((item) => item.role === role)?.title ?? role;
}

export function DesktopGate({ children }: { children: ReactNode }) {
  // Always start on "checking" so the prerendered HTML and the first client
  // render match; the effect below switches to "ready" when no bridge exists.
  const [phase, setPhase] = useState<Phase>("checking");
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [progress, setProgress] = useState<DownloadProgress | null>(null);
  const [engines, setEngines] = useState<EngineRuntime[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const [logs, setLogs] = useState<Record<string, string[]>>({});
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);

  const mountedRef = useRef(true);
  const pollGeneration = useRef(0);

  const refreshLogs = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    try {
      const entries = await Promise.all(
        ENGINE_ROLES.map(async (item) => {
          try {
            const lines = await invokeDesktop<string[]>("engine_logs", { role: item.role });
            return [item.role, lines] as const;
          } catch {
            return [item.role, [] as string[]] as const;
          }
        }),
      );
      if (!mountedRef.current) return;
      const next: Record<string, string[]> = {};
      for (const [role, lines] of entries) next[role] = lines;
      setLogs(next);
    } catch {
      /* logs are best-effort */
    }
  }, []);

  const beginEngines = useCallback(async () => {
    const generation = ++pollGeneration.current;
    setPhase("starting");
    setError(null);
    setEngines([]);
    setShowLogs(false);
    try {
      const spawned = await invokeDesktop<EngineSpawnInfo[]>("start_engines");
      if (!mountedRef.current || generation !== pollGeneration.current) return;
      const spawnErrors = spawned.filter((item) => item.source === "error");
      if (spawnErrors.length > 0) {
        void refreshLogs();
        setShowLogs(true);
        throw new Error(
          `Could not start the local engine${spawnErrors.length > 1 ? "s" : ""}: ${spawnErrors
            .map((item) => roleTitle(item.role))
            .join(", ")}.`,
        );
      }
      const startedAt = Date.now();
      for (;;) {
        const current = await invokeDesktop<EngineRuntime[]>("engine_status");
        if (!mountedRef.current || generation !== pollGeneration.current) return;
        setEngines(current);
        if (current.length > 0 && current.every((item) => item.running)) {
          setPhase("ready");
          return;
        }
        const stopped = current.filter((item) => !item.alive);
        if (stopped.length > 0 && Date.now() - startedAt > ENGINE_CRASH_GRACE_MS) {
          void refreshLogs();
          setShowLogs(true);
          throw new Error(
            `${stopped.map((item) => roleTitle(item.role)).join(", ")} stopped before becoming ready.`,
          );
        }
        if (Date.now() - startedAt > ENGINE_START_TIMEOUT_MS) {
          void refreshLogs();
          setShowLogs(true);
          throw new Error(
            "The local engines did not become ready in time. Check the logs below, then retry.",
          );
        }
        await sleep(1200);
      }
    } catch (caught) {
      if (!mountedRef.current || generation !== pollGeneration.current) return;
      setError(errorMessage(caught));
      void refreshLogs();
      setShowLogs(true);
    }
  }, [refreshLogs]);

  // Initial check + download progress subscription.
  useEffect(() => {
    mountedRef.current = true;
    if (!hasDesktopBridge()) {
      setPhase("ready");
      return () => {
        mountedRef.current = false;
        pollGeneration.current += 1;
      };
    }
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void listenDesktop<DownloadProgress>("models-progress", (payload) => {
      if (!mountedRef.current) return;
      setProgress(payload);
      if (payload.phase === "error" && payload.error) setError(payload.error);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    void (async () => {
      try {
        const next = await invokeDesktop<ModelStatus>("model_status");
        if (!mountedRef.current) return;
        setStatus(next);
        if (next.ready) {
          void beginEngines();
        } else {
          setPhase("setup");
        }
      } catch (caught) {
        if (!mountedRef.current) return;
        setError(errorMessage(caught));
        setPhase("setup");
      }
    })();
    return () => {
      disposed = true;
      mountedRef.current = false;
      pollGeneration.current += 1;
      unlisten?.();
    };
  }, [beginEngines]);

  // Refresh engine logs while the logs panel is visible before the app is ready.
  useEffect(() => {
    if (!showLogs) return;
    void refreshLogs();
    const timer = window.setInterval(() => void refreshLogs(), 2500);
    return () => window.clearInterval(timer);
  }, [showLogs, refreshLogs]);

  // Non-blocking update check once the app is usable.
  useEffect(() => {
    if (phase !== "ready" || !hasDesktopBridge()) return;
    let cancelled = false;
    void invokeDesktop<UpdateInfo>("check_update")
      .then((info) => {
        if (!cancelled && info.available) setUpdate(info);
      })
      .catch(() => {
        /* offline or no releases yet: stay quiet */
      });
    return () => {
      cancelled = true;
    };
  }, [phase]);

  const startDownload = useCallback(async () => {
    if (!hasDesktopBridge()) return;
    setError(null);
    setProgress(null);
    setCancelling(false);
    setPhase("downloading");
    try {
      const next = await invokeDesktop<ModelStatus>("download_models");
      if (!mountedRef.current) return;
      setStatus(next);
      if (next.ready) {
        void beginEngines();
      } else {
        // Cancelled: keep the partial files and return to the setup screen.
        setPhase("setup");
        setProgress(null);
      }
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(errorMessage(caught));
      setPhase("setup");
      try {
        const refreshed = await invokeDesktop<ModelStatus>("model_status");
        if (mountedRef.current) setStatus(refreshed);
      } catch {
        /* keep the previous status */
      }
    }
  }, [beginEngines]);

  const cancelDownload = useCallback(() => {
    if (!hasDesktopBridge()) return;
    setCancelling(true);
    void invokeDesktop("cancel_model_download").catch(() => {
      if (mountedRef.current) setCancelling(false);
    });
  }, []);

  const retryEngines = useCallback(() => {
    void beginEngines();
  }, [beginEngines]);

  const openRelease = useCallback((url: string) => {
    void invokeDesktop("open_external", { url }).catch(() => {
      window.open(url, "_blank", "noreferrer");
    });
  }, []);

  if (phase === "ready") {
    return (
      <>
        {children}
        {update && !updateDismissed && (
          <div
            role="status"
            className="fixed right-4 bottom-4 z-50 flex w-[min(22rem,calc(100vw-2rem))] items-start gap-3 rounded-2xl border border-lime/30 bg-surface p-4 shadow-2xl"
          >
            <Sparkles className="mt-0.5 size-4 shrink-0 text-lime" aria-hidden />
            <div className="min-w-0 flex-1 text-xs leading-relaxed text-muted">
              <p className="text-sm font-semibold text-fg">
                Kryptos Local {update.latest} is available
              </p>
              <p className="mt-0.5">
                You&apos;re on {update.current}. Grab the new installer from GitHub Releases.
              </p>
              <button
                type="button"
                onClick={() => openRelease(update.url)}
                className="mt-2 inline-flex items-center gap-1 font-medium text-lime hover:underline"
              >
                Get the update
                <ArrowUpRight className="size-3.5" aria-hidden />
              </button>
            </div>
            <button
              type="button"
              aria-label="Dismiss update notice"
              onClick={() => setUpdateDismissed(true)}
              className="rounded-lg p-1 text-muted hover:bg-raised hover:text-fg"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        )}
      </>
    );
  }

  const totalBytes = status?.totalBytes ?? progress?.totalBytes ?? 0;
  const installedBytes = status?.installedBytes ?? 0;

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-bg px-5 py-10 text-fg">
      <div
        aria-hidden
        className="pointer-events-none absolute -top-40 left-1/2 h-[28rem] w-[42rem] -translate-x-1/2 rounded-full bg-lime/10 blur-3xl"
      />
      <div
        aria-hidden
        className="pointer-events-none absolute -bottom-52 -left-24 h-[24rem] w-[24rem] rounded-full bg-lime/5 blur-3xl"
      />

      <main className="relative w-full max-w-xl">
        <header className="mb-6 flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl border border-line bg-surface text-lime">
            <ShieldCheck className="size-5" aria-hidden />
          </span>
          <div>
            <p className="font-mono text-[11px] tracking-[0.22em] text-muted uppercase">
              Kryptos Local
            </p>
            <p className="text-xs text-faint">Private AI on your machine</p>
          </div>
        </header>

        <section className="rounded-3xl border border-line bg-surface/90 p-6 shadow-2xl backdrop-blur sm:p-8">
          {phase === "checking" && (
            <div className="flex items-center gap-3 py-6 text-sm text-muted">
              <LoaderCircle className="size-4 animate-spin text-lime" aria-hidden />
              Checking what is already installed on this machine…
            </div>
          )}

          {phase === "setup" && (
            <SetupView
              status={status}
              installedBytes={installedBytes}
              totalBytes={totalBytes}
              error={error}
              onDownload={() => void startDownload()}
            />
          )}

          {phase === "downloading" && (
            <DownloadingView
              progress={progress}
              cancelling={cancelling}
              onCancel={cancelDownload}
            />
          )}

          {phase === "starting" && (
            <StartingView
              engines={engines}
              error={error}
              logs={logs}
              showLogs={showLogs}
              onToggleLogs={() => setShowLogs((value) => !value)}
              onRetry={retryEngines}
            />
          )}
        </section>

        <p className="mt-4 text-center text-[11px] leading-relaxed text-faint">
          Everything runs locally on 127.0.0.1. Only the one-time model download, your own AI
          provider calls, and optional free hosted chat use the internet.
        </p>
      </main>
    </div>
  );
}

function SetupView({
  status,
  installedBytes,
  totalBytes,
  error,
  onDownload,
}: {
  status: ModelStatus | null;
  installedBytes: number;
  totalBytes: number;
  error: string | null;
  onDownload: () => void;
}) {
  const hasHost = Boolean(status?.baseUrl);
  const partial = installedBytes > 0 && installedBytes < totalBytes;
  const resumeLabel = partial ? "Resume download" : "Download models";
  const sizeLabel = totalBytes > 0 ? ` · ${formatBytes(totalBytes)}` : "";
  return (
    <div>
      <p className="font-mono text-[11px] font-medium tracking-[0.2em] text-lime uppercase">
        One-time setup
      </p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight text-fg sm:text-[1.75rem]">
        Make this machine your private layer.
      </h1>
      <p className="mt-3 text-sm leading-relaxed text-muted">
        Kryptos Local runs the privacy detector, OCR and face blur on this computer. Download the
        on-device model bundle once, then anonymize without limits. Chat is free on the hosted tier
        (3 messages a day) or unlimited with your own API key or a local model.
      </p>

      <ul className="mt-5 grid gap-2.5 text-[13px] leading-relaxed text-muted">
        {[
          "The fine-tuned PII model runs locally on 127.0.0.1.",
          "PDF, image and chat anonymization never leave the machine.",
          "Bring your own API key or point it at a local model for unlimited chat.",
        ].map((line) => (
          <li key={line} className="flex items-start gap-2.5">
            <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-lime" aria-hidden />
            <span>{line}</span>
          </li>
        ))}
      </ul>

      {status && status.readyFiles > 0 && !status.ready && (
        <p className="mt-5 rounded-xl border border-line bg-bg/60 px-3.5 py-2.5 text-xs text-muted">
          {status.readyFiles} of {status.totalFiles} model files are already in place
          {partial ? ` · ${formatBytes(installedBytes)} of ${formatBytes(totalBytes)} downloaded` : ""}.
          The download picks up where it left off.
        </p>
      )}

      {!hasHost && status && (
        <div
          role="alert"
          className="mt-5 flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-3 text-xs leading-relaxed text-danger"
        >
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            This build has no model download URL configured. Set{" "}
            <code className="font-mono">KRYPTOS_MODEL_BASE_URL</code> and relaunch, or rebuild with the
            model host baked in.
          </span>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="mt-5 flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-3 text-xs leading-relaxed text-danger"
        >
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>{error}</span>
        </div>
      )}

      <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center">
        <button
          type="button"
          onClick={onDownload}
          disabled={!status || !hasHost}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-lime px-5 py-3 text-sm font-semibold text-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Download className="size-4" aria-hidden />
          {resumeLabel}
          {sizeLabel}
        </button>
        <span className="text-xs leading-relaxed text-muted">
          Verified with SHA-256 · resumable · cancel any time
        </span>
      </div>

      {status?.modelsDir && (
        <p className="mt-4 text-[11px] leading-relaxed text-faint">
          Installs to <span className="font-mono break-all">{status.modelsDir}</span>
        </p>
      )}
    </div>
  );
}

function DownloadingView({
  progress,
  cancelling,
  onCancel,
}: {
  progress: DownloadProgress | null;
  cancelling: boolean;
  onCancel: () => void;
}) {
  const downloaded = progress?.downloadedBytes ?? 0;
  const total = progress?.totalBytes ?? 0;
  const percent = total > 0 ? Math.min(100, (downloaded / total) * 100) : 0;
  const speed = progress ? formatSpeed(progress.speedBytesPerSecond) : "";
  const eta = progress ? formatEta(progress.etaSeconds) : "";
  const verifying = progress?.phase === "verifying";
  const fileName = progress?.filePath ? progress.filePath.split("/").pop() : "";
  const filePosition =
    progress && progress.fileCount > 0 ? `${progress.fileIndex + 1} of ${progress.fileCount}` : "";

  return (
    <div>
      <p className="font-mono text-[11px] font-medium tracking-[0.2em] text-lime uppercase">
        One-time setup
      </p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight text-fg">
        Downloading on-device models
      </h1>
      <p className="mt-3 text-sm leading-relaxed text-muted">
        Keep the app open while the bundle downloads. You can cancel and resume later — completed
        files are checked and kept.
      </p>

      <div className="mt-7">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-2xl font-semibold tracking-tight text-fg tabular-nums">
            {percent.toFixed(percent >= 10 || percent === 0 ? 0 : 1)}%
          </span>
          <span className="text-xs text-muted tabular-nums">
            {formatBytes(downloaded)} of {formatBytes(total)}
          </span>
        </div>
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(percent)}
          aria-label="Model download progress"
          className="mt-2.5 h-2.5 w-full overflow-hidden rounded-full bg-raised"
        >
          <div
            className="h-full rounded-full bg-lime transition-[width] duration-200 ease-out"
            style={{ width: `${percent}%` }}
          />
        </div>
        <div className="mt-2.5 flex flex-wrap justify-between gap-2 text-xs text-muted tabular-nums">
          <span>{verifying ? "Verifying checksum…" : [speed, eta].filter(Boolean).join(" · ") || "Starting…"}</span>
          {progress?.fileSize ? (
            <span>
              {formatBytes(progress.fileDownloaded)} of {formatBytes(progress.fileSize)} this file
            </span>
          ) : null}
        </div>
      </div>

      {fileName && (
        <p className="mt-5 truncate rounded-xl border border-line bg-bg/60 px-3.5 py-2.5 font-mono text-[11px] text-muted">
          File {filePosition} · {fileName}
        </p>
      )}

      <div className="mt-6">
        <button
          type="button"
          onClick={onCancel}
          disabled={cancelling}
          className="inline-flex items-center justify-center rounded-xl border border-line bg-surface px-4 py-2.5 text-sm font-medium text-fg transition-colors hover:bg-raised disabled:cursor-not-allowed disabled:opacity-50"
        >
          {cancelling ? "Stopping…" : "Cancel download"}
        </button>
      </div>
    </div>
  );
}

function StartingView({
  engines,
  error,
  logs,
  showLogs,
  onToggleLogs,
  onRetry,
}: {
  engines: EngineRuntime[];
  error: string | null;
  logs: Record<string, string[]>;
  showLogs: boolean;
  onToggleLogs: () => void;
  onRetry: () => void;
}) {
  const byRole = new Map(engines.map((item) => [item.role, item]));
  return (
    <div>
      <p className="font-mono text-[11px] font-medium tracking-[0.2em] text-lime uppercase">
        Starting up
      </p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight text-fg">
        {error ? "A local engine needs attention" : "Starting local engines"}
      </h1>
      <p className="mt-3 text-sm leading-relaxed text-muted">
        Spinning up the services that run on 127.0.0.1. Loading the privacy detector into memory
        can take a moment the first time.
      </p>

      <ul className="mt-6 space-y-2">
        {ENGINE_ROLES.map((item) => {
          const engine = byRole.get(item.role);
          const running = Boolean(engine?.running);
          const stopped = Boolean(engine && !engine.alive && !running);
          return (
            <li
              key={item.role}
              className="flex items-center gap-3 rounded-xl border border-line bg-bg/60 px-3.5 py-3"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-surface">
                {running ? (
                  <CheckCircle2 className="size-4 text-lime" aria-hidden />
                ) : stopped ? (
                  <CircleAlert className="size-4 text-danger" aria-hidden />
                ) : (
                  <LoaderCircle className="size-4 animate-spin text-lime" aria-hidden />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-fg">{item.title}</span>
                <span className="block text-[11px] text-faint">{item.detail}</span>
              </span>
              <span
                className={`shrink-0 text-xs font-medium ${
                  running ? "text-lime" : stopped ? "text-danger" : "text-muted"
                }`}
              >
                {running ? "Ready" : stopped ? "Stopped" : "Starting…"}
              </span>
            </li>
          );
        })}
      </ul>

      {error && (
        <div
          role="alert"
          className="mt-5 flex items-start gap-2.5 rounded-xl border border-danger/30 bg-danger/10 px-3.5 py-3 text-xs leading-relaxed text-danger"
        >
          <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>{error}</span>
        </div>
      )}

      {error && (
        <div className="mt-5 flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={onRetry}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-lime px-4 py-2.5 text-sm font-semibold text-ink transition-opacity hover:opacity-90"
          >
            <RefreshCw className="size-4" aria-hidden />
            Retry
          </button>
          <button
            type="button"
            onClick={onToggleLogs}
            className="inline-flex items-center justify-center rounded-xl border border-line bg-surface px-4 py-2.5 text-sm font-medium text-fg transition-colors hover:bg-raised"
          >
            {showLogs ? "Hide logs" : "Show logs"}
          </button>
        </div>
      )}

      {showLogs && (
        <div className="mt-5 space-y-3">
          {ENGINE_ROLES.map((item) => {
            const lines = (logs[item.role] ?? []).slice(-16);
            return (
              <div key={item.role} className="rounded-xl border border-line bg-bg/70">
                <p className="border-b border-line px-3 py-2 font-mono text-[10px] tracking-wide text-muted uppercase">
                  {item.role} log
                </p>
                <pre className="nice-scroll max-h-40 overflow-auto px-3 py-2 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-muted">
                  {lines.length > 0 ? lines.join("\n") : "No output yet."}
                </pre>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
