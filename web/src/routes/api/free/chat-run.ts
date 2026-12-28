import { createFileRoute } from "@tanstack/react-router";
import { freeApiOptions, handleFreeChatRun } from "@/lib/free-api.server";

export const Route = createFileRoute("/api/free/chat-run")({
  server: {
    handlers: {
      POST: ({ request }) => handleFreeChatRun(request),
      OPTIONS: () => freeApiOptions(),
    },
  },
});
