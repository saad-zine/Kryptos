import { useEffect, useMemo, useRef, useState } from "react";
import { MarkFileText, MarkIncognito } from "@/components/marks";
import { segments, type Hit } from "@/lib/anonymize";
import { detectFaces, loadImageFile, renderBlurredImage, type BlurRegion } from "@/lib/blur";
import { configuredGroq } from "@/lib/detect";
import { useVault, type Attachment } from "@/lib/store";

/**
 * Live before-send review for attachments. Every detected value is a toggle:
 * leave it on to substitute a realistic fake, switch it off to keep it in clear.
 * Image attachments also get a face-blur switch backed by local detection.
 */
export function AnonymizedPreview({
  files,
  onToggleHit,
  onSetAll,
  onToggleFaces,
}: {
  files: Attachment[];
  onToggleHit: (fileId: string, token: string) => void;
  onSetAll: (fileId: string, enabled: boolean) => void;
  onToggleFaces: (fileId: string) => void;
}) {
  const hidden = files.reduce(
    (sum, file) => sum + (file.preview === "ready" ? (file.hits?.length ?? 0) : 0),
    0,
  );
  const groqOn = useVault(
    (s) => configuredGroq(s.anonymizeGroqEnabled, s.anonymizeGroqKey, s.anonymizeGroqModel) !== null,
  );

  return (
    <section
      aria-label="Anonymized preview before sending"
      className="mb-2 overflow-hidden rounded-lg border border-lime/25 bg-lime/[0.03]"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-lime/15 px-2.5 py-1.5">
        <span className="flex items-center gap-1.5 text-[11px] font-bold text-lime">
          <MarkIncognito className="size-3.5" />
          Preview before sending
        </span>
        <span className="text-[10px] text-faint">
          {hidden} {hidden === 1 ? "value" : "values"} hidden · toggle any value
        </span>
      </header>
      <div className="nice-scroll max-h-80 space-y-3 overflow-y-auto p-2.5">
        {files.map((file) => (
          <article key={file.id} className="space-y-2">
            <div className="flex items-center gap-1.5 text-[11px]">
              <MarkFileText className="size-3.5 shrink-0 text-muted" />
              <span className="max-w-48 truncate font-bold text-fg">{file.name}</span>
              {file.preview === "scanning" && (
                <span className="text-lime">scanning…</span>
              )}
              {file.preview === "error" && (
                <span className="min-w-0 truncate text-danger">
                  {file.previewError || "preview failed"}
                </span>
              )}
              {file.preview === "ready" && (
                <span className="shrink-0 text-faint">{file.hits?.length ?? 0} hidden</span>
              )}
            </div>

            {file.imageFile && <ImageRedaction file={file} onToggle={() => onToggleFaces(file.id)} />}

            {file.preview === "scanning" && (
              <p className="text-[11px] text-muted">Finding sensitive values…</p>
            )}

            {file.preview === "ready" && (
              <ReadyPreview file={file} onToggleHit={onToggleHit} onSetAll={onSetAll} />
            )}
          </article>
        ))}
      </div>
      {groqOn && (
        <p className="border-t border-lime/15 px-2.5 py-1.5 text-[10px] leading-relaxed text-amber-400/90">
          Detection uses Groq: attachment text is sent to Groq for scanning; the anonymized copy is
          what leaves for your model.
        </p>
      )}
    </section>
  );
}

