import {
  BookOpen,
  Building2,
  Copy,
  Ellipsis,
  FileText,
  Gauge,
  History,
  IdCard,
  Image,
  Pencil,
  Plus,
  RotateCcw,
  Search,
  Settings,
  Trash2,
  Upload,
  X,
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
  return <IdCard className={className} {...iconProps} aria-hidden />;
}

export function MarkHistory({ className }: Props) {
  return <History className={className} {...iconProps} aria-hidden />;
}

export function MarkSettings({ className }: Props) {
  return <Settings className={className} {...iconProps} aria-hidden />;
}

export function MarkMore({ className }: Props) {
  return <Ellipsis className={className} {...iconProps} aria-hidden />;
}

export function MarkBook({ className }: Props) {
  return <BookOpen className={className} {...iconProps} aria-hidden />;
}

export function MarkBuilding({ className }: Props) {
  return <Building2 className={className} {...iconProps} aria-hidden />;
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

const KRYPTOS_K_ART = [
  "██╗  ██╗",
  "██║ ██╔╝",
  "█████╔╝ ",
  "██╔═██╗ ",
  "██║  ██╗",
  "╚═╝  ╚═╝",
];

/** Terminal block-art "K" monogram matching the empty-session Kryptos wordmark. */
export function KryptosLogo({ className = "" }: { className?: string }) {
  return (
    <span
      role="img"
      aria-label="Kryptos"
      className={`inline-flex flex-col items-start justify-center select-none leading-none ${className}`}
    >
      {KRYPTOS_K_ART.map((line, i) => (
        <pre
          key={i}
          aria-hidden
          className="krypto-sheen m-0 font-mono text-[2.6px] leading-[1.02] tracking-normal"
        >
          {line}
        </pre>
      ))}
    </span>
  );
}
