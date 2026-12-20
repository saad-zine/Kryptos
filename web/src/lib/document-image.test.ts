import assert from "node:assert/strict";
import test from "node:test";

import {
  addManualRegion,
  createManualRegion,
  faceRegionsFromDetections,
  removeManualRegion,
} from "./document-image.ts";
import type { BlurRegion } from "./blur.ts";
import type { DocumentPage } from "./document-model.ts";

test("face detections are normalized and clipped into page geometry", () => {
  const detections: BlurRegion[] = [
    {
      id: "face-0",
      x: 100,
      y: 50,
      width: 80,
      height: 100,
      kind: "FACE",
      label: "Face 1",
      score: 0.91,
    },
    {
      id: "manual-1",
      x: 0,
      y: 0,
      width: 20,
      height: 20,
      kind: "MANUAL",
      label: "Manual box",
    },
    {
      id: "pad",
      x: 380,
      y: 380,
      width: 40,
      height: 40,
      kind: "FACE",
      label: "Face 2",
    },
    { id: "empty", x: 10, y: 10, width: 0, height: 10, kind: "FACE", label: "Empty" },
  ];
  const regions = faceRegionsFromDetections(detections, 400, 400);
  assert.equal(regions.length, 2);
  assert.deepEqual(regions[0], {
    id: "face-1",
    rect: { x: 0.25, y: 0.125, width: 0.2, height: 0.25 },
    kind: "face",
    label: "Face 1",
    score: 0.91,
  });
  const clipped = regions[1].rect;
  assert.equal(clipped.x, 0.95);
  assert.equal(clipped.y, 0.95);
  assert.ok(Math.abs(clipped.width - 0.05) < 1e-9);
  assert.ok(Math.abs(clipped.height - 0.05) < 1e-9);
  assert.equal(regions[1].kind, "face");
});

test("manual boxes clamp to the page and number from existing boxes", () => {
  const existing = [
    { id: "face-1", rect: { x: 0, y: 0, width: 0.2, height: 0.2 }, kind: "face" as const },
    {
      id: "manual-1",
      rect: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      kind: "manual" as const,
      label: "Manual box 1",
    },
  ];
  const region = createManualRegion(
    { x: -0.2, y: 0.9, width: 0.6, height: 0.4 },
    existing,
  );
  assert.equal(region.kind, "manual");
  assert.equal(region.label, "Manual box 2");
  assert.equal(region.rect.x, 0);
  assert.equal(region.rect.y, 0.9);
  assert.equal(region.rect.width, 0.6);
  assert.ok(Math.abs(region.rect.height - 0.1) < 1e-9);
});

test("manual regions are added and removed without touching faces or other pages", () => {
  const pages: DocumentPage[] = [
    {
      index: 0,
      width: 400,
      height: 400,
      kind: "image",
      text: [],
      images: [
        {
          id: "face-1",
          rect: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 },
          kind: "face",
          label: "Face 1",
        },
      ],
    },
    {
      index: 1,
      width: 200,
      height: 200,
      kind: "image",
      text: [],
      images: [{ id: "manual-other", rect: { x: 0, y: 0, width: 0.5, height: 0.5 }, kind: "manual" }],
    },
  ];
  const added = addManualRegion(pages, 0, { x: 0.5, y: 0.6, width: 0.25, height: 0.2 });
  assert.equal(added.pages[0].images.length, 2);
  assert.equal(added.pages[0].images[0].id, "face-1");
  assert.equal(added.pages[0].images[1].id, added.region.id);
  assert.equal(pages[0].images.length, 1, "input pages are not mutated");
  assert.equal(added.pages[1], pages[1]);

  const removed = removeManualRegion(added.pages, 0, added.region.id);
  assert.deepEqual(
    removed[0].images.map((region) => region.id),
    ["face-1"],
  );
  assert.equal(removed[1].images.length, 1);
  assert.deepEqual(removeManualRegion(removed, 0, "face-1")[0].images.length, 1);
});
