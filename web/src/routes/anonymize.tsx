import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { MarkUpload, MarkFileText } from "@/components/marks";
import { SAMPLE, anonymize } from "@/lib/anonymize";
import { ACCEPT, extractText, formatSize, readable } from "@/lib/files";
import { isAbortError } from "@/lib/docling";
import { isImageFile, isPdfFile, ocrStageLabel } from "@/lib/ocr";
import {
  anonymizeToPdf,
  isPdfApiFile,
  type PdfAnonymizationResult,
} from "@/lib/pdf-api";
import { useVault } from "@/lib/store";

export const Route = createFileRoute("/anonymize")({ component: Anonymize });

function Anonymize() {
  const [source, setSource] = useState("");
  const [fileName, setFileName] = useState("");
  const [fileSize, setFileSize] = useState(0);
  const [fileError, setFileError] = useState("");
  const [ocrNote, setOcrNote] = useState("");
  const [ocrBusy, setOcrBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState("");
  const [pdfResult, setPdfResult] = useState<PdfAnonymizationResult | null>(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const pdfRequest = useRef<AbortController | null>(null);
  const ocrRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  // Preview the processed PDF itself (never the raw source image) once ready.
  useEffect(() => {
    if (!pdfResult) {
      setPdfPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(pdfResult.blob);
    setPdfPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pdfResult]);

  useEffect(() => {
    return () => {
      pdfRequest.current?.abort();
      ocrRequest.current?.abort();
    };
  }, []);
  const ledger = useVault((s) => s.ledger);
  const remember = useVault((s) => s.remember);
  const record = useVault((s) => s.record);
  const [logged, setLogged] = useState(false);

  const strict = useVault((s) => s.strict);
  const result = useMemo(() => anonymize(source, ledger, strict), [source, ledger, strict]);
  const localHits = result.hits.filter((h) => source.includes(h.value));

  async function onFile(file: File) {
    const problem = readable(file);
    if (problem) {
      setFileError(problem);
      return;
    }
    ocrRequest.current?.abort();
    const controller = new AbortController();
    ocrRequest.current = controller;
    setFileError("");
    setOcrNote("");
    setOcrBusy(true);
    setPdfError("");
    setPdfResult(null);
    pdfRequest.current?.abort();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(URL.createObjectURL(file));
    setFile(file);
    try {
      const text = await extractText(
        file,
        (progress) => {
          if (ocrRequest.current !== controller) return;
          setOcrNote(`${ocrStageLabel(progress.stage, progress.page, progress.pages)}…`);
        },
        controller.signal,
      );
      if (ocrRequest.current !== controller) return;
      setSource(text);
      setFileName(file.name);
      setFileSize(file.size);
      setLogged(false);
    } catch (err) {
      if (isAbortError(err)) return;
      setFileError(err instanceof Error ? err.message : "Couldn't read that file.");
      setFileName(file.name);
      setFileSize(file.size);
    } finally {
      if (ocrRequest.current === controller) {
        ocrRequest.current = null;
        setOcrBusy(false);
        setOcrNote("");
      }
    }
  }

  function cancelOcr() {
    ocrRequest.current?.abort();
    ocrRequest.current = null;
    setOcrBusy(false);
    setOcrNote("");
  }

  async function runPdfAnonymization() {
    if (!file) return;
    pdfRequest.current?.abort();
    const controller = new AbortController();
    pdfRequest.current = controller;
    setPdfBusy(true);
    setPdfError("");
    setPdfResult(null);
    try {
      const result = await anonymizeToPdf(file, { signal: controller.signal });
      setPdfResult(result);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return;
      setPdfError(err instanceof Error ? err.message : "PDF anonymisation failed.");
    } finally {
      if (pdfRequest.current === controller) setPdfBusy(false);
    }
  }

  function downloadPdf() {
    if (!pdfResult) return;
    const url = URL.createObjectURL(pdfResult.blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = pdfResult.filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  function clearSource() {
    setSource("");
    setFileName("");
    setFileSize(0);
    setFileError("");
    setOcrNote("");
    setOcrBusy(false);
    ocrRequest.current?.abort();
    ocrRequest.current = null;
    setLogged(false);
    setFile(null);
    setPdfBusy(false);
    setPdfError("");
    setPdfResult(null);
    pdfRequest.current?.abort();
    pdfRequest.current = null;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
  }

  function commit() {
    if (!source.trim()) return;
    const fresh = localHits.filter((h) => !ledger.some((p) => p.token === h.token));
    remember(result.hits);
    record(
      {
        kind: "document",
        title: fileName || source.replace(/\s+/g, " ").slice(0, 48) || "Pasted text",
        entities: localHits.length,
      },
      fresh.length,
      true,
    );
    setLogged(true);
  }

  function download() {
    const blob = new Blob([result.text], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = (fileName || "anonymized").replace(/\.\w+$/, "") + ".anonymized.txt";
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-end justify-between gap-3 px-6 py-4 md:px-10">
        <div>
          <div className="text-[11px] text-faint">Anonymize</div>
          <h1 className="text-sm text-fg">Source and the copy that would leave</h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => picker.current?.click()}
            className="inline-flex items-center gap-2 rounded-full bg-raised px-4 py-2 text-sm text-fg transition-colors hover:bg-line/60"
          >
            <MarkUpload className="size-4" />
            Upload file
          </button>
          <button
            type="button"
            onClick={() => {
              ocrRequest.current?.abort();
              ocrRequest.current = null;
              setOcrBusy(false);
              setOcrNote("");
              setFileError("");
              setFileSize(0);
              setSource(SAMPLE);
              setFileName("intake-note.txt");
              setLogged(false);
            }}
            className="rounded-full px-4 py-2 text-sm text-muted transition-colors hover:bg-raised/60 hover:text-fg"
          >
            Load a sample
          </button>
          <button
            type="button"
            onClick={commit}
            disabled={!source.trim()}
            className="rounded-full bg-fg px-4 py-2 text-sm text-ink disabled:opacity-40"
          >
            {logged ? "Recorded" : "Count this pass"}
          </button>
        </div>
      </div>

      <div className="grid min-h-0 flex-1 auto-rows-max overflow-y-auto lg:auto-rows-fr lg:grid-cols-[1fr_1fr] lg:overflow-hidden">
        <section
          className="relative flex flex-col lg:min-h-0 border-b border-line/60 lg:border-r lg:border-b-0"
          onDragEnter={(e) => {
            if (e.dataTransfer.types.includes("Files")) {
              e.preventDefault();
              setDragOver(true);
            }
          }}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes("Files")) e.preventDefault();
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f) void onFile(f);
          }}
        >
          <input
            ref={picker}
            type="file"
            accept={ACCEPT}
            className="hidden"
            aria-label="Upload a text file"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void onFile(f);
              e.target.value = "";
            }}
          />
          <div className="flex items-center justify-between gap-3 px-6 py-3 text-xs tracking-wide text-faint uppercase">
            <span>Source</span>
            {source && (
              <button
                type="button"
                onClick={clearSource}
                className="text-muted normal-case hover:text-fg"
              >
                Clear
              </button>
            )}
          </div>
          {fileName && source && (
            <div className="mx-6 mb-3 flex items-center gap-2 self-start rounded-lg bg-raised/60 px-2.5 py-1.5 text-[12px]">
              <MarkUpload className="size-3.5 text-muted" />
              <span className="max-w-[16rem] truncate text-fg">{fileName}</span>
              {fileSize > 0 && <span className="text-faint">{formatSize(fileSize)}</span>}
            </div>
          )}
          {previewUrl && (
            <div className="mx-6 mb-3 rounded-lg bg-raised/60 overflow-hidden">
              <div className="flex items-center gap-2 px-3 py-2 text-[11px] text-faint uppercase border-b border-line/40">
                <MarkFileText className="size-3.5" />
                <span>Aperçu du fichier source</span>
              </div>
              {isImageFile({ name: fileName, type: "" } as File) && (
                <img
                  src={previewUrl}
                  alt={`Aperçu de ${fileName}`}
                  className="w-full max-h-64 object-contain bg-bg p-2"
                />
              )}
              {isPdfFile({ name: fileName, type: "" } as File) && (
                <iframe
                  src={previewUrl}
                  className="w-full h-64 border-none bg-bg"
                  title={`Aperçu de ${fileName}`}
                />
              )}
            </div>
          )}
          {(ocrBusy || ocrNote) && (
            <div className="mx-6 mb-3 flex items-center justify-between gap-3 rounded-lg bg-raised/60 px-3 py-2 text-[12px] text-muted">
              <p role="status">{ocrNote || "Preparing OCR…"}</p>
              {ocrBusy && (
                <button
                  type="button"
                  onClick={cancelOcr}
                  className="shrink-0 text-fg transition-colors hover:text-muted"
                >
                  Cancel
                </button>
              )}
            </div>
          )}
          {fileError && (
            <p
              role="alert"
              className="mx-6 mb-3 rounded-lg bg-danger/10 px-3 py-2 text-[12px] text-danger"
            >
              {fileError}
            </p>
          )}
          {file && isPdfApiFile(file) && (
            <div className="mx-6 mb-3 rounded-lg bg-raised/60 px-3 py-2.5 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-fg">Anonymised PDF (faces blurred)</div>
                  <div className="mt-0.5 text-faint">
                    Runs on the local Python service. Only faces are blurred; the text stays
                    readable.
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void runPdfAnonymization()}
                    disabled={pdfBusy}
                    className="rounded-full bg-fg px-3 py-1.5 text-ink disabled:opacity-40"
                  >
                    {pdfBusy ? "Working…" : pdfResult ? "Regenerate" : "Blur faces → PDF"}
                  </button>
                  {pdfResult && (
                    <button
                      type="button"
                      onClick={downloadPdf}
                      className="rounded-full bg-raised px-3 py-1.5 text-fg transition-colors hover:bg-line/60"
                    >
                      Download PDF
                    </button>
                  )}
                </div>
              </div>
              {pdfResult && (
                <p role="status" className="mt-2 text-muted">
                  {pdfResult.summary.pages} page(s) · {pdfResult.summary.faces} face(s) detected and blurred
                  {" · "}
                  {pdfResult.summary.entities} entit
                  {pdfResult.summary.entities === 1 ? "y" : "ies"} located
                  {pdfResult.summary.unresolved > 0 &&
                    ` · ${pdfResult.summary.unresolved} unresolved`}
                  {" · "}status {pdfResult.summary.status}
                </p>
              )}
              {pdfResult && pdfResult.summary.status !== "success" && (
                <p className="mt-1 text-[12px] text-danger">
                  {pdfResult.summary.faces === 0
                    ? "No face was blurred. Check the PDF before sharing it."
                    : "Some quality checks did not complete. Check the warnings before sharing the PDF."}
                </p>
              )}
              {pdfResult &&
                pdfResult.summary.warnings.filter((warning) => !warning.includes("raw OCR text"))
                  .length > 0 && (
                  <ul className="mt-1 list-disc pl-4 text-[12px] text-danger">
                    {pdfResult.summary.warnings
                      .filter((warning) => !warning.includes("raw OCR text"))
                      .map((warning, index) => (
                        <li key={`${warning}-${index}`}>{warning}</li>
                      ))}
                  </ul>
                )}
              {pdfResult && !pdfResult.summary.textAnonymized && (
                <p className="mt-1 text-faint">
                  The PDF text layer is raw OCR text, not anonymised.
                </p>
              )}
              {pdfError && (
                <p role="alert" className="mt-2 text-danger">
                  {pdfError}
                </p>
              )}
            </div>
          )}
          <div className="flex flex-1 flex-col">
            {!source && (
              <div className="flex flex-1 flex-col items-center justify-center px-6 pt-10 pb-4 text-center">
                <MarkUpload className="size-6 text-muted" />
                <p className="mt-4 text-sm text-fg">Drop a file or paste text</p>
                <p className="mt-1 text-[12px] text-faint">
                  text 2 MB · images/PDF 10 MB · OCR runs on this device
                </p>
                <button
                  type="button"
                  onClick={() => picker.current?.click()}
                  className="mt-5 rounded-lg border border-line/70 px-3 py-1.5 text-sm text-fg transition-colors hover:border-muted hover:bg-raised/40"
                >
                  Browse files
                </button>
              </div>
            )}
            <textarea
              value={source}
              onChange={(e) => {
                setSource(e.target.value);
                setLogged(false);
                setFileError("");
                if (!e.target.value) clearSource();
              }}
              aria-label="Source text"
              placeholder={source ? "" : "Or paste here…"}
              className={`resize-none bg-transparent px-6 text-left text-sm leading-relaxed text-fg outline-none placeholder:text-center placeholder:text-faint ${
                source ? "min-h-64 flex-1 pb-6" : "min-h-16 pb-8"
              }`}
            />
          </div>
          {dragOver && (
            <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-xl bg-bg/85 text-sm text-fg">
              Drop to load the file
            </div>
          )}
        </section>

        <section className="flex flex-col lg:min-h-0">
          <div className="flex items-center justify-between px-6 py-3 text-xs tracking-wide text-faint uppercase">
            <span>Leaves the machine</span>
            {file && isPdfApiFile(file) && pdfResult ? (
              <button
                type="button"
                onClick={downloadPdf}
                className="text-fg hover:text-muted"
              >
                Download PDF
              </button>
            ) : (
              <button
                type="button"
                onClick={download}
                disabled={!source.trim()}
                className="text-muted hover:text-fg disabled:opacity-40"
              >
                Download
              </button>
            )}
          </div>
          {file && isPdfApiFile(file) && pdfResult && pdfPreviewUrl ? (
            <div className="flex min-h-64 flex-1 flex-col gap-2 px-6 pb-6">
              <p className="text-[12px] text-muted">
                Aperçu du PDF traité (visages floutés, texte superposé invisible et
                sélectionnable). C'est ce fichier qui sera téléchargé.
              </p>
              <iframe
                src={pdfPreviewUrl}
                className="min-h-64 w-full flex-1 rounded-lg border border-line/60 bg-bg"
                title={`Aperçu du PDF traité ${pdfResult.filename}`}
              />
            </div>
          ) : (
            <pre className="min-h-64 flex-1 overflow-auto px-6 pb-6 font-sans text-sm leading-relaxed whitespace-pre-wrap text-fg">
              {source ? result.text : "The anonymized copy appears here."}
            </pre>
          )}
        </section>


      </div>
    </div>
  );
}

