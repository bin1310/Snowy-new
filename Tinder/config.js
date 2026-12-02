const DEBUG = false;

const AI_CONFIG = Object.freeze({
  provider: "gemini",
  models: Object.freeze({
    fast: "gemini-3.5-flash-lite",
    deep: "gemini-4-hydrogen",
  }),
  fallbackModel: "gemini-3.5-flash-lite",
  apiBaseUrl: "https://generativelanguage.googleapis.com",
  apiVersion: "v1",
  apiRevision: "2026-05-20",
  thinkingLevels: Object.freeze({
    fast: "minimal",
    deep: "low",
  }),
  fallbackThinkingLevel: "minimal",
  timeoutMs: 12000,
  maxRetries: 1,
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 1500,
  maxImageBytes: 20 * 1024 * 1024,
  storeInteractions: false,
});

const EXTENSION_MODES = Object.freeze({
  FAST: "fast",
  DEEP: "deep",
});

const STORAGE_KEYS = Object.freeze({
  API_KEY: "GEMINI_API_KEY",
  LEGACY_INVITE_KEY: "INVITE_KEY",
  MODE: "EXTENSION_MODE",
});

const ERROR_CODES = Object.freeze({
  NO_INPUT: "NO_INPUT",
  NETWORK_ERROR: "NETWORK_ERROR",
  TIMEOUT: "TIMEOUT",
  AUTH_ERROR: "AUTH_ERROR",
  RATE_LIMIT: "RATE_LIMIT",
  GEMINI_ERROR: "GEMINI_ERROR",
  INVALID_RESPONSE: "INVALID_RESPONSE",
  EMPTY_RESPONSE: "EMPTY_RESPONSE",
  SCREENSHOT_ERROR: "SCREENSHOT_ERROR",
  CONTENT_SCRIPT_ERROR: "CONTENT_SCRIPT_ERROR",
  UNKNOWN_ERROR: "UNKNOWN_ERROR",
});
