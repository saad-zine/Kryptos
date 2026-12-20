import { createFileRoute } from "@tanstack/react-router";
import { CornerDownLeft, Loader2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { GroqPanel } from "@/components/anonymize/groq-panel";
import { PageReview } from "@/components/anonymize/page-review";
import { ReviewPanel } from "@/components/anonymize/review-panel";
import { MarkFileText, MarkUpload } from "@/components/marks";
import { downloadBlob } from "@/lib/blur";
import {
  SAMPLE,
  anonymize,
  type EntityKind,
  type Hit,
} from "@/lib/anonymize";
import {
  GROQ_MODELS,
  checkService,
  configuredGroq,
  detectPii,
  resetOfflineCooldown,
  type DetectBundle,
  type DetectFailure,
} from "@/lib/detect";
import { ACCEPT, extractText, formatSize, readable } from "@/lib/files";
import { saveAnonymizedPass } from "@/lib/document-history";
import { anonymizeAnalyzedDocument } from "@/lib/document-detect";
import {
  sanitizeHistoryEntities,
  sanitizeHistoryPages,
} from "@/lib/history-sanitize";
import {
  analyzeDocument,
  buildPageTextMap,
  makeRecordForAnalyzed,
  sourceKindFor,
  type AnalyzedDocument,
} from "@/lib/pdf-pipeline";
import { newDocumentId, type DocumentEntity, type Rect } from "@/lib/document-model";
import {
  addManualRegion,
  removeManualRegion,
} from "@/lib/document-image";
import { renderDocumentOutput } from "@/lib/document-render";
import { getDocumentBundle, saveDocument } from "@/lib/document-store";
import { isAbortError } from "@/lib/docling";
import { isImageFile, isOcrFile, isPdfFile, ocrStageLabel } from "@/lib/ocr";
import {
  anonymizeToPdf,
  isPdfApiFile,
  type PdfAnonymizationResult,
} from "@/lib/pdf-api";
import { relayModels } from "@/lib/relay";
import {
  EMPTY_OVERRIDES,
  buildExportState,
  bulkSetEnabled,
  entitiesFromHits,
  filterEntities,
  isEntityEnabled,
  projectReview,
  resetOverrides,
  selectEntities,
  toggleEntity,
  toggleOccurrence,
  type ReviewOverrides,
  type ReviewSource,
} from "@/lib/review";
import { useVault } from "@/lib/store";

export const Route = createFileRoute("/anonymize")({
  validateSearch: (search: Record<string, unknown>): { document?: string } => {
    const document = typeof search.document === "string" ? search.document : undefined;
    return document ? { document } : {};
  },
  component: Anonymize,
});

type RunPhase = "rules" | "done" | "cancelled";

type DocumentRun = {
  analysis: AnalyzedDocument;
  hits: Hit[];
  entities: DocumentEntity[];
  fileName: string;
  recordId: string;
};

type AnonymizeRun = {
  /** Source text this run belongs to; stale runs are never applied to new text. */
  text: string;
  threshold: number;
  ner: DetectBundle | null;
  phase: RunPhase;
  document?: DocumentRun;
  localFailure?: DetectFailure;
  groqFailure?: string;
};

function Anonymize() {
  const [source, setSource] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileName, setFileName] = useState("");
  const [fileSize, setFileSize] = useState(0);
  const [fileError, setFileError] = useState("");
  const [ocrNote, setOcrNote] = useState("");
  const [ocrBusy, setOcrBusy] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState("");
  const [pdfResult, setPdfResult] = useState<PdfAnonymizationResult | null>(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const ledger = useVault((s) => s.ledger);
  const remember = useVault((s) => s.remember);
  const record = useVault((s) => s.record);
  const [logged, setLogged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [historyNote, setHistoryNote] = useState("");
  const [reopenId] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    return new URLSearchParams(window.location.search).get("document");
  });

  const strict = useVault((s) => s.strict);
  const threshold = useVault((s) => s.threshold);
  const setThreshold = useVault((s) => s.setThreshold);
  const groqKey = useVault((s) => s.anonymizeGroqKey);
  const groqModel = useVault((s) => s.anonymizeGroqModel);
  const groqEnabled = useVault((s) => s.anonymizeGroqEnabled);
  const [run, setRun] = useState<AnonymizeRun | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [documentProgress, setDocumentProgress] = useState("");
  const [service, setService] = useState<"checking" | "online" | "offline">("checking");
  const [overrides, setOverrides] = useState<ReviewOverrides>(EMPTY_OVERRIDES);
  const [kindFilter, setKindFilter] = useState<EntityKind | "ALL">("ALL");
  const [sourceFilter, setSourceFilter] = useState<ReviewSource | "ALL">("ALL");
  const [query, setQuery] = useState("");
  const [selectedOccurrenceId, setSelectedOccurrenceId] = useState<string | null>(null);
  const [activePage, setActivePage] = useState(0);
  const [showOriginals, setShowOriginals] = useState(false);
  const [copied, setCopied] = useState(false);
  const [groqOpen, setGroqOpen] = useState(false);
  const [groqModels, setGroqModels] = useState<string[]>(GROQ_MODELS);
  const [groqFetching, setGroqFetching] = useState(false);
  const [groqError, setGroqError] = useState("");
  const runSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const ocrRequest = useRef<AbortController | null>(null);
  const pdfRequest = useRef<AbortController | null>(null);
  const copyTimer = useRef<number | null>(null);

  const groqConfig = configuredGroq(groqEnabled, groqKey, groqModel);
  const groqReady = groqConfig !== null;

  useEffect(() => {
    if (groqReady) {
      setService("online");
      return;
    }
    let live = true;
    void checkService().then((status) => {
      if (live) setService(status.ok ? "online" : "offline");
    });
    return () => {
      live = false;
    };
  }, [groqReady]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      ocrRequest.current?.abort();
      pdfRequest.current?.abort();
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  // Object URLs for the optional source preview and Python-service PDF. They
  // point at local files/blobs only and are revoked whenever the source changes.
  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  useEffect(() => {
    if (!pdfResult) {
      setPdfPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(pdfResult.blob);
    setPdfPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [pdfResult]);

  // Re-open a saved History document with its original and reviewed selection.
  // Only documents that opted in to keeping originals have the page text and
  // original blob needed to redraw the source page locally.
  useEffect(() => {
    if (!reopenId) return;
    let live = true;
    void (async () => {
      try {
        const bundle = await getDocumentBundle(reopenId);
        if (!live) return;
        if (!bundle) {
          setFileError("That saved document is no longer in history.");
          return;
        }
        if (!bundle.original || !bundle.record.originalRetained) {
          setFileError(
            "This saved document did not keep its original, so it cannot be reopened for page review.",
          );
          return;
        }
        const pages = bundle.pages;
        const pageMaps = pages.map((page) => buildPageTextMap(page.text));
        const pageText = pageMaps.map((map) => map.text);
        const text = pageText.filter(Boolean).join("\n\n");
        const textPageOffsets: AnalyzedDocument["textPageOffsets"] = [];
        let cursor = 0;
        pageText.forEach((value, index) => {
          if (!value) return;
          if (cursor > 0) cursor += 2;
          textPageOffsets.push({ page: index, start: cursor, end: cursor + value.length });
          cursor += value.length;
        });
        const analysis: AnalyzedDocument = {
          sourceKind: bundle.record.sourceKind === "image" ? "image" : "pdf",
          pageCount: pages.length,
          pages,
          text,
          pageText,
          pageMaps,
          textPageOffsets,
        };
        const file = new File([bundle.original], bundle.record.name, {
          type: bundle.record.mime || bundle.original.type || "application/octet-stream",
        });
        const entities = bundle.entities;
        const hits: Hit[] = entities.map((entity) => {
          const occurrence = entity.occurrences[0];
          const source = occurrence?.source;
          return {
            token: entity.token,
            value: entity.value,
            kind: entity.kind,
            score: occurrence?.score,
            source:
              source === "model" || source === "groq" || source === "regex"
                ? source
                : undefined,
          };
        });
        setSource(text);
        setFile(file);
        setFileName(bundle.record.name);
        setFileSize(file.size);
        setPreviewUrl(URL.createObjectURL(file));
        setFileError("");
        setLogged(false);
        setHistoryNote("");
        setAnalyzing(false);
        setDocumentProgress("");
        setRun({
          text,
          threshold: useVault.getState().threshold,
          ner: {
            entities: [],
            local: null,
            groq: null,
            model: "saved review",
            device: "browser",
            ms: 0,
            online: true,
          },
          phase: "done",
          document: {
            analysis,
            hits,
            entities,
            fileName: bundle.record.name,
            recordId: bundle.record.id,
          },
        });
      } catch (err) {
        if (live) {
          setFileError(
            err instanceof Error ? err.message : "Could not reopen the saved document.",
          );
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [reopenId]);

  function cancelPending() {
    abortRef.current?.abort();
    abortRef.current = null;
    runSeq.current += 1;
    setAnalyzing(false);
  }

  function resetReview() {
    setOverrides(EMPTY_OVERRIDES);
    setKindFilter("ALL");
    setSourceFilter("ALL");
    setQuery("");
    setSelectedOccurrenceId(null);
    setActivePage(0);
  }

  function resetAnalysis() {
    cancelPending();
    ocrRequest.current?.abort();
    ocrRequest.current = null;
    setOcrBusy(false);
    setRun(null);
    resetReview();
    setShowOriginals(false);
    setCopied(false);
    setDocumentProgress("");
  }

  async function runAnalysis() {
    const text = source;
    if ((!text.trim() && !file) || analyzing) return;
    cancelPending();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = runSeq.current;
    const state = useVault.getState();
    const activeThreshold = state.threshold;
    const groq = configuredGroq(
      state.anonymizeGroqEnabled,
      state.anonymizeGroqKey,
      state.anonymizeGroqModel,
    );
    setAnalyzing(true);
    setDocumentProgress("");
    resetOfflineCooldown();
    resetReview();
    setShowOriginals(false);
    setCopied(false);
    setLogged(false);
    setHistoryNote("");
    setRun({ text, threshold: activeThreshold, ner: null, phase: "rules" });
    // Let the instant rule-based copy paint before extraction/detection starts.
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });
    if (seq !== runSeq.current || controller.signal.aborted) return;

    if (file && sourceKindFor(file) !== "text") {
      try {
        setDocumentProgress("Reading document…");
        const analysis = await analyzeDocument(file, {
          signal: controller.signal,
          onProgress: (progress) => {
            if (seq !== runSeq.current) return;
            if (progress.stage === "extracting") {
              setDocumentProgress(
                progress.page
                  ? `Reading page ${progress.page} of ${progress.pages}`
                  : "Reading document…",
              );
            } else if (progress.stage === "rendering") {
              setDocumentProgress(
                progress.page
                  ? `Rendering page ${progress.page} of ${progress.pages}`
                  : "Rendering document…",
              );
            } else if (progress.stage === "recognizing") {
              setDocumentProgress(
                progress.page
                  ? `OCR page ${progress.page} of ${progress.pages}`
                  : "Running OCR…",
              );
            } else {
              setDocumentProgress("Detecting sensitive values…");
            }
          },
        });
        if (seq !== runSeq.current || controller.signal.aborted) return;
        setDocumentProgress("Detecting sensitive values…");
        const detected = await anonymizeAnalyzedDocument(analysis, {
          strict,
          threshold: activeThreshold,
          groq,
          signal: controller.signal,
          prior: useVault.getState().ledger,
        });
        if (seq !== runSeq.current || controller.signal.aborted) return;
        const id = newDocumentId();
        const online = !detected.localFailure || Boolean(detected.groqConfigured && !detected.groqFailure);
        setSource(analysis.text);
        setRun({
          text: analysis.text,
          threshold: activeThreshold,
          ner: {
            entities: [],
            local: null,
            groq: null,
            model: "page pipeline",
            device: "browser",
            ms: 0,
            online,
            localFailure: detected.localFailure,
            groqFailure: detected.groqFailure,
            groqConfigured: detected.groqConfigured,
          },
          phase: "done",
          localFailure: detected.localFailure,
          groqFailure: detected.groqFailure,
          document: {
            analysis,
            hits: detected.pageHits,
            entities: detected.entities,
            fileName: fileName || "document",
            recordId: id,
          },
        });
        setService(online ? "online" : "offline");
        setAnalyzing(false);
        setDocumentProgress("");
        abortRef.current = null;
        return;
      } catch (error) {
        if (seq !== runSeq.current || controller.signal.aborted) {
          setAnalyzing(false);
          setDocumentProgress("");
          return;
        }
        setDocumentProgress(
          error instanceof Error ? error.message : "Could not analyze that document.",
        );
        setAnalyzing(false);
        abortRef.current = null;
        return;
      }
    }

    let bundle: DetectBundle | null = null;
    try {
      bundle = await detectPii(text, {
        threshold: activeThreshold,
        groq,
        signal: controller.signal,
      });
    } catch {
      bundle = null;
    }
    if (seq !== runSeq.current || controller.signal.aborted) return;
    const result: DetectBundle = bundle ?? {
      entities: [],
      local: null,
      groq: null,
      model: "regex fallback",
      device: "unknown",
      ms: 0,
      online: false,
    };
    setRun({
      text,
      threshold: activeThreshold,
      ner: result,
      phase: "done",
      localFailure: result.localFailure,
      groqFailure: result.groqFailure,
    });
    setService(result.online ? "online" : "offline");
    setAnalyzing(false);
    setDocumentProgress("");
    abortRef.current = null;
  }

  function cancelAnalysis() {
    cancelPending();
    setDocumentProgress("");
    setRun((current) =>
      current && current.text === source
        ? { ...current, ner: null, phase: "cancelled" }
        : current,
    );
  }

  async function fetchGroqModels() {
    const key = useVault.getState().anonymizeGroqKey.trim();
    if (key.length < 8) {
      setGroqError("Add a Groq API key first.");
      return;
    }
    setGroqFetching(true);
    setGroqError("");
    try {
      const result = await relayModels({
        data: {
          provider: "groq",
          apiKey: key,
          baseUrl: "https://api.groq.com/openai/v1",
        },
      });
      if (!result.ok) {
        setGroqError(result.error || "Could not fetch models.");
      } else {
        setGroqModels(result.models);
      }
    } catch (err) {
      setGroqError(err instanceof Error ? err.message : "Could not fetch models.");
    } finally {
      setGroqFetching(false);
    }
  }

  const activeRun = run && run.text === source ? run : null;
  const documentRun = activeRun?.document ?? null;
  const result = useMemo(() => {
    if (!activeRun) return null;
    if (activeRun.document) {
      return { hits: activeRun.document.hits, entities: activeRun.document.entities };
    }
    const res = anonymize(source, ledger, strict, activeRun.ner?.entities ?? []);
    return {
      hits: res.hits,
      entities: entitiesFromHits(res.hits, res.occurrences, source),
    };
  }, [activeRun, ledger, source, strict]);
  const reviewEntities = useMemo(() => result?.entities ?? [], [result]);
  const localHits = useMemo(() => {
    const tokens = new Set(reviewEntities.map((entity) => entity.token));
    return (result?.hits ?? []).filter((hit) => tokens.has(hit.token));
  }, [result, reviewEntities]);
  const sourcePages = useMemo(() => {
    if (!activeRun) return [];
    if (activeRun.document) {
      return activeRun.document.analysis.pageText.map((text, index) => ({ index, text }));
    }
    return [{ index: 0, text: source }];
  }, [activeRun, source]);
  const review = useMemo(
    () => projectReview(sourcePages, reviewEntities, overrides),
    [sourcePages, reviewEntities, overrides],
  );
  const reviewedText = review.text;
  const enabledEntities = useMemo(
    () => reviewEntities.filter((entity) => isEntityEnabled(entity, overrides)),
    [reviewEntities, overrides],
  );
  const activeHits = useMemo(() => {
    const tokens = new Set(enabledEntities.map((entity) => entity.token));
    return localHits.filter((hit) => tokens.has(hit.token));
  }, [enabledEntities, localHits]);
  const visibleEntities = useMemo(
    () => filterEntities(reviewEntities, { kind: kindFilter, source: sourceFilter, query }),
    [reviewEntities, kindFilter, sourceFilter, query],
  );
  const selectedEntities = useMemo(
    () => selectEntities(reviewEntities, overrides),
    [reviewEntities, overrides],
  );
  const exportState = useMemo(
    () =>
      buildExportState({
        source,
        analyzedSource: activeRun?.text ?? "",
        reviewedText,
        entities: reviewEntities,
        overrides,
        showOriginals,
        analyzing,
        fileName: fileName || undefined,
      }),
    [source, activeRun, reviewedText, reviewEntities, overrides, showOriginals, analyzing, fileName],
  );
  const modelHits = (activeRun?.ner?.entities ?? []).filter(
    (e) => e.end > e.start && e.source !== "regex",
  );
  const totalMs = activeRun?.ner?.ms ?? 0;
  const settingsChanged = Boolean(activeRun?.ner && activeRun.threshold !== threshold);
  const isImageDocument = Boolean(
    documentRun && documentRun.analysis.sourceKind === "image" && file,
  );

  function markEdited() {
    setCopied(false);
    setLogged(false);
    setHistoryNote("");
  }

  function updateOverrides(update: (current: ReviewOverrides) => ReviewOverrides) {
    if (analyzing || rendering) return;
    setOverrides(update);
    markEdited();
  }

  function toggleEntitySelection(entity: DocumentEntity) {
    updateOverrides((current) => toggleEntity(current, entity));
  }

  function toggleOccurrenceSelection(entity: DocumentEntity, occurrenceId: string) {
    updateOverrides((current) => toggleOccurrence(current, entity, occurrenceId));
  }

  function bulkSelection(enabled: boolean) {
    updateOverrides((current) => bulkSetEnabled(current, visibleEntities, enabled));
  }

  function allSelection(enabled: boolean) {
    updateOverrides((current) => bulkSetEnabled(current, reviewEntities, enabled));
  }

  function resetSelection() {
    updateOverrides(() => resetOverrides());
  }

  function selectOccurrence(occurrenceId: string) {
    setSelectedOccurrenceId(occurrenceId);
    for (const entity of reviewEntities) {
      const occurrence = entity.occurrences.find((item) => item.id === occurrenceId);
      if (occurrence) {
        setActivePage(occurrence.page);
        break;
      }
    }
  }

  function addManualBox(rect: Rect) {
    if (analyzing || rendering) return;
    setRun((current) => {
      if (!current?.document || current.document.analysis.sourceKind !== "image") return current;
      const analysis = current.document.analysis;
      const { pages } = addManualRegion(analysis.pages, 0, rect);
      return {
        ...current,
        document: { ...current.document, analysis: { ...analysis, pages } },
      };
    });
    setCopied(false);
    setLogged(false);
    setHistoryNote("");
  }

  function removeManualBox(regionId: string) {
    if (analyzing || rendering) return;
    setRun((current) => {
      if (!current?.document || current.document.analysis.sourceKind !== "image") return current;
      const analysis = current.document.analysis;
      const pages = removeManualRegion(analysis.pages, 0, regionId);
      return {
        ...current,
        document: { ...current.document, analysis: { ...analysis, pages } },
      };
    });
    setCopied(false);
    setLogged(false);
    setHistoryNote("");
  }

  async function copyText() {
    if (!activeRun || !reviewedText || !exportState.canExport) return;
    try {
      await navigator.clipboard.writeText(reviewedText);
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  }

  async function onFile(file: File) {
    const problem = readable(file);
    if (problem) {
      setFileError(problem);
      return;
    }
    resetAnalysis();
    ocrRequest.current?.abort();
    ocrRequest.current = null;
    pdfRequest.current?.abort();
    pdfRequest.current = null;
    setOcrBusy(false);
    setPdfBusy(false);
    setPdfError("");
    setPdfResult(null);
    setFileError("");
    setOcrNote("");
    setDocumentProgress("");
    setPreviewUrl(URL.createObjectURL(file));
    if (isOcrFile(file)) {
      // PDF pages and images go through the geometry pipeline in runAnalysis.
      setSource("");
      setFile(file);
      setFileName(file.name);
      setFileSize(file.size);
      setLogged(false);
      setHistoryNote("");
      return;
    }
    const controller = new AbortController();
    ocrRequest.current = controller;
    setOcrBusy(true);
    try {
      const text = await extractText(
        file,
        (progress) => {
          if (ocrRequest.current !== controller) return;
          setOcrNote(`${file.name} · ${ocrStageLabel(progress.stage, progress.page, progress.pages)}…`);
        },
        controller.signal,
      );
      if (ocrRequest.current !== controller) return;
      setSource(text);
      setFile(file);
      setFileName(file.name);
      setFileSize(file.size);
      setLogged(false);
      setHistoryNote("");
      setFileError("");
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

  // Optional: send the source to the local Python service. That service only
  // blurs faces and keeps raw OCR text in the PDF text layer, so it is offered
  // as a separate download and never replaces the in-browser redaction export.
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
      if (pdfRequest.current !== controller) return;
      setPdfResult(result);
    } catch (err) {
      if (isAbortError(err)) return;
      setPdfError(err instanceof Error ? err.message : "PDF anonymisation failed.");
    } finally {
      if (pdfRequest.current === controller) {
        pdfRequest.current = null;
        setPdfBusy(false);
      }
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
    resetAnalysis();
    ocrRequest.current?.abort();
    ocrRequest.current = null;
    pdfRequest.current?.abort();
    pdfRequest.current = null;
    setOcrBusy(false);
    setPdfBusy(false);
    setPdfError("");
    setPdfResult(null);
    setSource("");
    setFile(null);
    setPreviewUrl(null);
    setFileName("");
    setFileSize(0);
    setFileError("");
    setOcrNote("");
    setDocumentProgress("");
    setLogged(false);
    setHistoryNote("");
  }

  async function commit() {
    if ((!source.trim() && !file) || !activeRun || analyzing || saving || showOriginals) return;
    const title = fileName || source.replace(/\s+/g, " ").slice(0, 48) || "Pasted text";
    const fresh = activeHits.filter((h) => !ledger.some((p) => p.token === h.token));
    remember(activeHits);
    record(
      {
        kind: "document",
        title,
        entities: activeHits.length,
      },
      fresh.length,
      true,
    );
    setSaving(true);
    setHistoryNote("");
    try {
      const keepOriginal = useVault.getState().keepDocumentOriginals;
      if (documentRun) {
        if (!file) throw new Error("The original file is no longer available.");
        const entities = sanitizeHistoryEntities(selectedEntities, keepOriginal);
        const recordData = makeRecordForAnalyzed({
          id: documentRun.recordId,
          name: title,
          file,
          sourceKind: sourceKindFor(file, fileName),
          analysis: documentRun.analysis,
          keepOriginal,
        });
        const pages = sanitizeHistoryPages(documentRun.analysis.pages, keepOriginal);
        setDocumentProgress("Rendering anonymized document…");
        const rendered = await renderDocumentOutput(
          file,
          documentRun.analysis,
          entities,
          {
            onProgress: (progress) =>
              setDocumentProgress(
                progress.stage === "assembling"
                  ? "Assembling anonymized PDF…"
                  : progress.page
                    ? `Redacting page ${progress.page} of ${progress.pages}`
                    : "Rendering document…",
              ),
          },
        );
        await saveDocument({
          record: {
            ...recordData,
            status: "ready",
            entityCount: entities.filter((entity) =>
              entity.occurrences.some((occurrence) => occurrence.enabled),
            ).length,
          },
          pages,
          entities,
          blobs: {
            output: rendered.blob,
            ...(keepOriginal ? { original: file } : {}),
          },
        });
      } else {
        await saveAnonymizedPass({
          name: title,
          source,
          anonymized: reviewedText,
          hits: localHits,
          disabled: overrides.disabledTokens,
          entities: selectedEntities,
          file,
          keepOriginal,
        });
      }
      setLogged(true);
      setHistoryNote("Saved to History");
    } catch (err) {
      setHistoryNote(
        err instanceof Error ? err.message : "Could not save this document to History.",
      );
    } finally {
      setSaving(false);
      setDocumentProgress("");
    }
  }

  async function download() {
    if (!activeRun || rendering || !exportState.canExport) return;
    if (documentRun) {
      if (!file) return;
      setRendering(true);
      setDocumentProgress("Rendering anonymized document…");
      try {
        const rendered = await renderDocumentOutput(
          file,
          documentRun.analysis,
          selectedEntities,
          {
            onProgress: (progress) =>
              setDocumentProgress(
                progress.stage === "assembling"
                  ? "Assembling anonymized PDF…"
                  : progress.page
                    ? `Redacting page ${progress.page} of ${progress.pages}`
                    : "Rendering document…",
              ),
          },
        );
        const ext = rendered.mime === "application/pdf" ? "pdf" : "png";
        const base = (fileName || "anonymized").replace(/\.\w+$/, "");
        downloadBlob(rendered.blob, `${base}.anonymized.${ext}`);
      } catch (err) {
        setHistoryNote(err instanceof Error ? err.message : "Could not render the document.");
      } finally {
        setRendering(false);
        setDocumentProgress("");
      }
      return;
    }
    const blob = new Blob([reviewedText], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = exportState.filename;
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
              resetAnalysis();
              ocrRequest.current?.abort();
              ocrRequest.current = null;
              pdfRequest.current?.abort();
              pdfRequest.current = null;
              setOcrBusy(false);
              setPdfBusy(false);
              setPdfError("");
              setPdfResult(null);
              setSource(SAMPLE);
              setFile(null);
              setPreviewUrl(null);
              setFileName("intake-note.txt");
              setFileSize(0);
              setFileError("");
              setOcrNote("");
              setLogged(false);
              setHistoryNote("");
            }}
            className="rounded-full px-4 py-2 text-sm text-muted transition-colors hover:bg-raised/60 hover:text-fg"
          >
            Load a sample
          </button>
          <button
            type="button"
            onClick={() => void commit()}
            disabled={
              !activeRun || analyzing || saving || rendering || showOriginals || (!source.trim() && !file)
            }
            title={showOriginals ? "Hide originals to count this pass." : undefined}
            className="rounded-full bg-fg px-4 py-2 text-sm text-ink disabled:opacity-40"
          >
            {saving ? "Saving…" : logged ? "Recorded" : "Count this pass"}
          </button>
        </div>
      </div>

      <div className="px-6 pb-3 md:px-10">
        <GroqPanel
          open={groqOpen}
          onToggleOpen={() => setGroqOpen((open) => !open)}
          models={groqModels}
          fetching={groqFetching}
          error={groqError}
          onFetchModels={() => void fetchGroqModels()}
        />
      </div>

      {historyNote && (
        <p
          role="status"
          className="px-6 pb-2 text-[11px] text-muted md:px-10"
        >
          {historyNote}
        </p>
      )}

      <div className="grid min-h-0 flex-1 auto-rows-max overflow-y-auto lg:auto-rows-fr lg:grid-cols-[1fr_1fr] lg:overflow-hidden">
        <section
          className="relative flex flex-col border-b border-line/60 lg:min-h-0 lg:border-r lg:border-b-0"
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
            <span className="flex items-center gap-2">
              Source
              {groqReady && (
                <span className="rounded-full bg-amber-400/10 px-1.5 py-0.5 text-[9px] normal-case text-amber-400">
                  sent to Groq
                </span>
              )}
            </span>
            {(source || file) && (
              <button
                type="button"
                onClick={clearSource}
                className="text-muted normal-case hover:text-fg"
              >
                Clear
              </button>
            )}
          </div>
          {fileName && (source || file) && (
            <div className="mx-6 mb-3 flex items-center gap-2 self-start rounded-lg bg-raised/60 px-2.5 py-1.5 text-[12px]">
              <MarkUpload className="size-3.5 text-muted" />
              <span className="max-w-[16rem] truncate text-fg">{fileName}</span>
              {fileSize > 0 && <span className="text-faint">{formatSize(fileSize)}</span>}
            </div>
          )}
          {previewUrl && file && (isImageFile(file) || isPdfFile(file)) && (
            <div className="mx-6 mb-3 overflow-hidden rounded-lg bg-raised/60">
              <div className="flex items-center gap-2 border-b border-line/40 px-3 py-2 text-[11px] uppercase text-faint">
                <MarkFileText className="size-3.5" />
                <span>Source preview</span>
              </div>
              {isImageFile(file) ? (
                <img
                  src={previewUrl}
                  alt={`Source preview of ${fileName}`}
                  className="max-h-64 w-full bg-bg object-contain p-2"
                />
              ) : (
                <iframe
                  src={previewUrl}
                  className="h-64 w-full border-none bg-bg"
                  title={`Source preview of ${fileName}`}
                />
              )}
            </div>
          )}
          {(ocrBusy || ocrNote) && (
            <div className="mx-6 mb-3 flex items-center justify-between gap-3 rounded-lg bg-raised/60 px-3 py-2 text-[12px] text-muted">
              <p role="status">{ocrNote || "Preparing OCR?"}</p>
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
          {documentProgress && !fileError && (
            <p
              role="status"
              className="mx-6 mb-3 rounded-lg bg-raised/60 px-3 py-2 text-[12px] text-muted"
            >
              {documentProgress}
            </p>
          )}
          {file && isPdfApiFile(file) && (
            <div className="mx-6 mb-3 rounded-lg bg-raised/60 px-3 py-2.5 text-[12px]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-fg">Optional: face-blurred PDF (local Python service)</div>
                  <div className="mt-0.5 text-faint">
                    Only faces are blurred by the Python service. Its PDF text layer is raw OCR
                    text, not anonymised — use the in-browser anonymized copy for text redaction.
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
                  {pdfResult.summary.pages} page(s) · {pdfResult.summary.faces} face(s) detected
                  and blurred{" · "}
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
                pdfResult.summary.warnings.filter(
                  (warning) => !warning.includes("raw OCR text") && !warning.includes("not anonymised"),
                )
                  .length > 0 && (
                  <ul className="mt-1 list-disc pl-4 text-[12px] text-danger">
                    {pdfResult.summary.warnings
                      .filter((warning) => !warning.includes("raw OCR text") && !warning.includes("not anonymised"))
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
              {pdfResult && pdfPreviewUrl && (
                <iframe
                  src={pdfPreviewUrl}
                  className="mt-2 h-64 w-full rounded-lg border border-line/60 bg-bg"
                  title={`Preview of ${pdfResult.filename}`}
                />
              )}
              {pdfError && (
                <p role="alert" className="mt-2 text-danger">
                  {pdfError}
                </p>
              )}
            </div>
          )}
          <div className="flex flex-1 flex-col">
            {!source && !file && (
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
                const value = e.target.value;
                if (!value) {
                  clearSource();
                  return;
                }
                resetAnalysis();
                setSource(value);
                setFile(null);
                setLogged(false);
                setHistoryNote("");
                setFileError("");
              }}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  (source.trim() || file)
                ) {
                  e.preventDefault();
                  if (!analyzing) void runAnalysis();
                }
              }}
              aria-label="Source text"
              placeholder={
                source ? "" : file ? "Press Enter or click Anonymize to analyze this file." : "Or paste text, then press Enter…"
              }
              className={`resize-none bg-transparent px-6 text-left text-sm leading-relaxed text-fg outline-none placeholder:text-center placeholder:text-faint ${
                source || file ? "min-h-64 flex-1 pb-6" : "min-h-16 pb-8"
              }`}
            />
          </div>
          {(source || file) && (
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line/60 px-6 py-3">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-faint">
                <kbd className="rounded bg-raised/80 px-1.5 py-0.5 font-mono text-[10px] text-muted">
                  Enter
                </kbd>
                <span>anonymize</span>
                <span className="text-faint/50">·</span>
                <kbd className="rounded bg-raised/80 px-1.5 py-0.5 font-mono text-[10px] text-muted">
                  Shift
                </kbd>
                <span>+</span>
                <kbd className="rounded bg-raised/80 px-1.5 py-0.5 font-mono text-[10px] text-muted">
                  Enter
                </kbd>
                <span>new line</span>
              </div>
              <div className="flex items-center gap-2">
                {analyzing && (
                  <button
                    type="button"
                    onClick={cancelAnalysis}
                    className="inline-flex items-center gap-1 rounded-full border border-line/70 px-3 py-1.5 text-xs text-muted transition-colors hover:border-muted hover:text-fg"
                  >
                    <X className="size-3.5" />
                    Cancel
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void runAnalysis()}
                  disabled={analyzing || (!source.trim() && !file)}
                  aria-keyshortcuts="Enter"
                  className="inline-flex items-center gap-2 rounded-full bg-fg px-4 py-2 text-sm font-semibold text-ink transition-opacity disabled:opacity-50"
                >
                  {analyzing ? (
                    <>
                      <Loader2 className="size-4 animate-spin" />
                      Anonymizing…
                    </>
                  ) : (
                    <>
                      {activeRun ? "Re-anonymize" : "Anonymize"}
                      <CornerDownLeft className="size-4" aria-hidden />
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
          {dragOver && (
            <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-xl bg-bg/85 text-sm text-fg">
              Drop to load the file
            </div>
          )}
        </section>

        <section className="flex flex-col lg:min-h-0">
          <div className="flex items-center justify-between gap-3 px-6 py-3 text-xs tracking-wide text-faint uppercase">
            <span className="flex items-center gap-2">
              Reviewed copy
              {activeRun && (
                <ServicePill
                  state={service}
                  model={activeRun.ner?.model}
                  scanning={analyzing}
                />
              )}
            </span>
            <div className="flex items-center gap-3">
              {activeRun && review.totalValues > 0 && (
                <button
                  type="button"
                  role="switch"
                  aria-checked={showOriginals}
                  onClick={() => setShowOriginals((value) => !value)}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] normal-case transition-colors ${
                    showOriginals
                      ? "border-amber-400/50 bg-amber-400/10 text-amber-400"
                      : "border-line/70 text-muted hover:border-muted hover:text-fg"
                  }`}
                >
                  <span
                    className={`inline-block size-2 rounded-full ${showOriginals ? "bg-amber-400" : "bg-faint"}`}
                  />
                  {showOriginals ? "Showing originals" : "Show originals"}
                </button>
              )}
              <button
                type="button"
                onClick={() => void copyText()}
                disabled={!activeRun || analyzing || rendering || !exportState.canExport}
                title={exportState.canExport ? "Copy the reviewed anonymized text" : exportState.reason}
                className="text-muted normal-case hover:text-fg disabled:opacity-40"
              >
                {copied ? "Copied" : "Copy"}
              </button>
              <button
                type="button"
                onClick={() => void download()}
                disabled={!activeRun || analyzing || rendering || !exportState.canExport}
                title={exportState.canExport ? "Download the reviewed copy" : exportState.reason}
                className="text-muted normal-case hover:text-fg disabled:opacity-40"
              >
                {rendering ? "Rendering…" : "Download"}
              </button>
            </div>
          </div>

          {activeRun && (
            <div className="space-y-2 px-6 pb-3 text-[11px] text-faint">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="inline-flex items-center gap-1.5">
                  <span className="inline-block size-1.5 rounded-full bg-lime" />
                  Rules
                </span>
                <span aria-hidden className="text-faint/50">
                  →
                </span>
                {analyzing ? (
                  <span className="inline-flex items-center gap-1.5 text-lime">
                    <span className="inline-block size-1.5 animate-pulse rounded-full bg-lime" />
                    Scanning {groqReady ? "local model + Groq" : "local model"}…
                  </span>
                ) : activeRun.phase === "cancelled" ? (
                  <span className="text-amber-400">
                    Model scan cancelled — showing rules-only result
                  </span>
                ) : activeRun.localFailure === "offline" || activeRun.localFailure === "timeout" ? (
                  <span className="text-amber-400">
                    {activeRun.localFailure === "offline"
                      ? "Local model offline"
                      : "Local model timed out"}{" "}
                    — showing rules-only result
                  </span>
                ) : activeRun.localFailure === "error" ? (
                  <span className="text-amber-400">
                    Local model scan failed — showing rules-only result
                  </span>
                ) : activeRun.ner && !activeRun.ner.online ? (
                  <span className="text-amber-400">
                    Local model offline — showing rules-only result
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-fg">
                    <span className="inline-block size-1.5 rounded-full bg-lime" />
                    Model complete
                  </span>
                )}
              </div>
              {activeRun.groqFailure && !analyzing && (
                <p role="status" className="text-amber-400">
                  Groq scan failed: {activeRun.groqFailure}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <span>
                  <span className="text-fg">{review.enabledValues}</span> of{" "}
                  {review.totalValues} values hidden
                </span>
                <span>
                  <span className="text-fg">{review.enabledOccurrences}</span> of{" "}
                  {review.totalOccurrences} occurrences
                </span>
                {modelHits.length > 0 && (
                  <span>
                    <span className="text-fg">{modelHits.length}</span> model{" "}
                    {modelHits.length === 1 ? "span" : "spans"}
                  </span>
                )}
                {totalMs > 0 && <span>{Math.round(totalMs)} ms detection</span>}
                {activeRun.ner?.device &&
                  activeRun.ner.device !== "unknown" &&
                  activeRun.ner.device !== "none" && <span>{activeRun.ner.device}</span>}
                {settingsChanged && (
                  <span className="text-amber-400">
                    Threshold changed — press Enter to re-run
                  </span>
                )}
                <label className="ml-auto flex items-center gap-2 normal-case">
                  <span>threshold</span>
                  <input
                    type="range"
                    min={0.1}
                    max={0.95}
                    step={0.05}
                    value={threshold}
                    disabled={analyzing}
                    onChange={(e) => setThreshold(Number(e.target.value))}
                    className="w-24 accent-lime"
                    aria-label="Detection confidence threshold"
                  />
                  <span className="w-8 tabular-nums text-fg">{threshold.toFixed(2)}</span>
                </label>
              </div>
              {activeRun && !analyzing && !exportState.canExport && (
                <p className="text-[11px] text-amber-400" role="status">
                  Export unavailable: {exportState.reason}
                </p>
              )}
            </div>
          )}

          {activeRun ? (
            <ReviewPanel
              review={review}
              entities={reviewEntities}
              overrides={overrides}
              kindFilter={kindFilter}
              sourceFilter={sourceFilter}
              onKindFilter={setKindFilter}
              onSourceFilter={setSourceFilter}
              query={query}
              onQuery={setQuery}
              onBulk={bulkSelection}
              onAll={allSelection}
              onReset={resetSelection}
              onToggleEntity={toggleEntitySelection}
              onToggleOccurrence={toggleOccurrenceSelection}
              selectedOccurrenceId={selectedOccurrenceId}
              onSelectOccurrence={selectOccurrence}
              activePage={Math.min(activePage, Math.max(0, review.pages.length - 1))}
              onPageChange={setActivePage}
              showOriginals={showOriginals}
              busy={analyzing || rendering || saving}
              preview={
                documentRun && file ? (
                  <PageReview
                    file={file}
                    pages={documentRun.analysis.pages}
                    entities={selectedEntities}
                    activePage={Math.min(
                      activePage,
                      Math.max(0, documentRun.analysis.pages.length - 1),
                    )}
                    onPageChange={setActivePage}
                    selectedOccurrenceId={selectedOccurrenceId}
                    onSelectOccurrence={selectOccurrence}
                    busy={analyzing || rendering || saving}
                    onAddManual={isImageDocument ? addManualBox : undefined}
                    onRemoveManual={isImageDocument ? removeManualBox : undefined}
                  />
                ) : undefined
              }
            />
          ) : (
            <div className="flex min-h-64 flex-1 flex-col items-center justify-center px-6 pb-6 text-center text-sm text-faint">
              <p>
                {source.trim()
                  ? "Press Enter or click Anonymize to review detected spans side by side."
                  : file
                    ? "Press Enter or click Anonymize to analyze this file."
                    : "The reviewed anonymized copy appears here."}
              </p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

/** Detection backend badge: which model answered, or that the regex fallback is in use. */
function ServicePill({
  state,
  model,
  scanning,
}: {
  state: "checking" | "online" | "offline";
  model?: string;
  scanning: boolean;
}) {
  const label = scanning
    ? "scanning model"
    : state === "checking"
      ? "checking model"
      : state === "online"
        ? (model ?? "model").replace(/\b(?:nemo|kryptos)-moroccan:/g, "")
        : "regex fallback";
  const dot = scanning
    ? "bg-lime"
    : state === "online"
      ? "bg-lime"
      : state === "offline"
        ? "bg-amber-400"
        : "bg-faint";
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5 normal-case tracking-normal">
      <span
        className={`inline-block size-1.5 shrink-0 rounded-full ${dot} ${scanning ? "animate-pulse" : ""}`}
      />
      <span className="max-w-[16rem] truncate text-[10px] text-faint" title={label}>
        {label}
      </span>
    </span>
  );
}
