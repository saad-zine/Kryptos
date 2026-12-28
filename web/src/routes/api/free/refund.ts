import { createFileRoute } from "@tanstack/react-router";
import { freeApiOptions, handleFreeRefund } from "@/lib/free-api.server";

export const Route = createFileRoute("/api/free/refund")({
  server: {
    handlers: {
      POST: ({ request }) => handleFreeRefund(request),
      OPTIONS: () => freeApiOptions(),
    },
  },
});
