import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageReview } from "@/components/anonymize/page-review";
import type { DocumentEntity, DocumentPage } from "@/lib/document-model";
import { renderPagePreviews, type PagePreviewPair } from "@/lib/page-preview";

vi.mock("@/lib/page-preview", () => ({ renderPagePreviews: vi.fn() }));

const mocked = vi.mocked(renderPagePreviews);

const FILE = new Blob(["pdf-bytes"], { type: "application/pdf" });

const PAGES: DocumentPage[] = [
  { index: 0, width: 600, height: 800, kind: "digital", text: [], images: [] },
  { index: 1, width: 600, height: 800, kind: "scanned", text: [], images: [] },
];

const ENTITIES: DocumentEntity[] = [
  {
    id: "[[EMAIL_1]]",
    token: "[[EMAIL_1]]",
    kind: "EMAIL",
    value: "amina@example.test",
    occurrences: [
      {
        id: "occ-1",
        page: 0,
        rects: [{ x: 0.1, y: 0.1, width: 0.2, height: 0.04 }],
        enabled: true,
        source: "embedded",
        score: 0.92,
      },
      {
        id: "occ-2",
        page: 1,
        rects: [{ x: 0.2, y: 0.2, width: 0.2, height: 0.04 }],
        enabled: true,
        source: "ocr",
        score: 0.81,
      },
    ],
  },
];

function preview(pageIndex: number): PagePreviewPair {
  return {
    original: {
      url: `original-${pageIndex}`,
      width: 600,
      height: 800,
    },
    anonymized: {
      url: `anonymized-${pageIndex}`,
      width: 600,
      height: 800,
    },
    base: {} as HTMLCanvasElement,
    width: 600,
    height: 800,
  };
}

beforeEach(() => {
  mocked.mockReset();
  mocked.mockImplementation(async (_file, page) => preview(page.index));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps original and token clicks mapped to the same selected occurrence", async () => {
  const onSelect = vi.fn();
  const baseProps = {
    file: FILE,
    pages: PAGES,
    entities: ENTITIES,
    activePage: 0,
    onPageChange: vi.fn(),
    onSelectOccurrence: onSelect,
  };
  const { rerender } = render(
    <PageReview {...baseProps} selectedOccurrenceId={null} />,
  );

  await waitFor(() => expect(screen.getByAltText("Original page 1")).toBeTruthy());
  expect(screen.getByAltText("Original page 1").getAttribute("src")).toBe("original-0");
  expect(screen.getByAltText("Anonymized page 1").getAttribute("src")).toBe("anonymized-0");

  fireEvent.click(
    screen.getByRole("button", {
      name: "Select amina@example.test occurrence 1 on page 1",
    }),
  );
  expect(onSelect).toHaveBeenLastCalledWith("occ-1");

  fireEvent.click(
    screen.getByRole("button", {
      name: "Select [[EMAIL_1]] occurrence 1 on page 1",
    }),
  );
  expect(onSelect).toHaveBeenLastCalledWith("occ-1");

  rerender(<PageReview {...baseProps} selectedOccurrenceId="occ-1" />);
  expect(
    screen
      .getByRole("button", {
        name: "Select amina@example.test occurrence 1 on page 1",
      })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  expect(
    screen
      .getByRole("button", {
        name: "Select [[EMAIL_1]] occurrence 1 on page 1",
      })
      .getAttribute("aria-pressed"),
  ).toBe("true");
});

it("removes a token box when its occurrence is toggled off", async () => {
  const baseProps = {
    file: FILE,
    pages: PAGES,
    activePage: 0,
    onPageChange: vi.fn(),
    onSelectOccurrence: vi.fn(),
  };
  const { rerender } = render(
    <PageReview {...baseProps} entities={ENTITIES} />,
  );
  await waitFor(() =>
    expect(
      screen.getByRole("button", {
        name: "Select [[EMAIL_1]] occurrence 1 on page 1",
      }),
    ).toBeTruthy(),
  );

  const disabled = ENTITIES.map((entity) => ({
    ...entity,
    occurrences: entity.occurrences.map((occurrence) =>
      occurrence.id === "occ-1" ? { ...occurrence, enabled: false } : occurrence,
    ),
  }));
  rerender(<PageReview {...baseProps} entities={disabled} />);
  await waitFor(() =>
    expect(
      screen.queryByRole("button", {
        name: "Select [[EMAIL_1]] occurrence 1 on page 1",
      }),
    ).toBeNull(),
  );
  // The original box remains visible so the user can turn the occurrence back on.
  expect(
    screen.getByRole("button", {
      name: "Select amina@example.test occurrence 1 on page 1",
    }),
  ).toBeTruthy();
  const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
  expect(lastCall[2]).toEqual(disabled);
});

it("navigates pages and zooms from accessible controls and keys", async () => {
  const onPageChange = vi.fn();
  render(
    <PageReview
      file={FILE}
      pages={PAGES}
      entities={ENTITIES}
      activePage={0}
      onPageChange={onPageChange}
      onSelectOccurrence={vi.fn()}
    />,
  );
  await waitFor(() => expect(screen.getByAltText("Original page 1")).toBeTruthy());

  fireEvent.click(screen.getByRole("button", { name: "Next page" }));
  expect(onPageChange).toHaveBeenCalledWith(1);

  fireEvent.keyDown(screen.getByRole("region", { name: "Page review" }), {
    key: "ArrowLeft",
  });
  expect(onPageChange).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(screen.getByRole("region", { name: "Page review" }), {
    key: "+",
  });
  await waitFor(() => expect(screen.getByText("125%")).toBeTruthy());
  await waitFor(() => {
    const lastCall = mocked.mock.calls[mocked.mock.calls.length - 1];
    expect(lastCall[3]?.scale).toBeGreaterThan(1.5);
  });
  fireEvent.click(screen.getByRole("button", { name: "Fit page" }));
  await waitFor(() => expect(screen.getByText("100%")).toBeTruthy());
});

it("ignores a stale page render after navigation", async () => {
  const pending: Array<{
    page: number;
    resolve: (value: PagePreviewPair) => void;
  }> = [];
  mocked.mockImplementation(
    (_file, page) =>
      new Promise<PagePreviewPair>((resolve) => {
        pending.push({ page: page.index, resolve });
      }),
  );

  const baseProps = {
    file: FILE,
    pages: PAGES,
    entities: ENTITIES,
    onPageChange: vi.fn(),
    onSelectOccurrence: vi.fn(),
  };
  const { rerender } = render(<PageReview {...baseProps} activePage={0} />);
  await waitFor(() => expect(pending).toHaveLength(1));

  rerender(<PageReview {...baseProps} activePage={1} />);
  await waitFor(() => expect(pending).toHaveLength(2));

  await act(async () => {
    pending[0].resolve(preview(0));
    await Promise.resolve();
  });
  expect(screen.queryByAltText("Original page 1")).toBeNull();

  await act(async () => {
    pending[1].resolve(preview(1));
    await Promise.resolve();
  });
  await waitFor(() =>
    expect(screen.getByAltText("Original page 2").getAttribute("src")).toBe("original-1"),
  );
  expect(screen.queryByAltText("Original page 1")).toBeNull();
});