function ReadyPreview({
  file,
  onToggleHit,
  onSetAll,
}: {
  file: Attachment;
  onToggleHit: (fileId: string, token: string) => void;
  onSetAll: (fileId: string, enabled: boolean) => void;
}) {
  const allHits = file.allHits ?? [];
  const disabled = file.disabled ?? [];
  const enabled = allHits.length - disabled.length;

  return (
    <>
      {allHits.length > 0 ? (
        <>
          <div className="flex flex-wrap items-center gap-1">
            {allHits.map((hit) => {
              const on = !disabled.includes(hit.token);
              return (
                <button
                  key={hit.token}
                  type="button"
                  aria-pressed={on}
                  onClick={() => onToggleHit(file.id, hit.token)}
                  title={`${hit.kind} · ${hit.token}${hit.score != null ? ` · score ${hit.score.toFixed(2)}` : ""}${hit.source ? ` · ${hit.source}` : ""}`}
                  className={`inline-flex max-w-full items-center gap-1 rounded-full px-2 py-0.5 text-[10px] transition-colors ${
                    on
                      ? "bg-lime/15 text-lime ring-1 ring-lime/30"
                      : "bg-raised/70 text-faint"
                  }`}
                >
                  <span
                    aria-hidden
                    className={`inline-block size-1.5 rounded-full ${on ? "bg-lime" : "bg-faint"}`}
                  />
                  <span className="font-semibold">{hit.kind}</span>
                  <span className={`max-w-32 truncate ${on ? "" : "line-through"}`}>
                    {hit.value}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2 text-[10px] text-faint">
            <button
              type="button"
              onClick={() => onSetAll(file.id, true)}
              disabled={disabled.length === 0}
              className="hover:text-fg disabled:opacity-40"
            >
              Hide all
            </button>
            <button
              type="button"
              onClick={() => onSetAll(file.id, false)}
              disabled={disabled.length === allHits.length}
              className="hover:text-fg disabled:opacity-40"
            >
              Show all
            </button>
            <span className="ms-auto tabular-nums">
              {enabled} of {allHits.length} hidden
            </span>
          </div>
        </>
      ) : (
        <p className="text-[11px] text-faint">No sensitive values found in this document.</p>
      )}

      <pre
        aria-label={`Anonymized preview of ${file.name}`}
        className="nice-scroll max-h-36 overflow-y-auto rounded-md border border-line/60 bg-surface/70 px-2.5 py-2 font-sans text-[12px] leading-relaxed whitespace-pre-wrap text-fg"
      >
        <MaskedTokens text={file.masked ?? file.text} hits={file.hits ?? []} />
      </pre>
    </>
  );
}

/** Masked text with the surviving fake replacements marked green. */
function MaskedTokens({ text, hits }: { text: string; hits: Hit[] }) {
  const parts = useMemo(() => segments(text, hits, "tokens"), [text, hits]);
  return (
    <>
      {parts.map((part, index) =>
        part.hit ? (
          <mark
            key={`${part.hit.token}-${index}`}
            className="rounded bg-lime/15 px-0.5 text-lime ring-1 ring-lime/30"
            title={`${part.hit.kind} · ${part.hit.token}`}
          >
            {part.text}
          </mark>
        ) : (
          <span key={index}>{part.text}</span>
        ),
      )}
    </>
  );
}

function ImageRedaction({ file, onToggle }: { file: Attachment; onToggle: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [faces, setFaces] = useState<BlurRegion[]>([]);
  const [status, setStatus] = useState<"loading" | "detecting" | "ready" | "error">("loading");
  const [error, setError] = useState("");

  useEffect(() => {
    const source = file.imageFile;
    if (!source) return;
    let live = true;
    setImage(null);
    setFaces([]);
    setError("");
    setStatus("loading");

    void (async () => {
      try {
        const loaded = await loadImageFile(source);
        if (!live) return;
        setImage(loaded);
        setStatus("detecting");
        try {
          const found = await detectFaces(loaded);
          if (!live) return;
          setFaces(found);
          setStatus("ready");
        } catch (err) {
          if (!live) return;
          setError(err instanceof Error ? err.message : "Face detection failed.");
          setStatus("error");
        }
      } catch (err) {
        if (!live) return;
        setError(err instanceof Error ? err.message : "Couldn't load this image.");
        setStatus("error");
      }
    })();

    return () => {
      live = false;
    };
  }, [file.imageFile]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image || (status !== "ready" && status !== "error")) return;
    renderBlurredImage(canvas, image, file.blurFaces ? faces : [], "pixelate", 16);
  }, [image, faces, file.blurFaces, status]);

  const detail =
    status === "loading"
      ? "Opening image…"
      : status === "detecting"
        ? "Scanning faces…"
        : status === "error"
          ? error
          : faces.length > 0
            ? `${faces.length} face${faces.length === 1 ? "" : "s"} found`
            : (error || "No face found");

  const showImage = image !== null && status !== "loading" && status !== "detecting";

  return (
    <div className="space-y-1.5">
      {showImage ? (
        <div className="relative w-fit max-w-full overflow-hidden rounded-md border border-line/60 bg-raised/40">
          <canvas
            ref={canvasRef}
            role="img"
            aria-label={
              file.blurFaces
                ? `Preview of ${file.name} with detected faces pixelated`
                : `Original preview of ${file.name}`
            }
            className="block max-h-40 w-auto max-w-full"
          />
        </div>
      ) : (
        <div className="flex h-16 items-center justify-center rounded-md border border-line/60 bg-raised/30 text-[11px] text-faint">
          {status === "error"
            ? error
            : status === "detecting"
              ? "Scanning faces…"
              : "Loading image preview…"}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          role="switch"
          aria-checked={Boolean(file.blurFaces)}
          onClick={onToggle}
          className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-fg"
        >
          <MiniSwitch on={Boolean(file.blurFaces)} />
          Blur faces
        </button>
        <span className={`text-[10px] ${status === "error" ? "text-danger" : "text-faint"}`}>
          {detail}
        </span>
      </div>
      <p className="text-[10px] leading-relaxed text-faint">
        The image stays on this device; only the extracted text is sent.
      </p>
    </div>
  );
}

function MiniSwitch({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      className={`inline-flex h-3.5 w-6 items-center rounded-full transition-colors ${
        on ? "bg-lime" : "bg-line"
      }`}
    >
      <span
        className={`size-2.5 rounded-full bg-bg transition-transform ${
          on ? "translate-x-3" : "translate-x-0.5"
        }`}
      />
    </span>
  );
}
