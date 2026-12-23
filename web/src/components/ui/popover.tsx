import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { createLayoutAnchor } from "@/lib/floating-anchor";
import { cn } from "@/lib/utils";

/**
 * Popover primitives. The trigger can be any element (a text button, an icon
 * button, a select) — styling is passed in by the caller so one popover can
 * open from different kinds of controls.
 */

type PopoverAnchorContextValue = {
  anchor: HTMLElement | null;
  setAnchor: (node: HTMLElement | null) => void;
};

const PopoverAnchorContext = createContext<PopoverAnchorContextValue | null>(null);

type PopoverProps = {
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
};

export function Popover({ open, defaultOpen, onOpenChange, children }: PopoverProps) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const context = useMemo(() => ({ anchor, setAnchor }), [anchor]);

  return (
    <PopoverAnchorContext.Provider value={context}>
      <PopoverPrimitive.Root
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={(next) => onOpenChange?.(next)}
      >
        {children}
      </PopoverPrimitive.Root>
    </PopoverAnchorContext.Provider>
  );
}

type PopoverTriggerProps = {
  className?: string;
  children: ReactNode;
  disabled?: boolean;
  ariaLabel?: string;
  ariaExpanded?: boolean;
  title?: string;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
};

export function PopoverTrigger({
  className,
  children,
  disabled,
  ariaLabel,
  ariaExpanded,
  title,
  onClick,
}: PopoverTriggerProps) {
  const context = useContext(PopoverAnchorContext);
  const setAnchor = context?.setAnchor;
  const triggerRef = useCallback((node: HTMLButtonElement | null) => setAnchor?.(node), [setAnchor]);

  return (
    <PopoverPrimitive.Trigger
      ref={triggerRef}
      type="button"
      disabled={disabled}
      aria-label={ariaLabel}
      aria-expanded={ariaExpanded}
      title={title}
      onClick={onClick}
      className={cn(
        "inline-flex items-center justify-center transition-colors disabled:pointer-events-none disabled:opacity-40",
        className,
      )}
    >
      {children}
    </PopoverPrimitive.Trigger>
  );
}

export function PopoverPortal({
  children,
  ...props
}: React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Portal>) {
  return <PopoverPrimitive.Portal {...props}>{children}</PopoverPrimitive.Portal>;
}

type PopoverPositionerProps = React.HTMLAttributes<HTMLDivElement> & {
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  alignOffset?: number;
};

export function PopoverPositioner({ side, align, className, ...props }: PopoverPositionerProps) {
  const context = useContext(PopoverAnchorContext);
  const anchor = useMemo(
    () => (context?.anchor ? createLayoutAnchor(context.anchor) : undefined),
    [context?.anchor],
  );

  return (
    <PopoverPrimitive.Positioner
      // Fixed positioning keeps the floating coordinates in the same
      // (unzoomed) space as the layout; the anchor rect is converted to match.
      positionMethod="fixed"
      anchor={anchor}
      side={side}
      align={align}
      className={cn("z-50", className)}
      {...props}
    />
  );
}

type PopoverPopupProps = React.HTMLAttributes<HTMLDivElement> & { children?: ReactNode };

/** The floating card. Default width is 320px; override with `className`. */
export function PopoverPopup({ className, children, ...props }: PopoverPopupProps) {
  return (
    <PopoverPrimitive.Popup
      className={cn(
        "w-80 rounded-xl border border-line/80 bg-surface/95 p-1 shadow-[0_24px_80px_-40px_rgba(0,0,0,0.8)] backdrop-blur-md",
        className,
      )}
      {...props}
    >
      {children}
    </PopoverPrimitive.Popup>
  );
}
