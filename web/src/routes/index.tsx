import { createFileRoute, redirect } from "@tanstack/react-router";

// The dashboard is the main interface; the old home shortcut lands there too.
export const Route = createFileRoute("/")({
  beforeLoad: () => {
    throw redirect({ to: "/dashboard" });
  },
  component: () => null,
});
