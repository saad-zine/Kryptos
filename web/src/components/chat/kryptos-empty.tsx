import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useMemo, useState } from "react";
import { MarkIncognito } from "@/components/marks";
import { EASE } from "./chat-motion";

type Part =
  | { kind: "text"; value: string }
  | { kind: "secret"; value: string; fake: string };

const EXAMPLES: Part[][] = [
  [
    { kind: "text", value: "My name is " },
    { kind: "secret", value: "Saad", fake: "Elias" },
    { kind: "text", value: ", my salary is " },
    { kind: "secret", value: "5k", fake: "8.4k" },
  ],
  [
    { kind: "text", value: "Email " },
    { kind: "secret", value: "sara@acme.ma", fake: "clara@northwind.io" },
    { kind: "text", value: " for " },
    { kind: "secret", value: "Karim", fake: "Mateo" },
  ],
  [
    { kind: "text", value: "Call " },
    { kind: "secret", value: "+212 6 12 34 56", fake: "+33 6 48 19 20" },
    { kind: "text", value: " about " },
    { kind: "secret", value: "12,500 MAD", fake: "9,200 EUR" },
  ],
  [
    { kind: "text", value: "Meet " },
    { kind: "secret", value: "Nadia", fake: "Talia" },
    { kind: "text", value: " at " },
    { kind: "secret", value: "24 Rue d'Alger", fake: "88 Harbor St" },
  ],
  [
    { kind: "text", value: "Transfer " },
    { kind: "secret", value: "$4,200", fake: "$6,850" },
    { kind: "text", value: " to " },
    { kind: "secret", value: "MA64 0115 1900", fake: "FR76 3000 6000" },
  ],
];

const GLYPHS = "█▓▒░#@%&$*01";

function scramble(target: string, progress: number) {
  const locked = Math.floor(target.length * progress);
  let out = "";
  for (let i = 0; i < target.length; i++) {
    const ch = target[i];
    if (ch === " ") out += " ";
    else if (i < locked) out += ch;
    else out += GLYPHS[Math.floor(Math.random() * GLYPHS.length)];
  }
  return out;
}

export function KryptosEmpty({ incognito }: { incognito: boolean }) {
  const reduce = useReducedMotion() ?? false;

  const [index, setIndex] = useState(() =>
    Math.floor(Math.random() * EXAMPLES.length),
  );
  const parts = EXAMPLES[index];

  const fullText = useMemo(
    () => parts.map((p) => p.value).join(""),
    [parts],
  );

  const [typed, setTyped] = useState(reduce ? fullText.length : 0);
  const [phase, setPhase] = useState<"typing" | "pause" | "decipher" | "masked">(
    reduce ? "masked" : "typing",
  );
  const [cipherProgress, setCipherProgress] = useState(reduce ? 1 : 0);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (reduce) {
      setTyped(fullText.length);
      setPhase("masked");
      setCipherProgress(1);
      return;
    }
    setTyped(0);
    setPhase("typing");
    setCipherProgress(0);
  }, [index, fullText.length, reduce]);

  // Phase 1: stream characters in smoothly.
  useEffect(() => {
    if (reduce || phase !== "typing") return;
    if (typed >= fullText.length) {
      setPhase("pause");
      return;
    }
    const timer = window.setTimeout(() => {
      setTyped((n) => Math.min(fullText.length, n + 1));
    }, 34);
    return () => window.clearTimeout(timer);
  }, [phase, typed, fullText.length, reduce]);

  // Phase 2: brief pause so the raw sentence can be read.
  useEffect(() => {
    if (reduce || phase !== "pause") return;
    const timer = window.setTimeout(() => setPhase("decipher"), 650);
    return () => window.clearTimeout(timer);
  }, [phase, reduce]);

  // Phase 3: cipher scramble resolving into realistic fake values.
  useEffect(() => {
    if (reduce || phase !== "decipher") return;
    let step = 0;
    const total = 16;
    const id = window.setInterval(() => {
      step += 1;
      setCipherProgress(step / total);
      setTick((t) => t + 1);
      if (step >= total) {
        window.clearInterval(id);
        setPhase("masked");
      }
    }, 45);
    return () => window.clearInterval(id);
  }, [phase, reduce]);

  // Phase 4: hold anonymized headline, then switch to another example.
  useEffect(() => {
    if (reduce || phase !== "masked") return;
    const timer = window.setTimeout(() => {
      setIndex((cur) => {
        const next = Math.floor(Math.random() * EXAMPLES.length);
        return next === cur ? (cur + 1) % EXAMPLES.length : next;
      });
    }, 2600);
    return () => window.clearTimeout(timer);
  }, [phase, reduce]);

  let consumed = 0;
  const rendered = parts.map((part, i) => {
    const start = consumed;
    consumed += part.value.length;
    if (typed <= start) return null;
    const slice = part.value.slice(0, typed - start);

    if (part.kind === "text") {
      return <span key={i}>{slice}</span>;
    }

    if (phase === "typing" || phase === "pause") {
      return (
        <span key={i} className="text-fg">
          {slice}
        </span>
      );
    }

    if (phase === "decipher") {
      void tick;
      return (
        <span
          key={i}
          className="inline-block rounded-lg bg-lime/12 px-2 py-0.5 text-lime transition-colors"
        >
          {scramble(part.fake, cipherProgress)}
        </span>
      );
    }

    return (
      <span
        key={i}
        className="inline-block rounded-lg bg-lime/12 px-2 py-0.5 text-lime"
      >
        {part.fake}
      </span>
    );
  });

  if (incognito) {
    return (
      <div className="flex h-full flex-col items-center justify-center px-6 pb-16 text-center">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-raised px-3 py-1 text-[12px] font-medium text-muted">
          <MarkIncognito className="size-3.5 text-lime" /> Incognito
        </span>
        <h1 className="mt-4 max-w-xl font-sans text-3xl font-medium tracking-[-0.03em] text-fg sm:text-4xl">
          Nothing here is saved.
        </h1>
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col items-center justify-center px-6 pb-16">
      <AnimatePresence mode="wait" initial={false}>
        <motion.h1
          key={index}
          initial={reduce ? false : { opacity: 0, y: 10, filter: "blur(6px)" }}
          animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
          exit={reduce ? undefined : { opacity: 0, y: -8, filter: "blur(6px)" }}
          transition={{ duration: 0.34, ease: EASE }}
          className="max-w-3xl text-center font-sans text-3xl font-medium leading-[1.3] tracking-[-0.03em] text-fg sm:text-4xl md:text-[42px]"
          suppressHydrationWarning
        >
          {rendered}
          {!reduce && (phase === "typing" || phase === "pause") && (
            <span
              aria-hidden
              className="ml-0.5 inline-block h-[0.88em] w-[2px] translate-y-[0.08em] animate-pulse rounded-full bg-lime"
            />
          )}
        </motion.h1>
      </AnimatePresence>
    </div>
  );
}
