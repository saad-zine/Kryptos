// Local OCR preprocessing for scanned pages and images.
//
// Everything here works on plain RGBA pixel buffers before OCR recognizes a
// page or image. The pipeline mirrors the Python imaging path:
//
//   resize -> deskew (projection profile) -> conditional median denoise ->
//   tile-based local contrast (CLAHE-like)
//
// No pixel ever leaves the process; `steps` records what was applied so the
// behaviour is documented per page. OCR word boxes are mapped back to the
// source canvas through the same resize/rotation transform.

export type RgbaImage = {
  data: Uint8ClampedArray;
  width: number;
  height: number;
};

export type PreprocessOptions = {
  /** Rotate crooked scans back to horizontal when a skew is detected. */
  deskew?: boolean;
  /** Apply conditional denoise and local contrast on the luminance channel. */
  enhance?: boolean;
  /** Longest edge in pixels after resizing (guards memory/runtime). */
  maxEdge?: number;
  /** Shortest edge below which the page is upscaled for small text. */
  minEdge?: number;
  /** Maximum upscale factor applied to small images. */
  maxUpscale?: number;
  maxSkewDegrees?: number;
  skewStepDegrees?: number;
  /** Minimum |skew| (degrees) worth rotating; smaller values are noise. */
  minDeskewDegrees?: number;
  /** Immerkaer-style noise estimate above which median denoise is applied. */
  noiseThreshold?: number;
  /** Working edge used to estimate skew/noise quickly on large pages. */
  analysisEdge?: number;
  /** CLAHE-like clip limit (1.0-2.0 keeps local contrast natural). */
  contrastClipLimit?: number;
  contrastGrid?: number;
};

export type PreprocessResult = {
  image: RgbaImage;
  /** Resize factor applied (processed size = original size * resizeScale). */
  resizeScale: number;
  /** Deskew correction applied in degrees (positive = counter-clockwise). */
  skewDegrees: number;
  steps: string[];
};

export const PREPROCESS_DEFAULTS = {
  maxEdge: 2560,
  minEdge: 1000,
  maxUpscale: 2,
  maxSkewDegrees: 15,
  skewStepDegrees: 0.5,
  minDeskewDegrees: 0.3,
  noiseThreshold: 3,
  analysisEdge: 600,
  contrastClipLimit: 1.5,
  contrastGrid: 8,
} as const;

type GrayImage = {
  data: Uint8Array;
  width: number;
  height: number;
};

function luma(red: number, green: number, blue: number): number {
  return 0.299 * red + 0.587 * green + 0.114 * blue;
}

/** RGBA -> grayscale, sampled down to at most `maxEdge` on the long side. */
export function toAnalysisGray(image: RgbaImage, maxEdge: number): GrayImage {
  const { width, height, data } = image;
  if (width === 0 || height === 0) return { data: new Uint8Array(0), width: 0, height: 0 };
  const longest = Math.max(width, height);
  const scale = maxEdge > 0 && longest > maxEdge ? maxEdge / longest : 1;
  const outWidth = Math.max(1, Math.round(width * scale));
  const outHeight = Math.max(1, Math.round(height * scale));
  const out = new Uint8Array(outWidth * outHeight);

  for (let y = 0; y < outHeight; y += 1) {
    const sy = Math.min(height - 1, Math.floor((y + 0.5) / scale));
    const rowOffset = sy * width * 4;
    for (let x = 0; x < outWidth; x += 1) {
      const sx = Math.min(width - 1, Math.floor((x + 0.5) / scale));
      const offset = rowOffset + sx * 4;
      out[y * outWidth + x] = Math.round(luma(data[offset], data[offset + 1], data[offset + 2]));
    }
  }
  return { data: out, width: outWidth, height: outHeight };
}

/** Full-resolution grayscale copy (used by the denoise/contrast passes). */
export function toGray(image: RgbaImage): GrayImage {
  const { width, height, data } = image;
  const out = new Uint8Array(width * height);
  for (let index = 0, offset = 0; index < out.length; index += 1, offset += 4) {
    out[index] = Math.round(luma(data[offset], data[offset + 1], data[offset + 2]));
  }
  return { data: out, width, height };
}

