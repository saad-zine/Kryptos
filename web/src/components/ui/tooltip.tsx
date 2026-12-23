import { Tooltip as TooltipPrimitive } from "@base-ui/react/tooltip";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { createLayoutAnchor } from "@/lib/floating-anchor";
import { cn } from "@/lib/utils";

type TooltipAnchorContextValue = {
  anchor: HTMLElement | null;
  setAnchor: (node: HTMLElement | null) => void;
};

const TooltipAnchorContext = createContext<TooltipAnchorContextValue | null>(null);

type TooltipProps = {
  children: ReactNode;
  /** Tooltip text; also used for the accessible name. */
  label: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  delay?: number;
  disabled?: boolean;
};

export function Tooltip({
  children,
  label,
  side = "bottom",
  align = "center",
  delay = 400,
  disabled = false,
}: TooltipProps) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const context = useMemo(() => ({ anchor, setAnchor }), [anchor]);

  if (disabled) return <>{children}</>;

  return (
    <TooltipAnchorContext.Provider value={context}>
      <TooltipPrimitive.Root>
        <TooltipTrigger delay={delay}>{children}</TooltipTrigger>
        <TooltipPrimitive.Portal>
          <TooltipPositioner side={side} align={align}>
            <TooltipPrimitive.Popup
              className={cn(
                "max-w-60 rounded-lg border border-line/80 bg-surface/95 px-2.5 py-1.5 text-center text-[11px] leading-snug text-fg shadow-[0_16px_48px_-28px_rgba(0,0,0,0.8)] backdrop-blur-md",
              )}
            >
              {label}
            </TooltipPrimitive.Popup>
          </TooltipPositioner>
        </TooltipPrimitive.Portal>
      </TooltipPrimitive.Root>
    </TooltipAnchorContext.Provider>
  );
}

function TooltipTrigger({ delay, children }: { delay: number; children: ReactNode }) {
  const context = useContext(TooltipAnchorContext);
  const setAnchor = context?.setAnchor;
  const triggerRef = useCallback((node: HTMLElement | null) => setAnchor?.(node), [setAnchor]);

  return (
    <TooltipPrimitive.Trigger
      ref={triggerRef}
      render={<span className="inline-flex" />}
      delay={delay}
    >
      {children}
    </TooltipPrimitive.Trigger>
  );
}

function TooltipPositioner({
  side,
  align,
  children,
}: {
  side: "top" | "right" | "bottom" | "left";
  align: "start" | "center" | "end";
  children: ReactNode;
}) {
  const context = useContext(TooltipAnchorContext);
  const anchor = useMemo(
    () => (context?.anchor ? createLayoutAnchor(context.anchor) : undefined),
    [context?.anchor],
  );

  return (
    <TooltipPrimitive.Positioner
      positionMethod="fixed"
      anchor={anchor}
      side={side}
      align={align}
      className="z-50"
    >
      {children}
    </TooltipPrimitive.Positioner>
  );
}
