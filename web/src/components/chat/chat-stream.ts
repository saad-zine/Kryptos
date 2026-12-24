import { restore, type Hit } from "@/lib/anonymize";

type StreamPatch = { content: string; masked: string };

type PumpOptions = {
  response: Response;
  ledger: Hit[];
  restoreReplies: boolean;
  onFrame: (patch: StreamPatch) => void;
};

function prefersReducedMotion() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Choose how many characters to reveal on the current animation frame.
 *
 * Small backlogs trickle smoothly (word-like cadence), while large bursts
 * from fast providers or buffered proxies accelerate proportionally so the
 * reply never lags far behind the stream.
 */
function stepSize(backlog: number, done: boolean): number {
  if (backlog <= 0) return 0;
  if (backlog <= 12) return done ? backlog : 2;
  if (backlog <= 48) return Math.ceil(backlog / 10);
  if (backlog <= 240) return Math.ceil(backlog / 12);
  return Math.ceil(backlog / 8);
}

/**
 * Advance a cursor smoothly through `getTarget()` until `isDone()` and all
 * characters have been emitted.
 */
function createRevealPacer({
  ledger,
  restoreReplies,
  onFrame,
  getTarget,
  isDone,
}: {
  ledger: Hit[];
  restoreReplies: boolean;
  onFrame: (patch: StreamPatch) => void;
  getTarget: () => string;
  isDone: () => boolean;
}) {
  const reduced = prefersReducedMotion();
  let shownLen = 0;
  let frame: number | null = null;
  let lastEmit = "";
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const emit = (text: string) => {
    if (text === lastEmit) return;
    lastEmit = text;
    onFrame({
      content: restoreReplies ? restore(text, ledger) : text,
      masked: text,
    });
  };

  const tick = () => {
    frame = null;
    const target = getTarget();
    const done = isDone();

    if (reduced) {
      shownLen = target.length;
      emit(target);
      if (done) resolveFinished();
      return;
    }

    const backlog = target.length - shownLen;
    if (backlog > 0) {
      const next = Math.min(target.length, shownLen + stepSize(backlog, done));
      shownLen = next;
      emit(target.slice(0, shownLen));
    }

    if (shownLen < target.length) {
      frame = requestAnimationFrame(tick);
    } else if (done) {
      resolveFinished();
    }
  };

  return {
    kick() {
      if (frame === null) frame = requestAnimationFrame(tick);
    },
    finish() {
      const target = getTarget();
      if (!target.trim()) {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        onFrame({ content: "The provider returned an empty response.", masked: "" });
        resolveFinished();
        return finished;
      }
      if (reduced || shownLen >= target.length) {
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        emit(target);
        resolveFinished();
        return finished;
      }
      if (frame === null) frame = requestAnimationFrame(tick);
      return finished;
    },
  };
}

/**
 * Drain a relayed text stream into smooth animation-frame patches.
 *
 * Works whether the upstream provider sends true token-by-token SSE chunks
 * or a fast buffered burst.
 */
export async function pumpStream({ response, ledger, restoreReplies, onFrame }: PumpOptions) {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let accumulated = "";
  let done = false;

  const pacer = createRevealPacer({
    ledger,
    restoreReplies,
    onFrame,
    getTarget: () => accumulated,
    isDone: () => done,
  });

  if (!reader) {
    accumulated = await response.text();
    done = true;
    await pacer.finish();
    return accumulated;
  }

  try {
    while (!done) {
      const { value, done: doneReading } = await reader.read();
      done = doneReading;
      if (value) {
        accumulated += decoder.decode(value, { stream: true });
        pacer.kick();
      }
    }
  } finally {
    done = true;
    accumulated += decoder.decode();
    await pacer.finish();
  }
  return accumulated;
}