function otsuThreshold(gray: Uint8Array): number {
  const histogram = new Uint32Array(256);
  for (let index = 0; index < gray.length; index += 1) histogram[gray[index]] += 1;
  const total = gray.length;
  let sum = 0;
  for (let value = 0; value < 256; value += 1) sum += value * histogram[value];
  let sumBackground = 0;
  let weightBackground = 0;
  let bestThreshold = 127;
  let bestVariance = -1;
  for (let value = 0; value < 256; value += 1) {
    weightBackground += histogram[value];
    if (weightBackground === 0) continue;
    const weightForeground = total - weightBackground;
    if (weightForeground === 0) break;
    sumBackground += value * histogram[value];
    const meanBackground = sumBackground / weightBackground;
    const meanForeground = (sum - sumBackground) / weightForeground;
    const diff = meanBackground - meanForeground;
    const variance = weightBackground * weightForeground * diff * diff;
    if (variance > bestVariance) {
      bestVariance = variance;
      bestThreshold = value;
    }
  }
  return bestThreshold;
}

function inverseBinary(gray: Uint8Array): Uint8Array {
  const threshold = otsuThreshold(gray);
  const mask = new Uint8Array(gray.length);
  for (let index = 0; index < gray.length; index += 1) {
    if (gray[index] < threshold) mask[index] = 1;
  }
  return mask;
}

/**
 * Drop large, mostly filled connected components (photos, portraits,
 * illustrations). Their projection variance would outweigh the text lines and
 * make the deskew rotate a perfectly straight page.
 */
function dropLargeBlobs(mask: Uint8Array, width: number, height: number): Uint8Array {
  const maxWidth = Math.max(8, 0.15 * width);
  const maxHeight = Math.max(8, 0.15 * height);
  const labels = new Int32Array(mask.length);
  const stack = new Int32Array(mask.length);
  const keep = new Uint8Array(mask.length);
  let nextLabel = 0;

  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || labels[start]) continue;
    nextLabel += 1;
    let top = 0;
    stack[top++] = start;
    labels[start] = nextLabel;
    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;
    let area = 0;
    const pixels: number[] = [];

    while (top > 0) {
      const index = stack[--top];
      pixels.push(index);
      area += 1;
      const x = index % width;
      const y = (index - x) / width;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      const neighbors = [
        x > 0 ? index - 1 : -1,
        x + 1 < width ? index + 1 : -1,
        y > 0 ? index - width : -1,
        y + 1 < height ? index + width : -1,
      ];
      for (const neighbor of neighbors) {
        if (neighbor >= 0 && mask[neighbor] && !labels[neighbor]) {
          labels[neighbor] = nextLabel;
          stack[top++] = neighbor;
        }
      }
    }

    const componentWidth = maxX - minX + 1;
    const componentHeight = maxY - minY + 1;
    const boxArea = Math.max(1, componentWidth * componentHeight);
    const isLargeBlob =
      componentWidth >= maxWidth && componentHeight >= maxHeight && area / boxArea >= 0.45;
    if (!isLargeBlob) {
      for (const index of pixels) keep[index] = 1;
    }
  }
  return keep;
}

/**
 * Rotate a binary mask in place dimensions (no expansion) for projection
 * scoring. Nearest-neighbour keeps the search cheap; outside is background.
 */
function rotateMask(mask: Uint8Array, width: number, height: number, degrees: number): Uint8Array {
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const centerX = width / 2;
  const centerY = height / 2;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const dy = y + 0.5 - centerY;
    for (let x = 0; x < width; x += 1) {
      const dx = x + 0.5 - centerX;
      // Inverse of the visual counter-clockwise rotation.
      const sx = Math.floor(dx * cos - dy * sin + centerX);
      const sy = Math.floor(dx * sin + dy * cos + centerY);
      if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
      out[y * width + x] = mask[sy * width + sx];
    }
  }
  return out;
}

function projectionVariance(mask: Uint8Array, width: number, height: number): number {
  const rows = new Float64Array(height);
  for (let y = 0; y < height; y += 1) {
    let sum = 0;
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) sum += mask[rowOffset + x];
    rows[y] = sum;
  }
  let mean = 0;
  for (let y = 0; y < height; y += 1) mean += rows[y];
  mean /= height;
  let variance = 0;
  for (let y = 0; y < height; y += 1) {
    const diff = rows[y] - mean;
    variance += diff * diff;
  }
  return variance / height;
}

/**
 * Estimate document skew from the horizontal projection profile.
 * Returns the correction angle in degrees (positive = visually
 * counter-clockwise, matching the Python imaging pipeline).
 */
