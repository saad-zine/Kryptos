import { createFileRoute } from "@tanstack/react-router";
import { freeApiOptions, handleFreeQuota } from "@/lib/free-api.server";

export const Route = createFileRoute("/api/free/quota")({
  server: {
    handlers: {
      GET: ({ request }) => handleFreeQuota(request),
      OPTIONS: () => freeApiOptions(),
    },
  },
});
