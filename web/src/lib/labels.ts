import type { EntityKind } from "@/lib/anonymize";
import type { ReviewSource } from "@/lib/review";

const KIND_LABELS: Record<EntityKind, string> = {
  PERSON: "Person",
  ORG: "Organisation",
  EMAIL: "Email",
  PHONE: "Phone",
  SSN: "SSN",
  ID: "ID",
  BANK: "Bank",
  CARD: "Card",
  IP: "IP",
  IBAN: "IBAN",
  MONEY: "Money",
  DATE: "Date",
  ADDRESS: "Address",
};

const SOURCE_LABELS: Record<ReviewSource, string> = {
  rule: "Rule",
  model: "Local model",
  groq: "Groq",
  other: "Other",
};

export function labelForKind(kind: EntityKind): string {
  return KIND_LABELS[kind] ?? kind;
}

export function labelForSource(source: ReviewSource): string {
  return SOURCE_LABELS[source] ?? source;
}
