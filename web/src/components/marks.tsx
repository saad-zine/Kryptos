import {
  FileText,
  Gauge,
  Image,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
  Copy,
  type LucideProps,
} from "lucide-react";

type Props = LucideProps;

const iconProps = {
  strokeWidth: 1.75,
  absoluteStrokeWidth: true,
} as const;

export function MarkPlus({ className }: Props) {
  return <Plus className={className} {...iconProps} aria-hidden />;
}

export function MarkBoard({ className }: Props) {
  return <Gauge className={className} {...iconProps} aria-hidden />;
}

export function MarkIncognito({ className }: Props) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d="M4 10h16" />
      <path d="M6.5 10 8 5.7A2 2 0 0 1 9.9 4.3h4.2a2 2 0 0 1 1.9 1.4L17.5 10" />
      <circle cx="7.5" cy="15.5" r="3" />
      <circle cx="16.5" cy="15.5" r="3" />
      <path d="M10.5 15.5a1.5 1.5 0 0 1 3 0" />
    </svg>
  );
}

export function MarkBlur({ className }: Props) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      {/* face outline */}
      <path d="M9.5 3.6a8.5 8.5 0 0 1 11 11L14 21.1a2 2 0 0 1-3 .4l-5.5-5.5a2 2 0 0 1 .4-3z" />
      {/* one visible eye */}
      <path d="M8 10.5h.01" />
      {/* blurred eye: fading dashes */}
      <path d="M12 10.5h.01" opacity="0.6" />
      <path d="M15 10.5h1.2" opacity="0.35" />
      <path d="M17.8 10.5h1" opacity="0.18" />
      {/* mouth */}
      <path d="M10.5 15.5c.9.9 3.1.9 4 0" />
    </svg>
  );
}

export function MarkKey({ className }: Props) {
  return <SlidersHorizontal className={className} {...iconProps} aria-hidden />;
}

export function MarkPencil({ className }: Props) {
  return <Pencil className={className} {...iconProps} aria-hidden />;
}

export function MarkTrash({ className }: Props) {
  return <Trash2 className={className} {...iconProps} aria-hidden />;
}

export function MarkSearch({ className }: Props) {
  return <Search className={className} {...iconProps} aria-hidden />;
}

export function MarkUpload({ className }: Props) {
  return <Upload className={className} {...iconProps} aria-hidden />;
}

export function MarkFileText({ className }: Props) {
  return <FileText className={className} {...iconProps} aria-hidden />;
}

export function MarkImage({ className }: Props) {
  return <Image className={className} {...iconProps} aria-hidden />;
}

export function MarkX({ className }: Props) {
  return <X className={className} {...iconProps} aria-hidden />;
}

export function MarkCopy({ className }: Props) {
  return <Copy className={className} {...iconProps} aria-hidden />;
}

export function MarkResend({ className }: Props) {
  return <RotateCcw className={className} {...iconProps} aria-hidden />;
}