export function estimateSkewDegrees(
  image: RgbaImage,
  options: Pick<PreprocessOptions, "maxSkewDegrees" | "skewStepDegrees" | "analysisEdge"> = {},
): number {
  if (image.width < 8 || image.height < 8) return 0;
  const analysisEdge = options.analysisEdge ?? PREPROCESS_DEFAULTS.analysisEdge;
  const maxAngle = options.maxSkewDegrees ?? PREPROCESS_DEFAULTS.maxSkewDegrees;
  const step = Math.max(0.1, options.skewStepDegrees ?? PREPROCESS_DEFAULTS.skewStepDegrees);

  const gray = toAnalysisGray(image, analysisEdge);
  const ink = inverseBinary(gray.data);
  let inkCount = 0;
  for (let index = 0; index < ink.length; index += 1) inkCount += ink[index];
  if (inkCount < 50) return 0;

  const filtered = dropLargeBlobs(ink, gray.width, gray.height);
  let filteredCount = 0;
  for (let index = 0; index < filtered.length; index += 1) filteredCount += filtered[index];
  if (filteredCount < 50) return 0;

  let bestAngle = 0;
  let bestScore = -1;
  // Multiply the step to avoid accumulating floating-point drift.
  const steps = Math.round((maxAngle * 2) / step);
  for (let index = 0; index <= steps; index += 1) {
    const angle = -maxAngle + index * step;
    const rotated =
      Math.abs(angle) < 1e-9
        ? filtered
        : rotateMask(filtered, gray.width, gray.height, angle);
    const score = projectionVariance(rotated, gray.width, gray.height);
    if (score > bestScore) {
      bestScore = score;
      bestAngle = angle;
    }
  }
  return Math.round(bestAngle * 100) / 100;
}

/** Immerkaer-style fast noise estimate; clean renders score near zero. */
export function estimateNoise(
  image: RgbaImage,
  analysisEdge: number = PREPROCESS_DEFAULTS.analysisEdge,
): number {
  const gray = toAnalysisGray(image, analysisEdge);
  const { data, width, height } = gray;
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const offset = y * width + x;
      const response =
        data[offset - width - 1] -
        2 * data[offset - width] +
        data[offset - width + 1] -
        2 * data[offset - 1] +
        4 * data[offset] -
        2 * data[offset + 1] +
        data[offset + width - 1] -
        2 * data[offset + width] +
        data[offset + width + 1];
      sum += Math.abs(response);
      count += 1;
    }
  }
  return count === 0 ? 0 : (sum / count) * (Math.sqrt(Math.PI / 2) / 6);
}

function median9(values: number[]): number {
  // Insertion sort is fastest for nine elements.
  for (let i = 1; i < values.length; i += 1) {
    const key = values[i];
    let j = i - 1;
    while (j >= 0 && values[j] > key) {
      values[j + 1] = values[j];
      j -= 1;
    }
    values[j + 1] = key;
  }
  return values[4];
}

/** 3x3 median filter on each RGB channel (alpha is preserved). */
export function medianDenoise(image: RgbaImage): RgbaImage {
  const { width, height } = image;
  const out = new Uint8ClampedArray(image.data.length);
  out.set(image.data);
  const red: number[] = [];
  const green: number[] = [];
  const blue: number[] = [];
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      red.length = 0;
      green.length = 0;
      blue.length = 0;
      for (let oy = -1; oy <= 1; oy += 1) {
        const row = (y + oy) * width * 4;
        for (let ox = -1; ox <= 1; ox += 1) {
          const offset = row + (x + ox) * 4;
          red.push(image.data[offset]);
          green.push(image.data[offset + 1]);
          blue.push(image.data[offset + 2]);
        }
      }
      const offset = (y * width + x) * 4;
      out[offset] = median9(red);
      out[offset + 1] = median9(green);
      out[offset + 2] = median9(blue);
    }
  }
  return { data: out, width, height };
}

