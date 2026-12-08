/**
 * Client settings shared by every LLM call. The SDK defaults (10 minute
 * timeout) would let a hung provider call pin a serverless function until
 * the platform kills it.
 */
export const LLM_REQUEST_TIMEOUT_MS = 60_000;
export const LLM_MAX_RETRIES = 2;

export const LLM_CLIENT_OPTIONS = {
  timeout: LLM_REQUEST_TIMEOUT_MS,
  maxRetries: LLM_MAX_RETRIES,
} as const;
