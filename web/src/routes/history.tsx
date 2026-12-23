import { createFileRoute, redirect } from "@tanstack/react-router";

// History now lives inside the Anonymize workspace; old bookmarks land there.
export const Route = createFileRoute("/history")({
  beforeLoad: () => {
    throw redirect({ to: "/anonymize" });
  },
  component: () => null,
});
