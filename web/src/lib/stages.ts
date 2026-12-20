// One step of the local anonymization pipeline, rendered like a thinking trace.
export type ChatStage = {
  id: string;
  label: string;
  detail?: string;
  state: "run" | "done";
};
