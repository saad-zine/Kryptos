import { createFileRoute, redirect } from "@tanstack/react-router";

// The hosted chat is the front door of the web demo; the dashboard stays at /dashboard.
export const Route = createFileRoute("/")({
  beforeLoad: () => {
    throw redirect({ to: "/chat" });
  },
  component: () => null,
});
