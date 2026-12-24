// Image-page visual redaction helpers: face regions and manual boxes.
//
// Face detection uses the same local MediaPipe model as the Face blur route.
// Regions are stored in normalized page coordinates (0..1) so the review
// canvas, thumbnails and final PNG/PDF renderer all share one geometry.

import { detectFaces, loadImageFile, type BlurRegion } from "./blur.ts";
import {
  clampRect,
  type DocumentPage,
  type ImageRegion,
  type Rect,
} from "./document-model.ts";

/** Convert pixel-space face detections into normalized page regions. */
export function faceRegionsFromDetections(
  detections: BlurRegion[],
  width: number,
  height: number,
): ImageRegion[] {
  const pageWidth = Math.max(1, width);
  const pageHeight = Math.max(1, height);
  const regions: ImageRegion[] = [];
  for (const detection of detections) {
    if (detection.kind !== "FACE") continue;
    if (detection.width < 1 || detection.height < 1) continue;
    const rect = clampRect({
      x: detection.x / pageWidth,
      y: detection.y / pageHeight,
      width: detection.width / pageWidth,
      height: detection.height / pageHeight,
    });
    if (rect.width <= 0 || rect.height <= 0) continue;
    regions.push({
      id: `face-${regions.length + 1}`,
      rect,
      kind: "face",
      label: detection.label || `Face ${regions.length + 1}`,
      score: detection.score,
    });
  }
  return regions;
}

/**
 * Best-effort local face detection for an uploaded image. Offline model/CDN
 * failures never block OCR or export; the user can still add manual boxes.
 */
export async function detectImageFaceRegions(source: Blob): Promise<ImageRegion[]> {
  if (typeof window === "undefined" || typeof document === "undefined") return [];
  try {
    const file =
      source instanceof File
        ? source
        : new File([source], "image", { type: source.type || "image/png" });
    const image = await loadImageFile(file);
    const detections = await detectFaces(image);
    return faceRegionsFromDetections(detections, image.naturalWidth, image.naturalHeight);
  } catch {
    return [];
  }
}

/**
 * Best-effort local face detection on an already-rendered page canvas. PDF
 * pages are rasterized once so the same face geometry covers review, export
 * and thumbnails. Failures never block analysis; the user can still use the
 * optional Python service or review the page visually.
 */
export async function detectCanvasFaceRegions(
  canvas: HTMLCanvasElement,
): Promise<ImageRegion[]> {
  if (typeof window === "undefined" || typeof document === "undefined") return [];
  try {
    const detections = await detectFaces(canvas);
    return faceRegionsFromDetections(detections, canvas.width, canvas.height);
  } catch {
    return [];
  }
}

export function createManualRegion(
  rect: Rect,
  existing: ImageRegion[] = [],
): ImageRegion {
  const count = existing.filter((region) => region.kind === "manual").length;
  return {
    id: `manual-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    rect: clampRect(rect),
    kind: "manual",
    label: `Manual box ${count + 1}`,
  };
}

/** Return a new pages array with a manual box appended to one page. */
export function addManualRegion(
  pages: DocumentPage[],
  pageIndex: number,
  rect: Rect,
): { pages: DocumentPage[]; region: ImageRegion } {
  const page = pages[pageIndex];
  const region = createManualRegion(rect, page?.images ?? []);
  const next = pages.map((item, index) =>
    index === pageIndex ? { ...item, images: [...item.images, region] } : item,
  );
  return { pages: next, region };
}

/** Remove one manual box; detected face regions cannot be removed here. */
export function removeManualRegion(
  pages: DocumentPage[],
  pageIndex: number,
  regionId: string,
): DocumentPage[] {
  return pages.map((page, index) =>
    index === pageIndex
      ? {
          ...page,
          images: page.images.filter(
            (region) => !(region.kind === "manual" && region.id === regionId),
          ),
        }
      : page,
  );
}
