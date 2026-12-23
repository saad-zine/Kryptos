import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import { cn } from "@/lib/utils";

type SwitchProps = {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
  className?: string;
};

/** Compact on/off switch: filled lime when on, neutral when off. */
export function Switch({ checked, onCheckedChange, label, disabled, className }: SwitchProps) {
  return (
    <SwitchPrimitive.Root
      checked={checked}
      disabled={disabled}
      onCheckedChange={(value) => onCheckedChange(Boolean(value))}
      render={
        <span
          aria-label={label}
          className={cn(
            "relative inline-flex h-[18px] w-[32px] shrink-0 items-center rounded-full transition-colors duration-200 disabled:opacity-40",
            checked ? "bg-lime" : "bg-raised",
            className,
          )}
        />
      }
    >
      <SwitchPrimitive.Thumb
        render={
          <span
            className={cn(
              "absolute top-[3px] left-[3px] size-3.5 rounded-full shadow-sm transition-transform duration-200",
              checked ? "translate-x-[14px] bg-ink" : "translate-x-0 bg-muted",
            )}
          />
        }
      />
    </SwitchPrimitive.Root>
  );
}
