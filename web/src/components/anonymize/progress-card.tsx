import { Circle, Radar, ScanText, X } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";

export type ProgressStep = "reading" | "detecting" | "review";

type ProgressCardProps = {
  title: string;
  subtitle?: string;
  step: ProgressStep;
  detail?: string;
  percent?: number;
  readHint?: string;
  onCancel?: () => void;
};

const STEPS: { key: ProgressStep; label: string; hint: string }[] = [
  { key: "reading", label: "Read", hint: "Extract text and layout" },
  { key: "detecting", label: "Detect", hint: "Find names, numbers and addresses" },
  { key: "review", label: "Review", hint: "Choose what to hide" },
];

/**
 * Processing card: one primary line (the active step) plus a quiet icon rail
 * for the remaining steps. No step names, no status words.
 */
export function ProgressCard({
  title,
  subtitle,
  step,
  detail,
  percent,
  readHint,
  onCancel,
}: ProgressCardProps) {
  const reduceMotion = useReducedMotion() ?? false;
  const currentIndex = Math.max(0, STEPS.findIndex((item) => item.key === step));
  const active = STEPS[currentIndex];
  const activeIcon =
    step === "reading" ? <ScanText className="size-4" aria-hidden /> : <Radar className="size-4" aria-hidden />;

  return (
    <motion.div
      initial={reduceMotion ? false : { opacity: 0, y: 10, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
      className="w-full max-w-sm rounded-2xl border border-line/80 bg-surface/70 p-6 shadow-[0_28px_90px_-52px_rgba(0,0,0,0.95)]"
    >
      <div className="flex items-start gap-3.5">
        <span
          className={cn(
            "flex size-10 shrink-0 items-center justify-center rounded-full border",
            step === "reading"
              ? "border-line/80 text-muted"
              : "border-lime/40 bg-lime/10 text-lime",
          )}
        >
          {reduceMotion || typeof percent === "number" ? (
            activeIcon
          ) : (
            <motion.span
              className="flex size-full items-center justify-center"
              animate={{ rotate: 360 }}
              transition={{ repeat: Infinity, duration: 1.6, ease: "linear" }}
            >
              {activeIcon}
            </motion.span>
          )}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-[15px] text-fg">{title}</h2>
          <p className="mt-0.5 truncate text-[12px] text-faint">
            {detail || (readHint && step === "reading" ? readHint : active.hint)}
          </p>
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            aria-label="Cancel"
            className="flex size-7 shrink-0 items-center justify-center rounded-full text-faint transition-colors hover:bg-raised hover:text-fg"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        )}
      </div>

      <div className="mt-5 h-1 overflow-hidden rounded-full bg-raised" role="progressbar" aria-hidden>
        {typeof percent === "number" ? (
          <div
            className="h-full rounded-full bg-lime transition-[width] duration-300"
            style={{ width: `${Math.min(100, Math.max(4, percent))}%` }}
          />
        ) : reduceMotion ? (
          <div className="h-full w-1/3 rounded-full bg-lime" />
        ) : (
          <motion.div
            className="h-full w-1/2 rounded-full bg-lime"
            initial={{ x: "-110%" }}
            animate={{ x: "210%" }}
            transition={{ repeat: Infinity, duration: 1.25, ease: "easeInOut" }}
          />
        )}
      </div>

      <div className="mt-4 flex items-center gap-4 text-faint" aria-hidden>
        {STEPS.map((item, index) =>
          item.key === active.key ? null : (
            <span
              key={item.key}
              className={cn(
                "flex size-6 items-center justify-center rounded-full",
                index < currentIndex ? "text-lime/70" : "text-faint",
              )}
            >
              <Circle className={cn("size-2", index < currentIndex ? "fill-current" : "opacity-40")} />
            </span>
          ),
        )}
        {subtitle && <span className="ml-auto truncate text-[11px] text-faint">{subtitle}</span>}
      </div>
    </motion.div>
  );
}
