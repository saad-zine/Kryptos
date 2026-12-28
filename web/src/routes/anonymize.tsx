import { createFileRoute } from "@tanstack/react-router";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  CornerDownLeft,
  Copy,
  Download,
  FileDown,
  FileInput,
  FileText,
  History,
  Image as ImageIcon,
  Loader2,
  Paperclip,
  ScanFace,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Type,
  Upload,
  X,
} from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EntityPanel, type ReviewEntity } from "@/components/anonymize/entity-panel";
import { FreeTierBar } from "@/components/free-tier";
import { GroqPanel } from "@/components/anonymize/groq-panel";
import { ImageReview } from "@/components/anonymize/image-review";
import { PdfReview } from "@/components/anonymize/pdf-review";
import { ProgressCard } from "@/components/anonymize/progress-card";
import { TermsPanel } from "@/components/anonymize/terms-panel";
import {
  Popover,
  PopoverPortal,
  PopoverPositioner,
  PopoverPopup,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { downloadBlob } from "@/lib/blur";
import {
  SAMPLE,
  anonymize,
  type EntityKind,
  type Hit,
  type NerSpan,
} from "@/lib/anonymize";
import {
  applyDecisionsToEntities,
  applyDecisionsToText,
  decisionFor,
  defaultReplacementForKind,
  disabledTokens,
  effectiveKind,
  isRedacted,
  previewSegments,
  replacementFor,
  setCategoryDecision,
  type DecisionMap,
  type EntityDecision,
} from "@/lib/anonymize-decisions";
import {
  auditReportFilename,
  buildAuditReport,
  formatAuditReport,
} from "@/lib/audit-report";
import {
  GROQ_MODELS,
  checkService,
  configuredGroq,
  detectHostedDocumentSpans,
  detectPii,
  type DetectBundle,
} from "@/lib/detect";
import { hostedCapabilities, quotaSnapshot, useQuotaStore } from "@/lib/quota-client";
import { HOSTED_DETECT_MAX_CHARS } from "@/lib/relay-provider";
import { anonymizeAnalyzedDocument } from "@/lib/document-detect";
import { saveAnonymizedPass } from "@/lib/document-history";
import { suppressedValues } from "@/lib/feedback";
import {
  addManualRegion,
  removeManualRegion,
} from "@/lib/document-image";
import {
  newDocumentId,
  type DocumentEntity,
  type DocumentRecord,
  type Rect,
} from "@/lib/document-model";
import { renderDocumentOutput, type RenderProgress } from "@/lib/document-render";
import { isAbortError } from "@/lib/docling";
import { ACCEPT, extractText, formatSize, readable } from "@/lib/files";
import {
  sanitizeHistoryEntities,
  sanitizeHistoryPages,
} from "@/lib/history-sanitize";
import { isOcrFile } from "@/lib/ocr";
import {
  anonymizeToPdf,
  isPdfApiFile,
  type PdfAnonymizationResult,
} from "@/lib/pdf-api";
import {
  analyzeDocument,
  buildAnalyzedFromBundle,
  makeRecordForAnalyzed,
  sourceKindFor,
  type AnalyzedDocument,
} from "@/lib/pdf-pipeline";
import { relayModels } from "@/lib/relay";
import { scanResidualRisk } from "@/lib/residual-risk";
import { useVault } from "@/lib/store";
import {
  deleteDocument,
  getDocumentBundle,
  listDocuments,
  pruneDocuments,
  saveDocument,
} from "@/lib/document-store";

export const Route = createFileRoute("/anonymize")({ component: Anonymize });

type RunPhase = "done" | "cancelled";

type DocumentRun = {
  analysis: AnalyzedDocument;
  output: string;
  hits: Hit[];
  entities: DocumentEntity[];
  fileName: string;
  recordId: string;
};

type AnonymizeRun = {
  /** Source text this run belongs to; stale runs are never applied to new text. */
  text: string;
  threshold: number;
  strict: boolean;
  ner: DetectBundle | null;
  phase: RunPhase;
  /** Values suppressed at scan time; snapshot so in-run keeps stay reviewable. */
  suppressed?: string[];
  /** Run was detected with Groq only (no regex rules, glossary or local model). */
  groqOnly?: boolean;
  document?: DocumentRun;
};

type ProgressState = {
  step: "reading" | "detecting" | "review";
  detail?: string;
  percent?: number;
};

type HistoryNote = { text: string; tone: "ok" | "error" };

function exportLabel(progress: RenderProgress) {
  if (progress.stage === "assembling") return "Assembling anonymized PDF…";
  if (progress.stage === "redacting") {
    return progress.page
      ? `Redacting page ${progress.page} of ${progress.pages}`
      : "Redacting document";
  }
  return progress.page
    ? `Rendering page ${progress.page} of ${progress.pages}`
    : "Rendering document";
}

function countOccurrences(text: string, needle: string) {
  if (!needle) return 0;
  return text.split(needle).length - 1;
}

function detectionDetail(hasGroq: boolean, pureLlm: boolean, hosted = false) {
  if (pureLlm) return "Pure LLM · Groq only";
  if (hasGroq) return "Rules, local model and Groq";
  return hosted ? "Rules, local model and free hosted detector" : "Rules and local model";
}

function Anonymize() {
  const [source, setSource] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileName, setFileName] = useState("");
  const [fileSize, setFileSize] = useState(0);
  const [fileError, setFileError] = useState("");
  const [dragOver, setDragOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const ledger = useVault((s) => s.ledger);
  const remember = useVault((s) => s.remember);
  const record = useVault((s) => s.record);
  const strict = useVault((s) => s.strict);
  const setStrict = useVault((s) => s.setStrict);
  const threshold = useVault((s) => s.threshold);
  const setThreshold = useVault((s) => s.setThreshold);
  const groqKey = useVault((s) => s.anonymizeGroqKey);
  const groqModel = useVault((s) => s.anonymizeGroqModel);
  const groqEnabled = useVault((s) => s.anonymizeGroqEnabled);
  const groqOnlySetting = useVault((s) => s.anonymizeGroqOnly);
  const glossary = useVault((s) => s.glossary);
  const suppressed = useVault((s) => s.suppressed);

  const [run, setRun] = useState<AnonymizeRun | null>(null);
  const [decisions, setDecisions] = useState<DecisionMap>({});
  const [analyzing, setAnalyzing] = useState(false);
  const [progress, setProgress] = useState<ProgressState | null>(null);
  const [service, setService] = useState<"checking" | "online" | "offline">("checking");
  const [showOriginal, setShowOriginal] = useState(false);
  const [pdfView, setPdfView] = useState<"visual" | "text">("visual");
  const [activeToken, setActiveToken] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [logged, setLogged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [historyNote, setHistoryNote] = useState<HistoryNote | null>(null);
  const [exportProgress, setExportProgress] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [workspaceAdvancedOpen, setWorkspaceAdvancedOpen] = useState(false);
  const [groqOpen, setGroqOpen] = useState(false);
  const [groqModels, setGroqModels] = useState<string[]>(GROQ_MODELS);
  const [groqFetching, setGroqFetching] = useState(false);
  const [groqError, setGroqError] = useState("");
  const [pdfBusy, setPdfBusy] = useState(false);
  const [pdfError, setPdfError] = useState("");
  const [pdfResult, setPdfResult] = useState<PdfAnonymizationResult | null>(null);
  const [tab, setTab] = useState<"review" | "history" | "terms">("review");
  const [historyDocs, setHistoryDocs] = useState<DocumentRecord[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const retention = useVault((s) => s.historyRetentionDays);

  const runSeq = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const pdfRequest = useRef<AbortController | null>(null);
  const copyTimer = useRef<number | null>(null);
  const reduceMotion = useReducedMotion() ?? false;

  const groqConfig = configuredGroq(groqEnabled, groqKey, groqModel);
  const groqReady = groqConfig !== null;
  const groqOnly = groqEnabled && groqOnlySetting;
  const hostedDetect = useQuotaStore((s) => s.capabilities.hostedDetect);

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
      pdfRequest.current?.abort();
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    },
    [],
  );

  function cancelPending() {
    abortRef.current?.abort();
    abortRef.current = null;
    runSeq.current += 1;
    setAnalyzing(false);
    setProgress(null);
  }

  function clearAll() {
    cancelPending();
    pdfRequest.current?.abort();
    pdfRequest.current = null;
    setPdfBusy(false);
    setPdfError("");
    setPdfResult(null);
    setRun(null);
    setSource("");
    setFile(null);
    setFileName("");
    setFileSize(0);
    setFileError("");
    setDecisions({});
    setShowOriginal(false);
    setPdfView("visual");
    setActiveToken(null);
    setCopied(false);
    setLogged(false);
    setHistoryNote(null);
    setExportProgress(null);
    setWorkspaceAdvancedOpen(false);
  }

  function resetReview() {
    const vault = useVault.getState();
    for (const entity of reviewEntities) {
      if (!isRedacted(decisions, entity.token)) vault.unsuppressValue(entity.value);
    }
    setDecisions({});
    setActiveToken(null);
    setCopied(false);
    setLogged(false);
    setHistoryNote(null);
  }

  function touchReview() {
    setCopied(false);
    setLogged(false);
    setHistoryNote(null);
  }

  function removeAttachedFile() {
    setFile(null);
    setFileName("");
    setFileSize(0);
    setFileError("");
  }

  const refreshHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      if (retention > 0) await pruneDocuments(retention);
      setHistoryDocs(await listDocuments());
    } catch {
      /* history list is best-effort */
    } finally {
      setHistoryLoading(false);
    }
  }, [retention]);

  useEffect(() => {
    if (tab !== "history") return;
    void refreshHistory();
  }, [tab, retention, refreshHistory]);

  // Mask one page copy the way the export does: redacted values become their
  // label (custom replacement or fake), kept values stay as written.
  function maskedPageText(pageText: string, entities: DocumentEntity[], decisions: DecisionMap) {
    let text = pageText;
    for (const entity of entities) {
      if (decisionFor(decisions, entity.token).redact === false || !entity.value) continue;
      text = text.split(entity.value).join(replacementFor(entity, decisionFor(decisions, entity.token)));
    }
    return text;
  }

  function decisionsFromEntities(entities: DocumentEntity[]): DecisionMap {
    const decisions: DecisionMap = {};
    for (const entity of entities) {
      if (entity.occurrences.length === 0) continue;
      const kept = !entity.occurrences.some((occurrence) => occurrence.enabled);
      const replacement = entity.replacement?.trim();
      if (!kept && !replacement) continue;
      decisions[entity.token] = {
        redact: !kept,
        ...(replacement ? { replacement } : {}),
      };
    }
    return decisions;
  }

  /** Reopen a saved document in the workspace from its retained original. */
  async function loadFromHistory(id: string) {
    cancelPending();
    pdfRequest.current?.abort();
    pdfRequest.current = null;
    setPdfBusy(false);
    setPdfError("");
    setPdfResult(null);
    setHistoryNote(null);
    try {
      const bundle = await getDocumentBundle(id);
      if (!bundle) throw new Error("That document is no longer in history.");
      const { record, pages, entities } = bundle;
      const decisions = decisionsFromEntities(entities);
      const hits = entities
        .map((entity) => {
          const first = entity.occurrences[0];
          const source =
            first?.source === "model" ||
            first?.source === "regex" ||
            first?.source === "groq" ||
            first?.source === "glossary"
              ? first.source
              : undefined;
          return {
            token: entity.token,
            value: entity.value,
            kind: entity.kind,
            source,
            score: first?.score,
          };
        });
      const resetBase = () => {
        setRun(null);
        setSource("");
        setFile(null);
        setFileName("");
        setFileSize(0);
        setFileError("");
        setDecisions({});
        setActiveToken(null);
        setShowOriginal(false);
        setPdfView("visual");
        setCopied(false);
        setLogged(false);
        setExportProgress(null);
        setWorkspaceAdvancedOpen(false);
      };
      if (!bundle.original) {
        // Text-only passes keep just the anonymized output; the original was
        // not retained, so there is nothing to re-open.
        setHistoryNote({
          text: "Original wasn't retained — enable “Keep originals in history” before saving to reopen a document.",
          tone: "error",
        });
        return;
      }
      if (record.sourceKind === "text") {
        const text = await bundle.original.text();
        resetBase();
        setSource(text);
        setFileName(record.name);
        setFileSize(record.size);
        setDecisions(decisions);
        setRun({ text, threshold, strict, ner: null, phase: "done" });
        return;
      }
      const blob = bundle.original;
      const file =
        blob instanceof File ? blob : new File([blob], record.name, { type: blob.type || record.mime });
      const analysis = buildAnalyzedFromBundle(
        record.sourceKind === "image" ? "image" : "pdf",
        pages,
      );
      const output = analysis.pageText
        .map((pageText) => maskedPageText(pageText, entities, decisions))
        .join("\n\n");
      resetBase();
      setFile(file);
      setFileName(record.name);
      setFileSize(record.size);
      setSource(analysis.text);
      setDecisions(decisions);
      setRun({
        text: analysis.text,
        threshold,
        strict,
        ner: null,
        phase: "done",
        document: {
          analysis,
          output,
          hits,
          entities,
          fileName: record.name,
          recordId: record.id,
        },
      });
    } catch (err) {
      setHistoryNote({
        text: err instanceof Error ? err.message : "Could not open that document.",
        tone: "error",
      });
    }
  }

  async function deleteFromHistory(id: string) {
    try {
      await deleteDocument(id);
      setHistoryDocs((current) => current.filter((doc) => doc.id !== id));
    } catch {
      /* ignore */
    }
  }

  async function startText() {
    const text = source;
    if (!text.trim() || analyzing) return;
    cancelPending();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++runSeq.current;
    const state = useVault.getState();
    const activeThreshold = state.threshold;
    const suppressedSnapshot = suppressedValues(state.suppressed);
    const groq = configuredGroq(
      state.anonymizeGroqEnabled,
      state.anonymizeGroqKey,
      state.anonymizeGroqModel,
    );
    const pureLlm = state.anonymizeGroqEnabled && state.anonymizeGroqOnly;
    const hosted = !groq && hostedCapabilities().hostedDetect;
    if (hosted && quotaSnapshot()?.anonymize.remaining === 0) {
      useQuotaStore.getState().openLimit("anonymize", "device");
      return;
    }
    setAnalyzing(true);
    setRun(null);
    setDecisions({});
    setActiveToken(null);
    setShowOriginal(false);
    setCopied(false);
    setLogged(false);
    setHistoryNote(null);
    setExportProgress(null);
    setProgress({
      step: "detecting",
      detail: detectionDetail(Boolean(groq), pureLlm, hosted),
    });
    try {
      const bundle = await detectPii(text, {
        threshold: activeThreshold,
        groq,
        groqOnly: pureLlm,
        hosted,
        signal: controller.signal,
      });
      if (seq !== runSeq.current || controller.signal.aborted) return;
      setRun({
        text,
        threshold: activeThreshold,
        strict: state.strict,
        ner: bundle,
        phase: "done",
        suppressed: suppressedSnapshot,
        groqOnly: pureLlm,
      });
      setService(bundle.online ? "online" : "offline");
      if (bundle.hostedError) {
        setHistoryNote({
          text: "The free hosted detector was unavailable, so built-in rules did the masking. Your run was not counted.",
          tone: "error",
        });
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setFileError(err instanceof Error ? err.message : "Could not analyze that text.");
      }
    } finally {
      if (seq === runSeq.current) {
        setAnalyzing(false);
        setProgress(null);
        abortRef.current = null;
      }
    }
  }

  async function processFile(target: File) {
    const problem = readable(target);
    if (problem) {
      setFileError(problem);
      return;
    }
    cancelPending();
    pdfRequest.current?.abort();
    pdfRequest.current = null;
    setPdfBusy(false);
    setPdfError("");
    setPdfResult(null);
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++runSeq.current;
    const state = useVault.getState();
    const activeThreshold = state.threshold;
    const suppressedSnapshot = suppressedValues(state.suppressed);
    const groq = configuredGroq(
      state.anonymizeGroqEnabled,
      state.anonymizeGroqKey,
      state.anonymizeGroqModel,
    );
    const pureLlm = state.anonymizeGroqEnabled && state.anonymizeGroqOnly;
    const hosted = !groq && hostedCapabilities().hostedDetect;
    if (hosted && quotaSnapshot()?.anonymize.remaining === 0) {
      abortRef.current = null;
      useQuotaStore.getState().openLimit("anonymize", "device");
      return;
    }
    setFile(target);
    setFileName(target.name);
    setFileSize(target.size);
    setFileError("");
    setSource("");
    setRun(null);
    setDecisions({});
    setActiveToken(null);
    setShowOriginal(false);
    setPdfView("visual");
    setCopied(false);
    setLogged(false);
    setHistoryNote(null);
    setExportProgress(null);
    setAnalyzing(true);
    setProgress({
      step: "reading",
      detail: isOcrFile(target) ? "Opening document" : "Reading file",
    });
    try {
      if (isOcrFile(target)) {
        const analysis = await analyzeDocument(target, {
          signal: controller.signal,
          onProgress: (update) => {
            if (seq !== runSeq.current) return;
            if (update.stage === "extracting") {
              setProgress({
                step: "reading",
                detail: update.page
                  ? `Reading page ${update.page} of ${update.pages}`
                  : "Reading document",
              });
            } else if (update.stage === "rendering") {
              setProgress({
                step: "reading",
                detail: update.page
                  ? `Preparing page ${update.page} of ${update.pages}`
                  : "Preparing pages",
              });
            } else if (update.stage === "recognizing") {
              setProgress({
                step: "reading",
                detail: update.page
                  ? `Recognizing text on page ${update.page} of ${update.pages}`
                  : "Recognizing text",
                percent:
                  typeof update.progress === "number"
                    ? Math.round(update.progress * 100)
                    : undefined,
              });
            } else {
              setProgress({ step: "reading", detail: "Mapping text" });
            }
          },
        });
        if (seq !== runSeq.current || controller.signal.aborted) return;
        setProgress({
          step: "detecting",
          detail: detectionDetail(Boolean(groq), pureLlm, hosted),
        });
        // Documents spend at most one hosted run: scan the first pages once
        // and reuse the spans for every page review pass.
        let hostedSpans: NerSpan[][] | undefined;
        if (hosted) {
          setProgress({ step: "detecting", detail: "Scanning pages with the free hosted detector" });
          hostedSpans = await detectHostedDocumentSpans(analysis.pageText, controller.signal);
          if (seq !== runSeq.current || controller.signal.aborted) return;
        }
        const detected = await anonymizeAnalyzedDocument(analysis, {
          strict: state.strict,
          threshold: activeThreshold,
          groq,
          groqOnly: pureLlm,
          hosted,
          hostedSpans,
          signal: controller.signal,
          prior: useVault.getState().ledger,
          suppressed: suppressedSnapshot,
          onProgress: (update) => {
            if (seq !== runSeq.current) return;
            if (analysis.pageCount > 1) {
              setProgress({
                step: "detecting",
                detail:
                  update.stage === "mapping"
                    ? `Placing boxes on page ${update.page} of ${update.pages}`
                    : `Scanning page ${update.page} of ${update.pages}`,
              });
            }
          },
        });
        if (seq !== runSeq.current || controller.signal.aborted) return;
        const id = newDocumentId();
        const output = detected.pageOutputs.join("\n\n");
        setSource(analysis.text);
        setRun({
          text: analysis.text,
          threshold: activeThreshold,
          strict: state.strict,
          ner: null,
          phase: "done",
          groqOnly: pureLlm,
          document: {
            analysis,
            output,
            hits: detected.pageHits,
            entities: detected.entities,
            fileName: target.name,
            recordId: id,
          },
        });
      } else {
        const text = await extractText(target, undefined, controller.signal);
        if (seq !== runSeq.current || controller.signal.aborted) return;
        setProgress({
          step: "detecting",
          detail: detectionDetail(Boolean(groq), pureLlm, hosted),
        });
        const bundle = await detectPii(text, {
          threshold: activeThreshold,
          groq,
          groqOnly: pureLlm,
          hosted,
          signal: controller.signal,
        });
        if (seq !== runSeq.current || controller.signal.aborted) return;
        setSource(text);
        setRun({
          text,
          threshold: activeThreshold,
          strict: state.strict,
          ner: bundle,
          phase: "done",
          suppressed: suppressedSnapshot,
          groqOnly: pureLlm,
        });
        setService(bundle.online ? "online" : "offline");
        if (bundle.hostedError) {
          setHistoryNote({
            text: "The free hosted detector was unavailable, so built-in rules did the masking. Your run was not counted.",
            tone: "error",
          });
        }
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      setFileError(err instanceof Error ? err.message : "Could not read that file.");
    } finally {
      if (seq === runSeq.current) {
        setAnalyzing(false);
        setProgress(null);
        abortRef.current = null;
      }
    }
  }

  function onFile(next: File) {
    void processFile(next);
  }

  function submitComposer() {
    if (analyzing) return;
    if (file) {
      void processFile(file);
      return;
    }
    if (source.trim()) void startText();
  }

  function loadSample() {
    clearAll();
    setSource(SAMPLE);
    setFileName("intake-note.txt");
  }

  async function redetect() {
    const baseRun = run && run.text === source ? run : null;
    if (!baseRun || analyzing) return;
    const state = useVault.getState();
    const activeThreshold = state.threshold;
    const suppressedSnapshot = suppressedValues(state.suppressed);
    const groq = configuredGroq(
      state.anonymizeGroqEnabled,
      state.anonymizeGroqKey,
      state.anonymizeGroqModel,
    );
    const pureLlm = state.anonymizeGroqEnabled && state.anonymizeGroqOnly;
    const hosted = !groq && hostedCapabilities().hostedDetect;
    if (hosted && quotaSnapshot()?.anonymize.remaining === 0) {
      useQuotaStore.getState().openLimit("anonymize", "device");
      return;
    }
    cancelPending();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++runSeq.current;
    const documentRun = baseRun.document ?? null;
    setAnalyzing(true);
    setProgress({
      step: "detecting",
      detail: documentRun
        ? "Re-scanning pages"
        : detectionDetail(Boolean(groq), pureLlm, hosted),
    });
    try {
      if (documentRun) {
        let hostedSpans: NerSpan[][] | undefined;
        if (hosted) {
          setProgress({ step: "detecting", detail: "Scanning pages with the free hosted detector" });
          hostedSpans = await detectHostedDocumentSpans(documentRun.analysis.pageText, controller.signal);
          if (seq !== runSeq.current || controller.signal.aborted) return;
        }
        const detected = await anonymizeAnalyzedDocument(documentRun.analysis, {
          strict: state.strict,
          threshold: activeThreshold,
          groq,
          groqOnly: pureLlm,
          hosted,
          hostedSpans,
          signal: controller.signal,
          prior: useVault.getState().ledger,
          suppressed: suppressedSnapshot,
          onProgress: (update) => {
            if (seq === runSeq.current && documentRun.analysis.pageCount > 1) {
              setProgress({
                step: "detecting",
                detail: `Scanning page ${update.page} of ${update.pages}`,
              });
            }
          },
        });
        if (seq !== runSeq.current || controller.signal.aborted) return;
        setRun({
          ...baseRun,
          threshold: activeThreshold,
          strict: state.strict,
          groqOnly: pureLlm,
          document: {
            ...documentRun,
            output: detected.pageOutputs.join("\n\n"),
            hits: detected.pageHits,
            entities: detected.entities,
            recordId: newDocumentId(),
          },
        });
      } else {
        const bundle = await detectPii(source, {
          threshold: activeThreshold,
          groq,
          groqOnly: pureLlm,
          hosted,
          signal: controller.signal,
        });
        if (seq !== runSeq.current || controller.signal.aborted) return;
        setRun({
          ...baseRun,
          threshold: activeThreshold,
          strict: state.strict,
          ner: bundle,
          phase: "done",
          suppressed: suppressedSnapshot,
          groqOnly: pureLlm,
        });
        setService(bundle.online ? "online" : "offline");
        if (bundle.hostedError) {
          setHistoryNote({
            text: "The free hosted detector was unavailable, so built-in rules did the masking. Your run was not counted.",
            tone: "error",
          });
        }
      }
      setDecisions({});
      setActiveToken(null);
      setCopied(false);
      setLogged(false);
      setHistoryNote(null);
    } catch (err) {
      if (!controller.signal.aborted) {
        setHistoryNote({
          text: err instanceof Error ? err.message : "Could not re-run detection.",
          tone: "error",
        });
      }
    } finally {
      if (seq === runSeq.current) {
        setAnalyzing(false);
        setProgress(null);
        abortRef.current = null;
      }
    }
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
  const isPdfDocument = Boolean(documentRun && documentRun.analysis.sourceKind === "pdf");
  const isImageDocument = Boolean(
    documentRun && documentRun.analysis.sourceKind === "image" && file,
  );

  const result = useMemo(
    () =>
      activeRun
        ? activeRun.document
          ? { text: activeRun.document.output, hits: activeRun.document.hits }
          : anonymize(
              source,
              ledger,
              strict,
              activeRun.ner?.entities ?? [],
              activeRun.suppressed ?? [],
              { rules: !activeRun.groqOnly },
            )
        : null,
    [activeRun, ledger, source, strict],
  );
  const localHits = useMemo(
    () => (result ? result.hits.filter((hit) => result.text.includes(hit.token)) : []),
    [result],
  );
  const disabled = useMemo(() => disabledTokens(decisions), [decisions]);
  const reviewedText = useMemo(
    () => (result ? applyDecisionsToText(result.text, localHits, decisions) : ""),
    [result, localHits, decisions],
  );
  const selectedEntities = useMemo(
    () => (documentRun ? applyDecisionsToEntities(documentRun.entities, decisions) : []),
    [documentRun, decisions],
  );
  const reviewEntities = useMemo<ReviewEntity[]>(() => {
    if (!activeRun) return [];
    if (documentRun) {
      return documentRun.entities.map((entity) => ({
        token: entity.token,
        kind: entity.kind,
        value: entity.value,
        occurrences: entity.occurrences.length,
        pages: [...new Set(entity.occurrences.map((occurrence) => occurrence.page))],
        source: entity.occurrences[0]?.source,
        score: entity.occurrences.find((occurrence) => occurrence.score != null)?.score,
      }));
    }
    return localHits.map((hit) => ({
      token: hit.token,
      kind: hit.kind,
      value: hit.value,
      occurrences: countOccurrences(result?.text ?? "", hit.token),
      source: hit.source,
      score: hit.score,
    }));
  }, [activeRun, documentRun, localHits, result]);

  // Residual-risk checks run on the reviewed text: deliberate keeps and custom
  // labels are ignored so only patterns the reviewer may have missed surface.
  const residual = useMemo(() => {
    if (!activeRun) return [];
    const ignoreValues: string[] = [];
    const ignoreLabels: string[] = [];
    for (const entity of reviewEntities) {
      const decision = decisionFor(decisions, entity.token);
      if (decision.redact === false) ignoreValues.push(entity.value);
      else ignoreLabels.push(replacementFor(entity, decision));
    }
    return scanResidualRisk(reviewedText, { ignoreValues, ignoreLabels });
  }, [activeRun, reviewedText, reviewEntities, decisions]);

  const hiddenCount = reviewEntities.filter((entity) =>
    isRedacted(decisions, entity.token),
  ).length;
  const keptCount = reviewEntities.length - hiddenCount;
  const redactedHits = localHits.filter((hit) => isRedacted(decisions, hit.token));
  const totalMs = activeRun?.ner?.ms ?? 0;
  const settingsChanged = Boolean(
    activeRun &&
      (activeRun.threshold !== threshold ||
        activeRun.strict !== strict ||
        Boolean(activeRun.groqOnly) !== groqOnly),
  );
  const busy = analyzing || rendering || saving;
  const faceCount = documentRun
    ? documentRun.analysis.pages.reduce(
        (sum, page) => sum + page.images.filter((region) => region.kind === "face").length,
        0,
      )
    : 0;
  const activeEntity = activeToken
    ? reviewEntities.find((entity) => entity.token === activeToken)
    : null;
  const activeLabel = activeEntity
    ? isRedacted(decisions, activeEntity.token)
      ? replacementFor(activeEntity, decisionFor(decisions, activeEntity.token))
      : activeEntity.value
    : null;

  function updateDecision(token: string, patch: Partial<EntityDecision>) {
    if (busy) return;
    setDecisions((current) => {
      const base = decisionFor(current, token);
      const next = { ...base, ...patch };
      const clean: EntityDecision = { redact: next.redact !== false };
      if (next.replacement?.trim()) {
        clean.replacement = next.replacement;
        if (patch.replacement === undefined && next.autoReplacement) {
          clean.autoReplacement = true;
        }
      }
      if (next.kind) clean.kind = next.kind;
      const copy = { ...current };
      if (clean.redact && !clean.replacement && !clean.kind) delete copy[token];
      else copy[token] = clean;
      return copy;
    });
    touchReview();
  }

  function toggleEntity(token: string, redact: boolean) {
    if (busy) return;
    const entity = reviewEntities.find((item) => item.token === token);
    if (entity) {
      const vault = useVault.getState();
      if (redact) vault.unsuppressValue(entity.value);
      else vault.suppressValue(entity.value, effectiveKind(entity.kind, decisions, token));
    }
    updateDecision(token, { redact });
  }

  function renameEntity(token: string, replacement: string) {
    updateDecision(token, { replacement });
  }

  function reclassifyEntity(token: string, kind: EntityKind) {
    if (busy) return;
    const entity = reviewEntities.find((item) => item.token === token);
    if (!entity) return;
    setDecisions((current) => {
      const base = decisionFor(current, token);
      const currentKind = base.kind ?? entity.kind;
      if (currentKind === kind) return current;
      const replacement = base.replacement?.trim();
      const generatedForPrevious = base.kind
        ? Boolean(base.autoReplacement) ||
          new RegExp(`^\\[\\[${base.kind}_\\d+\\]\\]$`).test(replacement ?? "")
        : false;
      const wasDefault = !replacement || replacement === token || generatedForPrevious;
      let nextReplacement = base.replacement;
      let autoReplacement = false;
      if (wasDefault) {
        if (kind === entity.kind) {
          nextReplacement = token;
        } else {
          const used = new Set<string>();
          for (const item of reviewEntities) {
            used.add(item.token);
            const decision = current[item.token];
            if (decision?.replacement) used.add(decision.replacement);
          }
          nextReplacement = defaultReplacementForKind(kind, entity.value, used);
          autoReplacement = nextReplacement !== token;
        }
      }
      const decision: EntityDecision = { redact: base.redact !== false };
      if (nextReplacement && nextReplacement !== token) decision.replacement = nextReplacement;
      if (autoReplacement) decision.autoReplacement = true;
      if (kind !== entity.kind) decision.kind = kind;
      const copy = { ...current };
      if (decision.redact && !decision.replacement && !decision.kind) delete copy[token];
      else copy[token] = decision;
      return copy;
    });
    touchReview();
  }

  function toggleCategory(kind: EntityKind, redact: boolean) {
    if (busy) return;
    const vault = useVault.getState();
    for (const entity of reviewEntities) {
      if (effectiveKind(entity.kind, decisions, entity.token) !== kind) continue;
      if (redact) vault.unsuppressValue(entity.value);
      else vault.suppressValue(entity.value, kind);
    }
    setDecisions((current) => setCategoryDecision(current, reviewEntities, kind, redact));
    touchReview();
  }

  function addManualBox(rect: Rect) {
    if (busy) return;
    setRun((current) => {
      if (!current?.document || current.document.analysis.sourceKind !== "image") return current;
      const analysis = current.document.analysis;
      const { pages } = addManualRegion(analysis.pages, 0, rect);
      return {
        ...current,
        document: { ...current.document, analysis: { ...analysis, pages } },
      };
    });
    touchReview();
  }

  function removeManualBox(regionId: string) {
    if (busy) return;
    setRun((current) => {
      if (!current?.document || current.document.analysis.sourceKind !== "image") return current;
      const analysis = current.document.analysis;
      const pages = removeManualRegion(analysis.pages, 0, regionId);
      return {
        ...current,
        document: { ...current.document, analysis: { ...analysis, pages } },
      };
    });
    touchReview();
  }

  async function copyText() {
    if (!activeRun || !reviewedText) return;
    try {
      await navigator.clipboard.writeText(reviewedText);
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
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

  async function commit() {
    if (!activeRun || analyzing || saving || rendering) return;
    const title = fileName || source.replace(/\s+/g, " ").slice(0, 48) || "Pasted text";
    const fresh = redactedHits.filter((hit) => !ledger.some((p) => p.token === hit.token));
    remember(redactedHits);
    record(
      {
        kind: "document",
        title,
        entities: redactedHits.length,
      },
      fresh.length,
      true,
    );
    setSaving(true);
    setHistoryNote(null);
    try {
      const keepOriginal = useVault.getState().keepDocumentOriginals;
      if (documentRun) {
        if (!file) throw new Error("The original file is no longer available.");
        const entities = sanitizeHistoryEntities(
          applyDecisionsToEntities(documentRun.entities, decisions),
          keepOriginal,
        );
        const recordData = makeRecordForAnalyzed({
          id: documentRun.recordId,
          name: title,
          file,
          sourceKind: sourceKindFor(file, fileName),
          analysis: documentRun.analysis,
          keepOriginal,
        });
        const pages = sanitizeHistoryPages(documentRun.analysis.pages, keepOriginal);
        setExportProgress("Rendering anonymized document…");
        const rendered = await renderDocumentOutput(
          file,
          documentRun.analysis,
          entities,
          {
            disabled,
            onProgress: (update) => setExportProgress(exportLabel(update)),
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
          disabled,
          decisions,
          file,
          keepOriginal,
        });
      }
      setLogged(true);
      setHistoryNote({ text: "Saved to History", tone: "ok" });
      setTab("review");
    } catch (err) {
      setHistoryNote({
        text:
          err instanceof Error ? err.message : "Could not save this document to History.",
        tone: "error",
      });
    } finally {
      setSaving(false);
      setExportProgress(null);
    }
  }

  async function download() {
    if (!activeRun || rendering || saving) return;
    if (documentRun) {
      if (!file) return;
      setRendering(true);
      setHistoryNote(null);
      setExportProgress("Rendering anonymized document…");
      try {
        const entities = applyDecisionsToEntities(documentRun.entities, decisions);
        const rendered = await renderDocumentOutput(file, documentRun.analysis, entities, {
          disabled,
          onProgress: (update) => setExportProgress(exportLabel(update)),
        });
        const ext = rendered.mime === "application/pdf" ? "pdf" : "png";
        const base = (fileName || "anonymized").replace(/\.\w+$/, "");
        downloadBlob(rendered.blob, `${base}.anonymized.${ext}`);
      } catch (err) {
        setHistoryNote({
          text: err instanceof Error ? err.message : "Could not render the document.",
          tone: "error",
        });
      } finally {
        setRendering(false);
        setExportProgress(null);
      }
      return;
    }
    const blob = new Blob([reviewedText], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = (fileName || "anonymized").replace(/\.\w+$/, "") + ".anonymized.txt";
    a.click();
    URL.revokeObjectURL(url);
  }

  function downloadReviewReport() {
    if (!activeRun) return;
    const entities = reviewEntities.map((entity) => {
      const decision = decisionFor(decisions, entity.token);
      return {
        token: entity.token,
        kind: entity.kind,
        value: entity.value,
        occurrences: entity.occurrences,
        source: entity.source,
        score: entity.score,
        redact: decision.redact !== false,
        replacement: decision.replacement,
        effectiveKind: decision.kind,
      };
    });
    const report = buildAuditReport({
      title: fileName || "Pasted text",
      entities,
      residual,
      glossaryCount: glossary.length,
      suppressedCount: suppressed.length,
      detector: documentRun
        ? undefined
        : activeRun.ner
          ? {
              model: activeRun.ner.model,
              online: activeRun.ner.online,
              ms: activeRun.ner.ms,
            }
          : undefined,
      document: documentRun
        ? {
            pageCount: documentRun.analysis.pageCount,
            kind: documentRun.analysis.sourceKind,
          }
        : undefined,
    });
    const filename = auditReportFilename(fileName || "Pasted text");
    downloadBlob(
      new Blob([formatAuditReport(report, "markdown")], {
        type: "text/markdown;charset=utf-8",
      }),
      filename,
    );
  }

  const showProgress = analyzing;
  const activeProgress = progress ?? { step: "detecting" as const };
  const downloadLabel = documentRun
    ? documentRun.analysis.sourceKind === "pdf"
      ? "Download PDF"
      : "Download PNG"
    : "Download .txt";

  const rail = (
            <motion.aside
              initial={reduceMotion ? false : { opacity: 0, x: 24 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ duration: 0.32, delay: 0.05, ease: [0.22, 1, 0.36, 1] }}
              className="flex min-h-0 flex-col lg:overflow-hidden"
            >
              <div
                role="tablist"
                aria-label="Review panel"
                className="flex items-center gap-1 border-b border-line/60 px-4 pt-2 md:px-5"
              >
                {(["review", "history", "terms"] as const).map((id) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    onClick={() => setTab(id)}
                    className={cn(
                      "border-b-2 px-2.5 pb-2.5 pt-1.5 text-[12px] font-bold transition-colors",
                      tab === id
                        ? "border-lime text-fg"
                        : "border-transparent text-muted hover:text-fg",
                    )}
                  >
                    {id === "review" ? "Review" : id === "history" ? "History" : "Rules"}
                  </button>
                ))}
              </div>

              {tab === "review" ? (
                activeRun ? (
                  <EntityPanel
                    entities={reviewEntities}
                    decisions={decisions}
                    activeToken={activeToken}
                    residual={residual}
                    busy={busy}
                    onSelect={(token) =>
                      setActiveToken((current) => (current === token ? null : token))
                    }
                    onToggle={toggleEntity}
                    onRename={renameEntity}
                    onReclassify={reclassifyEntity}
                    onToggleCategory={toggleCategory}
                    onReset={resetReview}
                  />
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-12 text-center">
                    <span className="flex size-10 items-center justify-center rounded-full bg-raised/60">
                      <ShieldCheck className="size-4.5 text-faint" aria-hidden />
                    </span>
                    <p className="mt-3 text-[13px] text-muted">Nothing to review yet</p>
                    <p className="mt-1 max-w-56 text-[11px] leading-relaxed text-faint">
                      Anonymize text or a file to see detected values here, or reopen a saved
                      document from History.
                    </p>
                  </div>
                )
              ) : tab === "history" ? (
                <HistoryPanel
                  documents={historyDocs}
                  loading={historyLoading}
                  onOpen={(id) => void loadFromHistory(id)}
                  onDelete={(id) => void deleteFromHistory(id)}
                />
              ) : (
                <TermsPanel
                  glossary={glossary}
                  suppressed={suppressed}
                  busy={busy}
                  onAddTerm={(term, kind) =>
                    useVault.getState().addGlossaryTerm(term, kind)
                  }
                  onRemoveTerm={(id) => useVault.getState().removeGlossaryTerm(id)}
                  onRestore={(value) => useVault.getState().unsuppressValue(value)}
                  onClearSuppressed={() => useVault.getState().clearSuppressed()}
                  onRedetect={activeRun ? () => void redetect() : undefined}
                />
              )}

              <div className="border-t border-line/60">
                <button
                  type="button"
                  onClick={() => setWorkspaceAdvancedOpen((value) => !value)}
                  aria-expanded={workspaceAdvancedOpen}
                  className="flex w-full items-center gap-2 px-4 py-3 text-left text-[12px] text-muted transition-colors hover:text-fg md:px-5"
                >
                  <SlidersHorizontal className="size-3.5" aria-hidden />
                  Detection
                  {settingsChanged && <span className="size-1.5 rounded-full bg-lime" title="Settings changed — re-detect" />}
                  <ChevronDown
                    className={`ms-auto size-3.5 transition-transform ${workspaceAdvancedOpen ? "rotate-180" : ""}`}
                    aria-hidden
                  />
                </button>
                {workspaceAdvancedOpen && (
                  <div className="space-y-4 border-t border-line/60 px-4 py-4 md:px-5">
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-2 text-[11px] text-muted">
                        <span
                          aria-hidden
                          className={cn(
                            "size-1.5 rounded-full",
                            groqOnly
                              ? groqReady
                                ? "bg-lime"
                                : "bg-faint"
                              : service === "online"
                                ? "bg-lime"
                                : service === "offline"
                                  ? "bg-faint"
                                  : "bg-faint animate-pulse",
                          )}
                        />
                        {groqOnly
                          ? groqReady
                            ? "Pure LLM · Groq only (no local model or rules)"
                            : "Pure LLM · add a Groq key"
                          : documentRun
                            ? "Pages read on this device"
                            : activeRun?.ner?.online
                              ? `Active · ${activeRun.ner.model}`
                              : "Rules only · local model offline"}
                        {totalMs > 0 && <span className="text-faint">· {Math.round(totalMs)} ms</span>}
                      </div>
                      {activeRun && reviewEntities.length > 0 && (() => {
                        const counts = new Map<string, number>();
                        for (const entity of reviewEntities) {
                          const key = entity.source ?? "regex";
                          counts.set(key, (counts.get(key) ?? 0) + 1);
                        }
                        const label: Record<string, string> = {
                          model: "Local model",
                          groq: "Groq",
                          regex: "Rules",
                          glossary: "Glossary",
                        };
                        return (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {[...counts.entries()].map(([src, count]) => (
                              <span
                                key={src}
                                className="inline-flex items-center gap-1 rounded-full border border-line/80 bg-raised px-2 py-0.5 text-[10px] font-medium text-muted"
                              >
                                <span
                                  className={cn(
                                    "size-1.5 rounded-full",
                                    src === "model" || src === "groq" ? "bg-lime" : "bg-faint",
                                  )}
                                />
                                {label[src] ?? src}
                                <span className="tabular-nums text-fg">{count}</span>
                              </span>
                            ))}
                          </div>
                        );
                      })()}
                    </div>

                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-[12px] text-muted">Strict mode</span>
                        <Tooltip label="Also masks capitalised single words when the model is offline">
                          <Switch checked={strict} onCheckedChange={setStrict} label="Strict mode" />
                        </Tooltip>
                      </div>
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-[12px] text-muted">Confidence</span>
                        <span className="flex items-center gap-2">
                          <input
                            type="range"
                            min={0.1}
                            max={0.95}
                            step={0.05}
                            value={threshold}
                            onChange={(event) => setThreshold(Number(event.target.value))}
                            className="w-24 accent-lime"
                            aria-label="Detection confidence threshold"
                          />
                          <span className="w-8 text-right tabular-nums text-[11px] text-fg">
                            {threshold.toFixed(2)}
                          </span>
                        </span>
                      </div>
                    </div>

                    {settingsChanged && (
                      <div className="flex items-center justify-between gap-2 rounded-lg bg-raised/70 px-3 py-2">
                        <span className="text-[11px] text-muted">Settings changed</span>
                        <button
                          type="button"
                          onClick={() => void redetect()}
                          className="rounded-full bg-fg px-3 py-1 text-[11px] font-semibold text-ink transition-opacity hover:opacity-90"
                        >
                          Re-detect
                        </button>
                      </div>
                    )}

                    <GroqPanel
                      open={groqOpen}
                      onToggleOpen={() => setGroqOpen((value) => !value)}
                      models={groqModels}
                      fetching={groqFetching}
                      error={groqError}
                      onFetchModels={() => void fetchGroqModels()}
                    />

                    {file && isPdfApiFile(file) && (
                      <PdfApiSection
                        onRun={() => void runPdfAnonymization()}
                        busy={pdfBusy}
                        result={pdfResult}
                        error={pdfError}
                        safeLabel={downloadLabel}
                        onDownload={downloadPdf}
                      />
                    )}
                  </div>
                )}
              </div>
            </motion.aside>
  );

  return (
    <div
      className="relative flex h-full min-h-0 flex-col"
      onDragEnter={(event) => {
        if (event.dataTransfer.types.includes("Files")) {
          event.preventDefault();
          setDragOver(true);
        }
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setDragOver(false);
        }
      }}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        const dropped = event.dataTransfer.files?.[0];
        if (dropped) onFile(dropped);
      }}
    >
      <input
        ref={picker}
        type="file"
        accept={ACCEPT}
        className="hidden"
        aria-label="Upload a file to anonymize"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          if (picked) onFile(picked);
          event.target.value = "";
        }}
      />

      {showProgress ? (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 py-10">
          <ProgressCard
            title={fileName || (file ? file.name : "Pasted text")}
            subtitle={
              file
                ? `${formatSize(fileSize || file.size)} · stays on this device`
                : "Pasted text · stays on this device"
            }
            step={activeProgress.step}
            detail={activeProgress.detail}
            percent={activeProgress.percent}
            readHint={!file ? "Text ready" : isOcrFile(file) ? "Extract text and layout" : "Read file"}
            onCancel={() => cancelPending()}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          {activeRun && (
          <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-line/60 px-4 py-2.5 md:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <Tooltip label="Start over">
                <button
                  type="button"
                  onClick={clearAll}
                  aria-label="Start over"
                  className="flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-raised hover:text-fg"
                >
                  <ArrowLeft className="size-4" aria-hidden />
                </button>
              </Tooltip>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm text-fg">
                    {fileName || "Pasted text"}
                  </span>
                  <span className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-full bg-lime/10" title="On-device">
                    <ShieldCheck className="size-3 text-lime" aria-hidden />
                  </span>
                </div>
                <p className="mt-0.5 truncate text-[11px] text-faint">
                  {documentRun
                    ? `${documentRun.analysis.pageCount} ${
                        documentRun.analysis.pageCount === 1 ? "page" : "pages"
                      } · `
                    : ""}
                  {hiddenCount} hidden · {keptCount} kept
                  {faceCount > 0
                    ? ` · ${faceCount} ${faceCount === 1 ? "face" : "faces"} covered`
                    : ""}
                  {residual.length > 0 && (
                    <>
                      {" · "}
                      <span className="text-amber-400">
                        {residual.length} to double-check
                      </span>
                    </>
                  )}
                  {fileSize > 0 ? ` · ${formatSize(fileSize)}` : ""}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <FreeTierBar kind="anonymize" className="mr-1" />
              {activeToken && activeLabel && (
                <button
                  type="button"
                  onClick={() => setActiveToken(null)}
                  title="Clear selection"
                  className="inline-flex max-w-[11rem] items-center gap-1.5 rounded-full bg-raised/70 px-2.5 py-1.5 text-[11px] text-muted transition-colors hover:text-fg"
                >
                  <span className="truncate font-mono text-lime">{activeLabel}</span>
                  <X className="size-3 shrink-0" aria-hidden />
                </button>
              )}
              <Tooltip label="Copy anonymized text">
                <button
                  type="button"
                  onClick={() => void copyText()}
                  disabled={!reviewedText || busy}
                  aria-label="Copy anonymized text"
                  className="flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-raised hover:text-fg disabled:opacity-40"
                >
                  {copied ? (
                    <Check className="size-4 text-lime" aria-hidden />
                  ) : (
                    <Copy className="size-4" aria-hidden />
                  )}
                </button>
              </Tooltip>
              <Tooltip label="Download review report">
                <button
                  type="button"
                  onClick={downloadReviewReport}
                  disabled={!activeRun || busy}
                  aria-label="Download review report"
                  className="flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-raised hover:text-fg disabled:opacity-40"
                >
                  <FileDown className="size-4" aria-hidden />
                </button>
              </Tooltip>
              <Tooltip label={logged ? "Saved to History" : "Save to History"}>
                <button
                  type="button"
                  onClick={() => void commit()}
                  disabled={!activeRun || busy}
                  aria-label="Save to History"
                  className="flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-raised hover:text-fg disabled:opacity-40"
                >
                  {saving ? (
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                  ) : logged ? (
                    <Check className="size-4 text-lime" aria-hidden />
                  ) : (
                    <History className="size-4" aria-hidden />
                  )}
                </button>
              </Tooltip>
              <button
                type="button"
                onClick={() => void download()}
                disabled={!activeRun || busy}
                className="inline-flex items-center gap-2 rounded-full bg-fg px-4 py-2 text-[13px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                {rendering ? (
                  <Loader2 className="size-4 animate-spin" aria-hidden />
                ) : (
                  <Download className="size-4" aria-hidden />
                )}
                {rendering ? "Rendering…" : downloadLabel}
              </button>
            </div>
          </header>
          )}

          {exportProgress && (
            <div
              role="status"
              className="flex items-center gap-2 border-b border-line/60 bg-raised/40 px-4 py-2 text-[12px] text-muted md:px-6"
            >
              <Loader2 className="size-3.5 animate-spin text-lime" aria-hidden />
              {exportProgress}
            </div>
          )}
          {historyNote && (
            <div
              role="status"
              className={`border-b border-line/60 px-4 py-2 text-[12px] md:px-6 ${
                historyNote.tone === "ok" ? "text-lime" : "text-danger"
              }`}
            >
              {historyNote.text}
            </div>
          )}

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:grid lg:grid-cols-[minmax(0,1fr)_390px] lg:overflow-hidden">
            {activeRun ? (
            <motion.section
              initial={reduceMotion ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              className="flex min-h-[58vh] flex-col border-b border-line/60 lg:min-h-0 lg:border-r lg:border-b-0"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 md:px-6">
                <div className="flex flex-wrap items-center gap-2">
                  <div
                    role="group"
                    aria-label="Preview mode"
                    className="inline-flex rounded-full bg-raised/60 p-0.5 text-[11px]"
                  >
                    <button
                      type="button"
                      onClick={() => setShowOriginal(false)}
                      aria-pressed={!showOriginal}
                      className={cn(
                        "rounded-full px-3 py-1 transition-colors",
                        !showOriginal ? "bg-fg/90 text-ink" : "text-muted hover:text-fg",
                      )}
                    >
                      Anonymized
                    </button>
                    <button
                      type="button"
                      onClick={() => setShowOriginal(true)}
                      aria-pressed={showOriginal}
                      className={cn(
                        "rounded-full px-3 py-1 transition-colors",
                        showOriginal ? "bg-fg/90 text-ink" : "text-muted hover:text-fg",
                      )}
                    >
                      Original
                    </button>
                  </div>
                  {isPdfDocument && (
                    <div
                      role="group"
                      aria-label="PDF view"
                      className="inline-flex rounded-full bg-raised/60 p-0.5 text-[11px]"
                    >
                      <button
                        type="button"
                        onClick={() => setPdfView("visual")}
                        aria-pressed={pdfView === "visual"}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors",
                          pdfView === "visual" ? "bg-fg/90 text-ink" : "text-muted hover:text-fg",
                        )}
                      >
                        <FileText className="size-3" aria-hidden />
                        Pages
                      </button>
                      <button
                        type="button"
                        onClick={() => setPdfView("text")}
                        aria-pressed={pdfView === "text"}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-full px-3 py-1 transition-colors",
                          pdfView === "text" ? "bg-fg/90 text-ink" : "text-muted hover:text-fg",
                        )}
                      >
                        <Type className="size-3" aria-hidden />
                        Text
                      </button>
                    </div>
                  )}
                </div>
              </div>

              <div className="flex min-h-0 flex-1 flex-col">
                {isImageDocument && documentRun && file && documentRun.analysis.pages[0] ? (
                  <ImageReview
                    file={file}
                    page={documentRun.analysis.pages[0]}
                    entities={selectedEntities}
                    disabled={disabled}
                    showOriginal={showOriginal}
                    busy={busy}
                    onAddManual={addManualBox}
                    onRemoveManual={removeManualBox}
                  />
                ) : isPdfDocument && file && documentRun && pdfView === "visual" ? (
                  <PdfReview
                    file={file}
                    pages={documentRun.analysis.pages}
                    entities={selectedEntities}
                    disabled={disabled}
                    activeToken={activeToken}
                    showOriginal={showOriginal}
                  />
                ) : (
                  <pre className="nice-scroll min-h-64 flex-1 overflow-auto px-4 pb-6 font-sans text-sm leading-relaxed whitespace-pre-wrap text-fg md:px-6">
                    <PreviewText
                      maskedText={result?.text ?? ""}
                      hits={localHits}
                      decisions={decisions}
                      showOriginal={showOriginal}
                    />
                  </pre>
                )}
              </div>
            </motion.section>
            ) : (
              <motion.section
                initial={reduceMotion ? false : { opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
                className="flex min-h-[58vh] flex-col items-center justify-center border-b border-line/60 px-5 py-10 md:px-8 lg:min-h-0 lg:overflow-y-auto lg:border-r lg:border-b-0"
              >
                <div className="w-full max-w-xl">
            <h1 className="text-center font-sans text-2xl font-semibold tracking-[-0.025em] text-fg md:text-3xl">
              Clean it before it leaves.
            </h1>
            <p className="mx-auto mt-2 max-w-md text-center text-[13px] leading-relaxed tracking-[-0.01em] text-muted">
              Paste text or drop a file — names, numbers and addresses are replaced locally.
            </p>
            <div className="mt-3 flex justify-center">
              <FreeTierBar kind="anonymize" />
            </div>
            {hostedDetect && !groqReady && source.length > HOSTED_DETECT_MAX_CHARS && (
              <p className="mx-auto mt-2 max-w-md text-center text-[11px] leading-relaxed text-faint">
                The free hosted detector scans the first{" "}
                {HOSTED_DETECT_MAX_CHARS.toLocaleString()} characters. Built-in rules still cover
                the rest, and each run is counted once.
              </p>
            )}

            <div
              className={`mt-6 rounded-2xl border bg-raised p-2 shadow-[0_14px_40px_-20px_rgba(0,0,0,0.65)] transition-colors focus-within:border-line ${
                dragOver ? "border-lime/60" : "border-line"
              }`}
            >
              {file && (
                <div className="mx-2 mt-1 mb-1 flex items-center gap-2 rounded-xl bg-raised/70 px-3 py-2 text-[12px]">
                  <FileText className="size-4 shrink-0 text-muted" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-fg">{fileName || file.name}</span>
                  <span className="shrink-0 text-faint">
                    {formatSize(fileSize || file.size)}
                  </span>
                  <button
                    type="button"
                    onClick={removeAttachedFile}
                    aria-label="Remove file"
                    className="flex size-5 items-center justify-center rounded-full text-faint transition-colors hover:bg-bg hover:text-fg"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </div>
              )}
              <textarea
                value={source}
                onChange={(event) => {
                  const value = event.target.value;
                  if (file && value) removeAttachedFile();
                  setSource(value);
                  setFileError("");
                  setRun(null);
                  setDecisions({});
                  setLogged(false);
                  setHistoryNote(null);
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing &&
                    (source.trim() || file)
                  ) {
                    event.preventDefault();
                    submitComposer();
                  }
                }}
                aria-label="Text to anonymize"
                placeholder={
                  file
                    ? "Or paste text to replace this file…"
                    : "Paste text to anonymize…"
                }
                rows={file ? 2 : 4}
                className="w-full resize-none bg-transparent px-4 pt-3 pb-2 text-left text-sm leading-relaxed text-fg outline-none placeholder:text-faint"
              />
              <div className="flex items-center gap-0.5 px-2 pt-1 pb-1">
                <Tooltip label="Attach a file" side="top">
                  <button
                    type="button"
                    onClick={() => picker.current?.click()}
                    aria-label="Attach a file"
                    className="flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-bg hover:text-fg"
                  >
                    <Paperclip className="size-4" aria-hidden />
                  </button>
                </Tooltip>
                <Tooltip label="Load a sample" side="top">
                  <button
                    type="button"
                    onClick={loadSample}
                    aria-label="Load a sample"
                    className="flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-bg hover:text-fg"
                  >
                    <FileInput className="size-4" aria-hidden />
                  </button>
                </Tooltip>

                <div className="ml-auto flex items-center gap-1.5">
                  <Popover open={advancedOpen} onOpenChange={setAdvancedOpen}>
                    <PopoverTrigger
                      className="relative flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-bg hover:text-fg data-[open=true]:bg-bg data-[open=true]:text-fg"
                      ariaLabel="Detection options"
                    >
                      <SlidersHorizontal className="size-4" aria-hidden />
                      {groqReady && (
                        <span
                          className="absolute top-1 right-1 size-1.5 rounded-full bg-lime"
                          title="Groq detector enabled"
                        />
                      )}
                    </PopoverTrigger>
                    <PopoverPortal>
                      <PopoverPositioner side="top" align="end">
                        <PopoverPopup className="w-72 p-3" role="dialog" aria-label="Detection options">
                          <div className="flex items-center gap-2 text-[11px] text-faint">
                            <span
                              aria-hidden
                              className={cn(
                                "size-1.5 rounded-full",
                                groqOnly
                                  ? groqReady
                                    ? "bg-lime"
                                    : "bg-faint"
                                  : service === "online"
                                    ? "bg-lime"
                                    : service === "offline"
                                      ? "bg-faint"
                                      : "bg-faint animate-pulse",
                              )}
                            />
                            {groqOnly
                              ? groqReady
                                ? "Pure LLM · Groq only (no local model or rules)"
                                : "Pure LLM · add a Groq key"
                              : service === "online"
                                ? "Local model online"
                                : service === "offline"
                                  ? "Local model offline — rules still run"
                                  : "Checking local model…"}
                          </div>

                          <div className="mt-3 space-y-3">
                            <div className="flex items-center justify-between gap-3">
                              <span className="text-[12px] text-muted">Strict mode</span>
                              <Tooltip label="Also masks capitalised single words when offline">
                                <Switch checked={strict} onCheckedChange={setStrict} label="Strict mode" />
                              </Tooltip>
                            </div>
                            <div className="flex items-center justify-between gap-3">
                              <span className="text-[12px] text-muted">Confidence</span>
                              <span className="flex items-center gap-2">
                                <input
                                  type="range"
                                  min={0.1}
                                  max={0.95}
                                  step={0.05}
                                  value={threshold}
                                  onChange={(event) => setThreshold(Number(event.target.value))}
                                  className="w-24 accent-lime"
                                  aria-label="Detection confidence threshold"
                                />
                                <span className="w-8 text-right tabular-nums text-[11px] text-fg">
                                  {threshold.toFixed(2)}
                                </span>
                              </span>
                            </div>
                          </div>

                          <div className="mt-4 border-t border-line/60 pt-2">
                            <GroqPanel
                              open={groqOpen}
                              onToggleOpen={() => setGroqOpen((value) => !value)}
                              models={groqModels}
                              fetching={groqFetching}
                              error={groqError}
                              onFetchModels={() => void fetchGroqModels()}
                            />
                          </div>
                        </PopoverPopup>
                      </PopoverPositioner>
                    </PopoverPortal>
                  </Popover>
                  <button
                    type="button"
                    onClick={submitComposer}
                    disabled={!source.trim() && !file}
                    aria-keyshortcuts="Enter"
                    className="inline-flex items-center gap-2 rounded-full bg-fg px-4 py-2 text-[13px] font-semibold text-ink transition-opacity hover:opacity-90 disabled:opacity-40"
                  >
                    {file ? "Anonymize file" : "Anonymize"}
                    <CornerDownLeft className="size-4" aria-hidden />
                  </button>
                </div>
              </div>
            </div>

            {fileError && (
              <p
                role="alert"
                className="mx-auto mt-3 flex max-w-md items-center gap-2 rounded-xl bg-danger/10 px-3 py-2 text-[12px] text-danger"
              >
                <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
                {fileError}
              </p>
            )}
                </div>
              </motion.section>
            )}
            {rail}
          </div>
        </div>
      )}

      {dragOver && (
        <div className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-2xl border border-lime/40 bg-bg/90 text-sm text-fg backdrop-blur-sm">
          <div className="flex items-center gap-2">
            <Upload className="size-4 text-lime" aria-hidden />
            Drop to anonymize
          </div>
        </div>
      )}
    </div>
  );
}

