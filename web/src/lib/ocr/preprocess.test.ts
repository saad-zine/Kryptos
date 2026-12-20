import assert from "node:assert/strict";
import test from "node:test";
import {
  enhanceContrast,
  estimateNoise,
  estimateSkewDegrees,
  mapPreprocessBox,
  medianDenoise,
  preprocessRgba,
  preprocessTransform,
  resizeRgba,
  rotateRgba,
  toAnalysisGray,
  type RgbaImage,
} from "./preprocess.ts";

function page(width: number, height: number, background = 255): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < data.length; index += 4) {
    data[index] = background;
    data[index + 1] = background;
    data[index + 2] = background;
    data[index + 3] = 255;
  }
  return { data, width, height };
}

function fillRect(
  image: RgbaImage,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  value: number,
) {
  for (let y = Math.max(0, y1); y < Math.min(image.height, y2); y += 1) {
    for (let x = Math.max(0, x1); x < Math.min(image.width, x2); x += 1) {
      const offset = (y * image.width + x) * 4;
      image.data[offset] = value;
      image.data[offset + 1] = value;
      image.data[offset + 2] = value;
    }
  }
}

function textPage(width = 600, height = 400, value = 0): RgbaImage {
  const result = page(width, height);
  for (let index = 0; index < 8; index += 1) {
    const y = 40 + index * 40;
    fillRect(result, 40, y, width - 60, y + 10, value);
  }
  return result;
}

function grayscaleStd(image: RgbaImage): number {
  const gray = toAnalysisGray(image, 10000);
  let sum = 0;
  for (const value of gray.data) sum += value;
  const mean = sum / gray.data.length;
  let variance = 0;
  for (const value of gray.data) variance += (value - mean) ** 2;
  return Math.sqrt(variance / gray.data.length);
}

test("downscales oversized pages and upscales small images", () => {
  const large = page(3000, 4000);
  const down = preprocessRgba(large, { deskew: false, enhance: false });
  assert.equal(Math.max(down.image.width, down.image.height), 2560);
  assert.equal(down.image.width, 1920);
  assert.ok(down.resizeScale < 1);
  assert.ok(down.steps.some((step) => step.startsWith("resize")));

  const small = textPage(300, 200);
  const up = preprocessRgba(small, { deskew: false, enhance: false });
  assert.equal(up.image.width, 600);
  assert.equal(up.image.height, 400);
  assert.equal(up.resizeScale, 2);
});

test("estimates and corrects a skewed document", () => {
  const straight = textPage();
  const skewed = rotateRgba(straight, 6);
  const angle = estimateSkewDegrees(skewed);
  assert.ok(Math.abs(Math.abs(angle) - 6) <= 2, `unexpected angle: ${angle}`);
  assert.ok(angle < 0, `expected clockwise correction, got ${angle}`);

  const processed = preprocessRgba(skewed, {
    maxEdge: 10000,
    minEdge: 0,
    enhance: false,
    deskew: true,
  });
  assert.ok(Math.abs(processed.skewDegrees) >= 0.3);
  assert.ok(processed.steps.some((step) => step.startsWith("deskew ")));
  // The corrected page is close to horizontal again.
  assert.ok(Math.abs(estimateSkewDegrees(processed.image)) < 1.5);
});

test("blank pages are never rotated", () => {
  const blank = page(600, 400);
  assert.equal(estimateSkewDegrees(blank), 0);
  const processed = preprocessRgba(blank, { enhance: false, deskew: true });
  assert.equal(processed.skewDegrees, 0);
  assert.ok(!processed.steps.some((step) => step.startsWith("deskew")));
});

test("large filled blobs do not tilt straight text", () => {
  const image = page(1600, 1000);
  for (let index = 0; index < 3; index += 1) {
    const y = 60 + index * 60;
    fillRect(image, 120, y, 1100, y + 8, 0);
  }
  for (let y = 640; y < 900; y += 1) {
    for (let x = 1240; x < 1500; x += 1) {
      if ((x - 1370) ** 2 + (y - 770) ** 2 <= 260 ** 2) fillRect(image, x, y, x + 1, y + 1, 40);
    }
  }
  assert.equal(estimateSkewDegrees(image), 0);
});

