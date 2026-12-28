import { z } from "zod";

export const provider = z.enum([
  "openai",
  "anthropic",
  "gemini",
  "groq",
  "xai",
  "freellmapi",
  "compatible",
]);

export const schema = z.object({
  provider,
  apiKey: z.string().min(8).max(400),
  model: z.string().min(1).max(120),
  baseUrl: z.string().url().max(200),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(60000),
      }),
    )
    .min(1)
    .max(30),
});

export const modelsSchema = z.object({
  provider,
  apiKey: z.string().min(8).max(400),
  baseUrl: z.string().url().max(200),
});

export const groqDetectSchema = z.object({
  apiKey: z.string().min(8).max(400),
  model: z.string().min(1).max(120),
  text: z.string().min(1).max(40000),
});

// --- Free hosted tier (server-held key, metered per visitor) --------------

/** Hard ceilings for the free tier so one run cannot burn the shared key. */
export const HOSTED_CHAT_MAX_CHARS = 16_000;
export const HOSTED_CHAT_MAX_MESSAGES = 8;
export const HOSTED_DETECT_MAX_CHARS = 12_000;
export const HOSTED_DETECT_MAX_CHUNKS = 3;
export const HOSTED_DETECT_CHUNK_CHARS = 6_000;

export const hostedChatMessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().max(HOSTED_CHAT_MAX_CHARS),
});

export const hostedChatMessagesSchema = z
  .array(hostedChatMessageSchema)
  .min(1)
  .max(HOSTED_CHAT_MAX_MESSAGES)
  .refine(
    (messages) => messages.reduce((sum, message) => sum + message.content.length, 0) <= HOSTED_CHAT_MAX_CHARS,
    { message: "Conversation is too long for the free tier." },
  );

export const hostedDetectSchema = z.object({
  chunks: z
    .array(z.string().min(1).max(HOSTED_DETECT_CHUNK_CHARS))
    .min(1)
    .max(HOSTED_DETECT_MAX_CHUNKS)
    .refine(
      (chunks) => chunks.reduce((sum, chunk) => sum + chunk.length, 0) <= HOSTED_DETECT_MAX_CHARS,
      { message: "Text is too long for the free hosted detector." },
    ),
});

export const hostedChatSchema = z.object({
  messages: hostedChatMessagesSchema,
});

export const hostedChatRunSchema = z.object({
  pass: z.string().min(20).max(4000),
  messages: hostedChatMessagesSchema,
});

// Shared by both maps; only gemini differs between chat and model discovery.
const OPENAI_BASE = "https://api.openai.com/v1";
const GROQ_BASE = "https://api.groq.com/openai/v1";
const XAI_BASE = "https://api.x.ai/v1";
const FREELLMAPI_BASE = "http://127.0.0.1:31415/v1";

export const ENDPOINTS: Partial<Record<z.infer<typeof provider>, string>> = {
  openai: OPENAI_BASE,
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  groq: GROQ_BASE,
  xai: XAI_BASE,
  freellmapi: FREELLMAPI_BASE,
};

export const MODEL_ENDPOINTS: Partial<Record<z.infer<typeof provider>, string>> = {
  openai: OPENAI_BASE,
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  groq: GROQ_BASE,
  xai: XAI_BASE,
  freellmapi: FREELLMAPI_BASE,
};
