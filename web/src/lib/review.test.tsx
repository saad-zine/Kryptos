import { expect, it } from "vitest";
import { anonymize } from "@/lib/anonymize";
import type { DocumentEntity } from "@/lib/document-model";
import {
  EMPTY_OVERRIDES,
  buildExportState,
  bulkSetEnabled,
  entitiesFromHits,
  filterEntities,
  isEntityEnabled,
  projectReview,
  setOccurrenceEnabled,
  toggleEntity,
  toggleOccurrence,
} from "@/lib/review";

const SOURCE = "Email amina@example.test and amina@example.test. Phone +33 6 12 34 56 78.";

function build() {
  const result = anonymize(SOURCE, [], true, []);
  const entities = entitiesFromHits(result.hits, result.occurrences, SOURCE);
  return { result, entities };
}

it("projects exact occurrences and keeps excluded ones in clear", () => {
  const { entities } = build();
  const all = projectReview([{ index: 0, text: SOURCE }], entities, EMPTY_OVERRIDES);
  expect(all.enabledValues).toBe(2);
  expect(all.totalOccurrences).toBe(3);
  expect(all.text).not.toContain("amina@example.test");
  expect(all.text).toContain("[[EMAIL_1]]");

  const email = entities.find((entity) => entity.value === "amina@example.test")!;
  const firstOccurrence = email.occurrences[0];
  const partial = setOccurrenceEnabled(EMPTY_OVERRIDES, email, firstOccurrence.id, false);
  const projected = projectReview([{ index: 0, text: SOURCE }], entities, partial);
  expect(projected.enabledOccurrences).toBe(2);
  expect(projected.text.match(/amina@example\.test/g)).toHaveLength(1);
  expect(projected.text.match(/\[\[EMAIL_1\]\]/g)).toHaveLength(1);
  // Only the excluded occurrence displays the original value.
  const output = projected.pages[0].outputSegments.filter(
    (segment) => segment.type === "occurrence",
  );
  expect(
    output.filter((segment) => segment.type === "occurrence" && segment.display === "amina@example.test"),
  ).toHaveLength(1);

  const untouched = toggleEntity(EMPTY_OVERRIDES, email);
  expect(isEntityEnabled(email, untouched)).toBe(false);
  expect(projectReview([{ index: 0, text: SOURCE }], entities, untouched).text).toBe(
    "Email amina@example.test and amina@example.test. Phone [[PHONE_1]].",
  );
});

it("applies bulk actions only to the filtered entities", () => {
  const { entities } = build();
  const emailOnly = filterEntities(entities, { kind: "EMAIL" });
  expect(emailOnly).toHaveLength(1);
  const off = bulkSetEnabled(EMPTY_OVERRIDES, emailOnly, false);
  const projected = projectReview([{ index: 0, text: SOURCE }], entities, off);
  expect(projected.enabledValues).toBe(1);
  expect(projected.text).toContain("amina@example.test");
  expect(projected.text).toContain("[[PHONE_1]]");

  expect(filterEntities(entities, { source: "rule" })).toHaveLength(2);
  expect(filterEntities(entities, { query: "phone" })).toHaveLength(1);
  expect(filterEntities(entities, { query: "EMAIL_1" })).toHaveLength(1);
  expect(filterEntities(entities, { kind: "PERSON" })).toHaveLength(0);
});

it("toggles one occurrence independently of the value default", () => {
  const { entities } = build();
  const email = entities.find((entity) => entity.value === "amina@example.test")!;
  const off = toggleEntity(EMPTY_OVERRIDES, email);
  const reenabled = toggleOccurrence(off, email, email.occurrences[1].id);
  expect(isEntityEnabled(email, reenabled)).toBe(true);
  const projected = projectReview([{ index: 0, text: SOURCE }], entities, reenabled);
  expect(projected.text.match(/amina@example\.test/g)).toHaveLength(1);
  expect(projected.text.match(/\[\[EMAIL_1\]\]/g)).toHaveLength(1);
});

it("blocks export while originals are shown or the source is stale", () => {
  const { entities } = build();
  const review = projectReview([{ index: 0, text: SOURCE }], entities, EMPTY_OVERRIDES);
  const base = {
    source: SOURCE,
    analyzedSource: SOURCE,
    reviewedText: review.text,
    entities,
    overrides: EMPTY_OVERRIDES,
    showOriginals: false,
    analyzing: false,
    fileName: "note.txt",
  };
  const ready = buildExportState(base);
  expect(ready.canExport).toBe(true);
  expect(ready.filename).toBe("note.anonymized.txt");
  expect(ready.enabledEntities).toHaveLength(2);
  expect(buildExportState({ ...base, fileName: "" }).filename).toBe("anonymized.txt");

  expect(buildExportState({ ...base, showOriginals: true })).toMatchObject({
    canExport: false,
    reason: expect.stringMatching(/originals/i),
  });
  expect(buildExportState({ ...base, analyzing: true }).canExport).toBe(false);
  expect(buildExportState({ ...base, source: "changed" }).canExport).toBe(false);
  expect(buildExportState({ ...base, analyzedSource: "" }).canExport).toBe(false);
});

it("projects multi-page documents with page-local occurrence ranges", () => {
  const pages = [
    { index: 0, text: "First page: alice@example.test" },
    { index: 1, text: "Second page: alice@example.test" },
  ];
  const occurrence = (id: string, page: number, text: string) => ({
    id,
    page,
    rects: [],
    enabled: true,
    start: text.indexOf("alice@example.test"),
    end: text.indexOf("alice@example.test") + "alice@example.test".length,
  });
  const entities: DocumentEntity[] = [
    {
      id: "[[EMAIL_1]]",
      token: "[[EMAIL_1]]",
      kind: "EMAIL",
      value: "alice@example.test",
      occurrences: [
        occurrence("occ-1", 0, pages[0].text),
        occurrence("occ-2", 1, pages[1].text),
      ],
    },
  ];
  const both = projectReview(pages, entities, EMPTY_OVERRIDES);
  expect(both.pages).toHaveLength(2);
  expect(both.pages[0].output).toBe("First page: [[EMAIL_1]]");
  expect(both.pages[1].output).toBe("Second page: [[EMAIL_1]]");

  const oneOff = setOccurrenceEnabled(EMPTY_OVERRIDES, entities[0], "occ-2", false);
  const partial = projectReview(pages, entities, oneOff);
  expect(partial.pages[0].output).toBe("First page: [[EMAIL_1]]");
  expect(partial.pages[1].output).toBe("Second page: alice@example.test");
  expect(partial.enabledOccurrences).toBe(1);
  expect(partial.totalOccurrences).toBe(2);
});

it("builds occurrence entities from exact hit matches", () => {
  const { entities } = build();
  const email = entities.find((entity) => entity.token === "[[EMAIL_1]]")!;
  expect(email.occurrences.map((occurrence) => [occurrence.start, occurrence.end])).toEqual(
    [SOURCE.indexOf("amina@example.test"), SOURCE.lastIndexOf("amina@example.test")].map(
      (start) => [start, start + "amina@example.test".length],
    ),
  );
  // Document entities pass through unchanged.
  const docEntities: DocumentEntity[] = entities;
  expect(docEntities).toHaveLength(2);
});