/** Bilinear RGBA resize. Scale > 1 upscales, < 1 downscales. */
export function resizeRgba(image: RgbaImage, scale: number): RgbaImage {
  if (Math.abs(scale - 1) < 1e-6) return image;
  const outWidth = Math.max(1, Math.round(image.width * scale));
  const outHeight = Math.max(1, Math.round(image.height * scale));
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  const scaleX = image.width / outWidth;
  const scaleY = image.height / outHeight;

  for (let y = 0; y < outHeight; y += 1) {
    const sourceY = Math.min(image.height - 1, Math.max(0, (y + 0.5) * scaleY - 0.5));
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(image.height - 1, y0 + 1);
    const wy = sourceY - y0;
    for (let x = 0; x < outWidth; x += 1) {
      const sourceX = Math.min(image.width - 1, Math.max(0, (x + 0.5) * scaleX - 0.5));
      const x0 = Math.floor(sourceX);
      const x1 = Math.min(image.width - 1, x0 + 1);
      const wx = sourceX - x0;
      const p00 = (y0 * image.width + x0) * 4;
      const p01 = (y0 * image.width + x1) * 4;
      const p10 = (y1 * image.width + x0) * 4;
      const p11 = (y1 * image.width + x1) * 4;
      const outOffset = (y * outWidth + x) * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        const top = image.data[p00 + channel] * (1 - wx) + image.data[p01 + channel] * wx;
        const bottom = image.data[p10 + channel] * (1 - wx) + image.data[p11 + channel] * wx;
        out[outOffset + channel] = Math.round(top * (1 - wy) + bottom * wy);
      }
    }
  }
  return { data: out, width: outWidth, height: outHeight };
}

/**
 * Rotate around the centre and grow the canvas so nothing is cropped.
 * Positive degrees rotate the content counter-clockwise (visual).
 * Outside pixels are filled white (the paper background).
 */
export function rotateRgba(image: RgbaImage, degrees: number): RgbaImage {
  const radians = (degrees * Math.PI) / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  const { width, height, data } = image;
  const outWidth = Math.max(1, Math.round(Math.abs(width * cos) + Math.abs(height * sin)));
  const outHeight = Math.max(1, Math.round(Math.abs(width * sin) + Math.abs(height * cos)));
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  const sourceCenterX = width / 2;
  const sourceCenterY = height / 2;
  const targetCenterX = outWidth / 2;
  const targetCenterY = outHeight / 2;

  for (let y = 0; y < outHeight; y += 1) {
    const dy = y + 0.5 - targetCenterY;
    for (let x = 0; x < outWidth; x += 1) {
      const dx = x + 0.5 - targetCenterX;
      const sx = dx * cos - dy * sin + sourceCenterX - 0.5;
      const sy = dx * sin + dy * cos + sourceCenterY - 0.5;
      const outOffset = (y * outWidth + x) * 4;
      if (sx < -0.5 || sy < -0.5 || sx > width - 0.5 || sy > height - 0.5) {
        out[outOffset] = 255;
        out[outOffset + 1] = 255;
        out[outOffset + 2] = 255;
        out[outOffset + 3] = 255;
        continue;
      }
      const clampedX = Math.min(width - 1, Math.max(0, sx));
      const clampedY = Math.min(height - 1, Math.max(0, sy));
      const x0 = Math.floor(clampedX);
      const y0 = Math.floor(clampedY);
      const x1 = Math.min(width - 1, x0 + 1);
      const y1 = Math.min(height - 1, y0 + 1);
      const wx = clampedX - x0;
      const wy = clampedY - y0;
      const p00 = (y0 * width + x0) * 4;
      const p01 = (y0 * width + x1) * 4;
      const p10 = (y1 * width + x0) * 4;
      const p11 = (y1 * width + x1) * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        const top = data[p00 + channel] * (1 - wx) + data[p01 + channel] * wx;
        const bottom = data[p10 + channel] * (1 - wx) + data[p11 + channel] * wx;
        out[outOffset + channel] = Math.round(top * (1 - wy) + bottom * wy);
      }
    }
  }
  return { data: out, width: outWidth, height: outHeight };
}

type Lut = Uint8Array;