test("clean pages skip median denoising, noisy scans get it", () => {
  const clean = textPage();
  const cleanResult = preprocessRgba(clean, { maxEdge: 10000, minEdge: 0, deskew: false });
  assert.ok(estimateNoise(clean) < 3);
  assert.ok(cleanResult.steps.includes("denoise skipped (clean)"));
  assert.ok(!cleanResult.steps.some((step) => step.startsWith("median blur")));

  const noisy = page(200, 160, 180);
  let seed = 7;
  for (let index = 0; index < noisy.data.length; index += 4) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const noise = ((seed / 0xffffffff) * 2 - 1) * 30;
    for (let channel = 0; channel < 3; channel += 1) {
      noisy.data[index + channel] = Math.max(0, Math.min(255, 180 + noise + ((index / 4) % 3) * 5));
    }
  }
  assert.ok(estimateNoise(noisy) >= 3, `noise: ${estimateNoise(noisy)}`);
  const noisyResult = preprocessRgba(noisy, { maxEdge: 10000, minEdge: 0, deskew: false });
  assert.ok(noisyResult.steps.some((step) => step.startsWith("median blur")));
});

test("local contrast enhancement increases low-contrast separation", () => {
  const lowContrast = page(240, 180, 175);
  for (let index = 0; index < 6; index += 1) {
    const y = 20 + index * 25;
    fillRect(lowContrast, 20, y, 220, y + 8, 140);
  }
  const before = grayscaleStd(lowContrast);
  const enhanced = enhanceContrast(lowContrast);
  const after = grayscaleStd(enhanced);
  assert.ok(after > before * 1.02, `before ${before}, after ${after}`);
});

test("preprocessing never mutates the caller buffer", () => {
  const input = textPage();
  const snapshot = Uint8ClampedArray.from(input.data);
  preprocessRgba(input, { deskew: true, enhance: true });
  assert.deepEqual(input.data, snapshot);
});

test("resize and rotate keep the requested geometry", () => {
  const resized = resizeRgba(page(100, 50), 0.5);
  assert.deepEqual([resized.width, resized.height], [50, 25]);
  const rotated = rotateRgba(page(200, 100), 90);
  assert.ok(rotated.width >= 99 && rotated.height >= 199);
});

test("empty images are returned unchanged", () => {
  const empty: RgbaImage = { data: new Uint8ClampedArray(0), width: 0, height: 0 };
  const result = preprocessRgba(empty);
  assert.equal(result.image, empty);
  assert.equal(result.resizeScale, 1);
  assert.equal(result.skewDegrees, 0);
});

test("medianDenoise preserves alpha and limits outliers", () => {
  const image = page(5, 5, 100);
  const center = (2 * 5 + 2) * 4;
  image.data[center] = 255;
  const filtered = medianDenoise(image);
  assert.ok(filtered.data[center] < 200);
  for (let index = 3; index < filtered.data.length; index += 4) {
    assert.equal(filtered.data[index], 255);
  }
});

test("maps OCR boxes back through resize and rotation", () => {
  const small = textPage(300, 200);
  const scaled = preprocessRgba(small, { deskew: false, enhance: false });
  const scaleTransform = preprocessTransform(small, scaled);
  assert.equal(scaleTransform.resizeScale, 2);
  assert.deepEqual(
    mapPreprocessBox({ x0: 100, y0: 50, x1: 200, y1: 100 }, scaleTransform),
    { x0: 50, y0: 25, x1: 100, y1: 50 },
  );

  const skewed = rotateRgba(textPage(600, 400), 6);
  const processed = preprocessRgba(skewed, {
    maxEdge: 10000,
    minEdge: 0,
    enhance: false,
    deskew: true,
  });
  const transform = preprocessTransform(skewed, processed);
  assert.ok(Math.abs(transform.skewDegrees) >= 0.3);
  const whole = mapPreprocessBox(
    { x0: 0, y0: 0, x1: processed.image.width, y1: processed.image.height },
    transform,
  );
  // The rotated canvas bounds cover the whole source page, edges included.
  assert.ok(whole.x0 <= 1 && whole.y0 <= 1, JSON.stringify(whole));
  assert.ok(whole.x1 >= skewed.width - 1 && whole.y1 >= skewed.height - 1, JSON.stringify(whole));
  // A centred box stays centred after mapping back.
  const center = mapPreprocessBox(
    {
      x0: processed.image.width / 2 - 10,
      y0: processed.image.height / 2 - 10,
      x1: processed.image.width / 2 + 10,
      y1: processed.image.height / 2 + 10,
    },
    transform,
  );
  const centerX = (center.x0 + center.x1) / 2;
  const centerY = (center.y0 + center.y1) / 2;
  assert.ok(Math.abs(centerX - skewed.width / 2) < 2, `centerX ${centerX}`);
  assert.ok(Math.abs(centerY - skewed.height / 2) < 2, `centerY ${centerY}`);
});
