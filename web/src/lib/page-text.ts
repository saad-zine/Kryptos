// Turn positioned text spans (embedded PDF text or OCR words) into reading
// order lines and a flat text map whose segments keep their source boxes.
//
// Kept free of browser / alias imports so the mapping can be unit-tested with
// the Node test runner and shared by OCR and PDF analysis.

import type { Rect, TextSpan } from "./document-model.ts";

export type PageTextSegment = {
  start: number;
  end: number;
  rect: Rect;
  source: TextSpan["source"];
  confidence?: number;
};

export type PageTextMap = {
  text: string;
  segments: PageTextSegment[];
};

function groupLines(spans: TextSpan[]): TextSpan[][] {
  const ordered = [...spans]
    .filter((span) => span.text.trim())
    .sort((a, b) => a.rect.y - b.rect.y || a.rect.x - b.rect.x);
  const lines: { center: number; height: number; spans: TextSpan[] }[] = [];
  for (const span of ordered) {
    const height = Math.max(0.001, span.rect.height);
    const center = span.rect.y + height / 2;
    let best: (typeof lines)[number] | null = null;
    let bestDistance = Infinity;
    for (const line of lines) {
      const distance = Math.abs(line.center - center);
      const tolerance = Math.min(height, line.height) * 0.5 + 0.002;
      if (distance <= tolerance && distance < bestDistance) {
        best = line;
        bestDistance = distance;
      }
    }
    if (best) {
      best.spans.push(span);
      // Running average keeps the center stable as words on the line arrive.
      best.center =
        (best.center * (best.spans.length - 1) + center) / best.spans.length;
    } else {
      lines.push({ center, height, spans: [span] });
    }
  }
  lines.sort((a, b) => a.center - b.center);
  return lines.map((line) => line.spans.sort((a, b) => a.rect.x - b.rect.x));
}

export function buildPageTextMap(spans: TextSpan[]): PageTextMap {
  // Group into lines by vertical overlap, then read left to right. Each
  // segment records its character range so a hit offset can be traced back to
  // the original word box.
  const lines = groupLines(spans);
  const segments: PageTextSegment[] = [];
  let text = "";
  lines.forEach((line, lineIndex) => {
    if (lineIndex > 0) text += "\n";
    line.forEach((span, spanIndex) => {
      const value = span.text.trim();
      if (!value) return;
      if (spanIndex > 0) text += " ";
      const start = text.length;
      text += value;
      segments.push({
        start,
        end: text.length,
        rect: span.rect,
        source: span.source,
        confidence: span.confidence,
      });
    });
  });
  return { text, segments };
}

export function textFromSpans(spans: TextSpan[]): string {
  return buildPageTextMap(spans).text;
}

function probabilityRect(rect: Rect, from: number, to: number, total: number): Rect {
  const span = Math.max(1, total);
  const a = Math.max(0, Math.min(1, from / span));
  const b = Math.max(a, Math.min(1, to / span));
  return {
    x: rect.x + rect.width * a,
    y: rect.y,
    width: Math.max(0, rect.width * (b - a)),
    height: rect.height,
  };
}

type CharMetrics = { cumulative: number[]; total: number };
const metricsCache = new Map<string, CharMetrics | null>();
let measureContext: CanvasRenderingContext2D | null | undefined;

function measureCharMetrics(text: string, height: number): CharMetrics | null {
  if (typeof document === "undefined") return null;
  const key = `${Math.round(height * 1000)}:${text}`;
  if (metricsCache.has(key)) return metricsCache.get(key) ?? null;
  if (measureContext === undefined) {
    try {
      measureContext = document.createElement("canvas").getContext("2d");
    } catch {
      measureContext = null;
    }
  }
  const ctx = measureContext;
  if (!ctx) {
    metricsCache.set(key, null);
    return null;
  }
  // Proportional glyph widths keep the redaction box aligned with the real
  // text even inside long PDF text runs. The scale is arbitrary; we normalize
  // widths to the span's actual page width.
  const fontPx = Math.max(1, height * 1000);
  ctx.font = `${fontPx}px sans-serif`;
  const cumulative = [0];
  let total = 0;
  for (const char of text) {
    total += ctx.measureText(char).width;
    cumulative.push(total);
  }
  if (total <= 0) {
    metricsCache.set(key, null);
    return null;
  }
  const metrics = { cumulative, total };
  metricsCache.set(key, metrics);
  return metrics;
}

function rectFromMetrics(rect: Rect, text: string, from: number, to: number): Rect {
  const metrics = measureCharMetrics(text, rect.height);
  if (!metrics) return probabilityRect(rect, from, to, text.length);
  const before = metrics.cumulative[Math.max(0, Math.min(text.length, from))];
  const through = metrics.cumulative[Math.max(0, Math.min(text.length, to))];
  const a = Math.max(0, Math.min(1, before / metrics.total));
  const b = Math.max(a, Math.min(1, through / metrics.total));
  return {
    x: rect.x + rect.width * a,
    y: rect.y,
    width: Math.max(0, rect.width * (b - a)),
    height: rect.height,
  };
}

/** Map a character range in a page's flat text to normalized page boxes. */
export function rectsForRange(map: PageTextMap, start: number, end: number): Rect[] {
  const rects: Rect[] = [];
  for (const segment of map.segments) {
    if (segment.end <= start || segment.start >= end) continue;
    const len = segment.end - segment.start;
    if (len <= 0) continue;
    const from = Math.max(start, segment.start) - segment.start;
    const to = Math.min(end, segment.end) - segment.start;
    const segmentText = map.text.slice(segment.start, segment.end);
    rects.push(rectFromMetrics(segment.rect, segmentText, from, to));
  }
  return rects;
}