function buildTileLuts(
  gray: GrayImage,
  grid: number,
  clipLimit: number,
): { luts: Lut[]; tileWidth: number; tileHeight: number } {
  const { data, width, height } = gray;
  const tilesX = Math.max(1, Math.min(grid, width));
  const tilesY = Math.max(1, Math.min(grid, height));
  const tileWidth = width / tilesX;
  const tileHeight = height / tilesY;
  const luts: Lut[] = [];

  for (let tileY = 0; tileY < tilesY; tileY += 1) {
    for (let tileX = 0; tileX < tilesX; tileX += 1) {
      const x0 = Math.floor(tileX * tileWidth);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((tileX + 1) * tileWidth)));
      const y0 = Math.floor(tileY * tileHeight);
      const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((tileY + 1) * tileHeight)));
      const histogram = new Uint32Array(256);
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          histogram[data[y * width + x]] += 1;
          count += 1;
        }
      }
      const clip = Math.max(1, Math.round((clipLimit * count) / 256));
      let clipped = 0;
      for (let value = 0; value < 256; value += 1) {
        if (histogram[value] > clip) {
          clipped += histogram[value] - clip;
          histogram[value] = clip;
        }
      }
      if (clipped > 0) {
        const share = Math.floor(clipped / 256);
        const remainder = clipped - share * 256;
        for (let value = 0; value < 256; value += 1) {
          histogram[value] += share;
          // Spread the leftover evenly across all bins (Bresenham) instead of
          // piling it on the low bins, which would flatten local contrast.
          if (
            Math.floor(((value + 1) * remainder) / 256) >
            Math.floor((value * remainder) / 256)
          ) {
            histogram[value] += 1;
          }
        }
      }
      const lut = new Uint8Array(256);
      let cumulative = 0;
      for (let value = 0; value < 256; value += 1) {
        cumulative += histogram[value];
        lut[value] = Math.round((cumulative / Math.max(1, count)) * 255);
      }
      luts.push(lut);
    }
  }
  return { luts, tileWidth, tileHeight };
}

/**
 * CLAHE-like contrast on luminance with bilinear interpolation between tile
 * LUTs. Colour is preserved by adding the luminance delta to RGB channels.
 */
export function enhanceContrast(
  image: RgbaImage,
  clipLimit: number = PREPROCESS_DEFAULTS.contrastClipLimit,
  grid: number = PREPROCESS_DEFAULTS.contrastGrid,
): RgbaImage {
  const { width, height, data } = image;
  if (width < 2 || height < 2) return image;
  const gray = toGray(image);
  const { luts, tileWidth, tileHeight } = buildTileLuts(gray, grid, clipLimit);
  const tilesX = Math.max(1, Math.min(grid, width));
  const tilesY = Math.max(1, Math.min(grid, height));
  const lutsPerRow = tilesX;
  const tileIndex = (tx: number, ty: number) =>
    luts[Math.min(tilesY - 1, Math.max(0, ty)) * lutsPerRow + Math.min(tilesX - 1, Math.max(0, tx))];
  const out = new Uint8ClampedArray(data.length);

  for (let y = 0; y < height; y += 1) {
    const gy = (y + 0.5) / tileHeight - 0.5;
    const ty0 = Math.floor(gy);
    const wy = gy - ty0;
    for (let x = 0; x < width; x += 1) {
      const gx = (x + 0.5) / tileWidth - 0.5;
      const tx0 = Math.floor(gx);
      const wx = gx - tx0;
      const offset = (y * width + x) * 4;
      const original = gray.data[y * width + x];
      const top =
        tileIndex(tx0, ty0)[original] * (1 - wx) + tileIndex(tx0 + 1, ty0)[original] * wx;
      const bottom =
        tileIndex(tx0, ty0 + 1)[original] * (1 - wx) + tileIndex(tx0 + 1, ty0 + 1)[original] * wx;
      const mapped = top * (1 - wy) + bottom * wy;
      const delta = Math.round(mapped - original);
      out[offset] = data[offset] + delta;
      out[offset + 1] = data[offset + 1] + delta;
      out[offset + 2] = data[offset + 2] + delta;
      out[offset + 3] = data[offset + 3];
    }
  }
  return { data: out, width, height };
}

/**
 * Run the full local preprocessing pipeline on an RGBA buffer.
 * Returns the processed buffer plus what was applied, so callers can scale
 * OCR geometry and report/document the behavior.
 */