/** Optional Python face-blur export. Kept separate from the in-browser redaction. */
function PdfApiSection({
  onRun,
  busy,
  result,
  error,
  safeLabel,
  onDownload,
}: {
  onRun: () => void;
  busy: boolean;
  result: PdfAnonymizationResult | null;
  error: string;
  safeLabel: string;
  onDownload: () => void;
}) {
  const visibleWarnings = result
    ? result.summary.warnings.filter(
        (warning) =>
          !warning.includes("raw OCR text") && !warning.includes("not anonymised"),
      )
    : [];
  return (
    <div className="space-y-2.5 rounded-lg border border-line/70 bg-surface/50 p-3">
      <div className="flex items-center gap-2">
        <ScanFace className="size-3.5 shrink-0 text-muted" aria-hidden />
        <span className="text-[12px] font-bold text-fg">Face-blurred PDF</span>
        <span className="truncate text-[10px] text-faint">optional · local service</span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={onRun}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-full bg-raised px-3 py-1.5 text-[11px] text-fg transition-colors hover:bg-line/60 disabled:opacity-40"
        >
          {busy && <Loader2 className="size-3 animate-spin" aria-hidden />}
          {busy ? "Working…" : result ? "Regenerate" : "Blur faces"}
        </button>
        {result && (
          <button
            type="button"
            onClick={onDownload}
            className="inline-flex items-center gap-1.5 rounded-full border border-line/70 px-3 py-1.5 text-[11px] text-fg transition-colors hover:border-muted"
          >
            <Download className="size-3" aria-hidden />
            Download
          </button>
        )}
      </div>
      {result && (
        <p role="status" className="text-[11px] leading-relaxed text-muted">
          {result.summary.pages} {result.summary.pages === 1 ? "page" : "pages"} ·{" "}
          {result.summary.faces} {result.summary.faces === 1 ? "face" : "faces"} blurred · status{" "}
          {result.summary.status}
        </p>
      )}
      {result && result.summary.status !== "success" && (
        <p className="text-[11px] text-danger">
          {result.summary.faces === 0
            ? "No face was blurred — check the PDF before sharing it."
            : "Some quality checks did not complete."}
        </p>
      )}
      {visibleWarnings.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-danger">
          {visibleWarnings.map((warning, index) => (
            <li key={`${warning}-${index}`}>{warning}</li>
          ))}
        </ul>
      )}
      {result && !result.summary.textAnonymized && (
        <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-faint">
          <AlertTriangle className="mt-0.5 size-3 shrink-0" aria-hidden />
          Text layer is raw OCR, not anonymised — use {safeLabel} for the safe copy.
        </p>
      )}
      {error && (
        <p role="alert" className="text-[11px] text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** Text preview with redacted replacements highlighted in green. */
function PreviewText({
  maskedText,
  hits,
  decisions,
  showOriginal,
}: {
  maskedText: string;
  hits: Hit[];
  decisions: DecisionMap;
  showOriginal: boolean;
}) {
  if (!maskedText) {
    return <span className="text-faint">No text was recognized in this document.</span>;
  }
  const parts = previewSegments(maskedText, hits, decisions, showOriginal);
  return (
    <>
      {parts.map((part, index) =>
        part.hit && part.redacted ? (
          <mark
            key={index}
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

/** Saved documents for the History tab of the Anonymize workspace. */
function HistoryPanel({
  documents,
  loading,
  onOpen,
  onDelete,
}: {
  documents: DocumentRecord[];
  loading: boolean;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center justify-between px-4 pt-4 pb-3 md:px-5">
        <div>
          <h2 className="text-[13px] font-bold text-fg">History</h2>
          <p className="mt-0.5 text-[11px] text-faint">
            {documents.length} {documents.length === 1 ? "document" : "documents"} saved
          </p>
        </div>
      </header>
      {loading && (
        <div className="flex items-center gap-2 px-5 py-4 text-[12px] text-muted">
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
          Loading history…
        </div>
      )}
      {!loading && documents.length === 0 && (
        <div className="flex flex-1 flex-col items-center justify-center px-6 py-12 text-center">
          <span className="flex size-10 items-center justify-center rounded-full bg-raised/60">
            <History className="size-4.5 text-faint" aria-hidden />
          </span>
          <p className="mt-3 text-[13px] text-muted">No documents yet</p>
        </div>
      )}
      {!loading && documents.length > 0 && (
        <div className="nice-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          <ul className="space-y-1.5">
            {documents.map((doc) => (
              <HistoryRow
                key={doc.id}
                doc={doc}
                onOpen={() => onOpen(doc.id)}
                onDelete={() => onDelete(doc.id)}
              />
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function HistoryRow({
  doc,
  onOpen,
  onDelete,
}: {
  doc: DocumentRecord;
  onOpen: () => void;
  onDelete: () => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const Icon = doc.sourceKind === "image" ? ImageIcon : FileText;
  return (
    <li className="rounded-lg border border-transparent px-2.5 py-2 transition-colors hover:border-line/60 hover:bg-raised/40">
      <div className="flex items-center gap-2.5">
        <Icon className="size-4 shrink-0 text-faint" aria-hidden />
        <button
          type="button"
          onClick={onOpen}
          className="min-w-0 flex-1 text-left"
          title={doc.originalRetained ? "Open in workspace" : "Original not retained"}
        >
          <span className="block truncate text-[13px] text-fg">{doc.name}</span>
          <span className="mt-0.5 block truncate text-[11px] text-faint">
            {formatDate(doc.createdAt)} · {doc.entityCount} hidden
            {!doc.originalRetained && " · original not kept"}
          </span>
        </button>
        {confirming ? (
          <span className="flex shrink-0 items-center gap-1.5 text-[11px]">
            <button
              type="button"
              onClick={() => {
                setConfirming(false);
                onDelete();
              }}
              className="font-bold text-danger hover:text-danger/80"
            >
              Delete
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="text-muted hover:text-fg"
            >
              Cancel
            </button>
          </span>
        ) : (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            aria-label={`Delete ${doc.name}`}
            title="Delete"
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-raised hover:text-danger"
          >
            <Trash2 className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
    </li>
  );
}

function formatDate(value: number) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(value));
  } catch {
    return new Date(value).toLocaleString();
  }
}
