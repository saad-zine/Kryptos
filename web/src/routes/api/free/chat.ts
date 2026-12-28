import { createFileRoute } from "@tanstack/react-router";
import { freeApiOptions, handleFreeChatStart } from "@/lib/free-api.server";

export const Route = createFileRoute("/api/free/chat")({
  server: {
    handlers: {
      POST: ({ request }) => handleFreeChatStart(request),
      OPTIONS: () => freeApiOptions(),
    },
  },
});