export function preprocessRgba(
  image: RgbaImage,
  options: PreprocessOptions = {},
): PreprocessResult {
  const merged = {
    ...PREPROCESS_DEFAULTS,
    ...options,
    deskew: options.deskew ?? true,
    enhance: options.enhance ?? true,
  };
  const steps: string[] = [];
  if (image.width <= 0 || image.height <= 0) {
    return { image, resizeScale: 1, skewDegrees: 0, steps };
  }

  let work: RgbaImage = image;
  const longest = Math.max(work.width, work.height);
  const shortest = Math.min(work.width, work.height);
  let resizeScale = 1;
  if (merged.maxEdge > 0 && longest > merged.maxEdge) {
    resizeScale = merged.maxEdge / longest;
  } else if (merged.minEdge > 0 && shortest < merged.minEdge) {
    resizeScale = Math.min(merged.maxUpscale, merged.minEdge / shortest);
    if (merged.maxEdge > 0) resizeScale = Math.min(resizeScale, merged.maxEdge / longest);
  }
  if (Math.abs(resizeScale - 1) > 1e-6) {
    work = resizeRgba(work, resizeScale);
    steps.push(`resize x${resizeScale.toFixed(3)}`);
  } else {
    resizeScale = 1;
  }

  let skewDegrees = 0;
  if (merged.deskew) {
    const angle = estimateSkewDegrees(work, {
      maxSkewDegrees: merged.maxSkewDegrees,
      skewStepDegrees: merged.skewStepDegrees,
      analysisEdge: merged.analysisEdge,
    });
    const limit = merged.maxSkewDegrees;
    if (Math.abs(angle) >= merged.minDeskewDegrees && Math.abs(angle) <= limit) {
      work = rotateRgba(work, angle);
      skewDegrees = angle;
      steps.push(`deskew ${angle >= 0 ? "+" : ""}${angle.toFixed(2)} deg`);
    }
  }

  if (merged.enhance) {
    const noise = estimateNoise(work, merged.analysisEdge);
    if (noise >= merged.noiseThreshold) {
      work = medianDenoise(work);
      steps.push(`median blur (noise ${noise.toFixed(1)})`);
    } else {
      steps.push("denoise skipped (clean)");
    }
    work = enhanceContrast(work, merged.contrastClipLimit, merged.contrastGrid);
    steps.push("clahe");
  }

  return { image: work, resizeScale, skewDegrees, steps };
}

export type PreprocessTransform = {
  sourceWidth: number;
  sourceHeight: number;
  resizedWidth: number;
  resizedHeight: number;
  outputWidth: number;
  outputHeight: number;
  resizeScale: number;
  skewDegrees: number;
};

/** Describe how the processed image maps back to the source image pixels. */
export function preprocessTransform(
  source: { width: number; height: number },
  result: Pick<PreprocessResult, "image" | "resizeScale" | "skewDegrees">,
): PreprocessTransform {
  const resizeScale = result.resizeScale > 0 ? result.resizeScale : 1;
  const resizedWidth = Math.max(1, Math.round(source.width * resizeScale));
  const resizedHeight = Math.max(1, Math.round(source.height * resizeScale));
  return {
    sourceWidth: Math.max(1, source.width),
    sourceHeight: Math.max(1, source.height),
    resizedWidth,
    resizedHeight,
    outputWidth: Math.max(1, result.image.width),
    outputHeight: Math.max(1, result.image.height),
    resizeScale,
    skewDegrees: result.skewDegrees,
  };
}

/** Convert a processed-image point back to source-image pixel coordinates. */
export function mapPreprocessPoint(
  x: number,
  y: number,
  transform: PreprocessTransform,
): { x: number; y: number } {
  let resizedX = x;
  let resizedY = y;
  if (Math.abs(transform.skewDegrees) > 1e-9) {
    const radians = (transform.skewDegrees * Math.PI) / 180;
    const cos = Math.cos(radians);
    const sin = Math.sin(radians);
    const dx = x - transform.outputWidth / 2;
    const dy = y - transform.outputHeight / 2;
    resizedX = dx * cos - dy * sin + transform.resizedWidth / 2;
    resizedY = dx * sin + dy * cos + transform.resizedHeight / 2;
  }
  return {
    x: Math.min(transform.sourceWidth, Math.max(0, resizedX / transform.resizeScale)),
    y: Math.min(transform.sourceHeight, Math.max(0, resizedY / transform.resizeScale)),
  };
}

/**
 * Map an OCR word box measured on the preprocessed image back to source
 * pixels. Rotated boxes return the axis-aligned bounds of their four corners.
 */
export function mapPreprocessBox(
  box: { x0: number; y0: number; x1: number; y1: number },
  transform: PreprocessTransform,
): { x0: number; y0: number; x1: number; y1: number } {
  const corners = [
    mapPreprocessPoint(box.x0, box.y0, transform),
    mapPreprocessPoint(box.x1, box.y0, transform),
    mapPreprocessPoint(box.x1, box.y1, transform),
    mapPreprocessPoint(box.x0, box.y1, transform),
  ];
  const xs = corners.map((point) => point.x);
  const ys = corners.map((point) => point.y);
  return {
    x0: Math.min(...xs),
    y0: Math.min(...ys),
    x1: Math.max(...xs),
    y1: Math.max(...ys),
  };
}
