const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);

const MCQ_SYSTEM_INSTRUCTION = [
  "Read the entire question and all options carefully.",
  'Return strictly JSON: {"answer": "<final_answer>"}.',
  'For single-choice labeled options (A/B/C/D), return only the single label like "A".',
  'For multiple-selection questions (choose multiple answers, checkboxes, "Select all that apply", "Chọn nhiều đáp án", or [MULTI-SELECT]), return ONLY the 1-based option position numbers in ascending order separated by ", " (e.g., "1, 2, 3" where 1 is the 1st option, 2 is the 2nd, etc.).',
  "For short answers without options, return only the concise final answer.",
  'If unreadable or incomplete, return {"answer": "INSUFFICIENT_DATA"}.',
].join(" ");

const ANSWER_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    answer: {
      type: "string",
      description:
        'Final answer: single option letter like "A" for single-choice; 1-based positions like "1, 2, 3" in ascending order for multi-select; concise text for short answer; or "INSUFFICIENT_DATA".',
    },
  },
  required: ["answer"],
};

function sanitizeLogArg(value) {
  if (typeof value !== "string") return value;
  return value.replace(/AIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_KEY]");
}

function debugLog(...args) {
  if (!DEBUG) return;
  console.log("[GeminiExt]", ...args.map(sanitizeLogArg));
}

function debugWarn(...args) {
  if (!DEBUG) return;
  console.warn("[GeminiExt]", ...args.map(sanitizeLogArg));
}

class GeminiClientError extends Error {
  constructor({
    code = ERROR_CODES.UNKNOWN_ERROR,
    message = "Unknown Gemini error",
    userMessage = "Error: Please try again !",
    status = 0,
    retryable = false,
    retryAfterMs = 0,
  }) {
    super(message);
    this.name = "GeminiClientError";
    this.code = code;
    this.userMessage = userMessage;
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

function getInteractionsEndpoint() {
  return `${AI_CONFIG.apiBaseUrl}/${AI_CONFIG.apiVersion}/interactions`;
}

function getGenerateContentEndpoint(model) {
  return `${AI_CONFIG.apiBaseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
}

function toGenerateContentPayload(interactionsPayload) {
  const parts = [];
  if (typeof interactionsPayload.input === "string") {
    parts.push({ text: interactionsPayload.input });
  } else if (Array.isArray(interactionsPayload.input)) {
    for (const item of interactionsPayload.input) {
      if (item?.type === "text" && typeof item.text === "string") {
        parts.push({ text: item.text });
      } else if (item?.type === "image" && item.data && item.mime_type) {
        parts.push({
          inline_data: {
            mime_type: item.mime_type,
            data: item.data,
          },
        });
      }
    }
  }

  const body = {
    contents: [{ role: "user", parts }],
  };

  if (interactionsPayload.system_instruction) {
    body.system_instruction = {
      parts: [{ text: interactionsPayload.system_instruction }],
    };
  }

  if (interactionsPayload.response_format?.mime_type === "application/json") {
    body.generationConfig = {
      responseMimeType: "application/json",
    };
  }

  return body;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(response, errorPayload) {
  const retryAfterHeader = response?.headers?.get("retry-after");
  if (retryAfterHeader) {
    const numericSeconds = Number(retryAfterHeader);
    if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
      return Math.min(numericSeconds * 1000, AI_CONFIG.retryMaxDelayMs);
    }
    const parsedDate = Date.parse(retryAfterHeader);
    if (!Number.isNaN(parsedDate)) {
      const diffMs = Math.max(0, parsedDate - Date.now());
      return Math.min(diffMs, AI_CONFIG.retryMaxDelayMs);
    }
  }

  const details = errorPayload?.error?.details;
  if (Array.isArray(details)) {
    for (const detail of details) {
      if (typeof detail?.retryDelay === "string") {
        const match = detail.retryDelay.match(/^(\d+(?:\.\d+)?)s$/i);
        if (match) {
          const ms = Math.ceil(Number(match[1]) * 1000);
          return Math.min(Math.max(ms, 200), AI_CONFIG.retryMaxDelayMs);
        }
      }
    }
  }

  return 0;
}

function computeBackoffDelayMs(attempt, retryAfterMs = 0) {
  if (retryAfterMs > 0) {
    return Math.min(retryAfterMs, AI_CONFIG.retryMaxDelayMs);
  }
  const expDelay = AI_CONFIG.retryBaseDelayMs * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 200);
  return Math.min(expDelay + jitter, AI_CONFIG.retryMaxDelayMs);
}

function classifyHttpError(status, errorPayload, response) {
  const apiMessage =
    typeof errorPayload?.error?.message === "string"
      ? errorPayload.error.message
      : `HTTP ${status}`;
  const apiStatusText =
    typeof errorPayload?.error?.status === "string"
      ? errorPayload.error.status
      : "";
  const lowerMsg = apiMessage.toLowerCase();

  const isInvalidKey =
    status === 401 ||
    status === 403 ||
    apiStatusText === "UNAUTHENTICATED" ||
    apiStatusText === "PERMISSION_DENIED" ||
    lowerMsg.includes("api key not valid") ||
    lowerMsg.includes("api_key_invalid") ||
    lowerMsg.includes("invalid api key");

  if (isInvalidKey) {
    return new GeminiClientError({
      code: ERROR_CODES.AUTH_ERROR,
      message: `Gemini auth error (${status}): ${apiMessage}`,
      userMessage: "Error: Invalid Gemini API key",
      status,
      retryable: false,
    });
  }

  if (status === 429) {
    return new GeminiClientError({
      code: ERROR_CODES.RATE_LIMIT,
      message: `Gemini rate limit (429): ${apiMessage}`,
      userMessage: "Error 429: Rate limit, try again",
      status,
      retryable: true,
      retryAfterMs: parseRetryAfterMs(response, errorPayload),
    });
  }

  if (RETRYABLE_HTTP_STATUSES.has(status)) {
    const shortReason = apiMessage.slice(0, 60);
    return new GeminiClientError({
      code: ERROR_CODES.GEMINI_ERROR,
      message: `Gemini transient server error (${status}): ${apiMessage}`,
      userMessage: `Error ${status}: ${shortReason}`,
      status,
      retryable: true,
      retryAfterMs: parseRetryAfterMs(response, errorPayload),
    });
  }

  const shortReason = apiMessage.slice(0, 140);
  return new GeminiClientError({
    code: ERROR_CODES.GEMINI_ERROR,
    message: `Gemini request error (${status}): ${apiMessage}`,
    userMessage: `Error ${status}: ${shortReason}`,
    status,
    retryable: false,
  });
}

async function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new GeminiClientError({
        code: ERROR_CODES.TIMEOUT,
        message: `Request timed out after ${timeoutMs}ms`,
        userMessage: "Error: Gemini request timeout",
        retryable: true,
      });
    }
    throw new GeminiClientError({
      code: ERROR_CODES.NETWORK_ERROR,
      message: err?.message || "Network request failed",
      userMessage: "Error: Network error",
      retryable: true,
    });
  } finally {
    clearTimeout(timeoutId);
  }
}

async function callGeminiWithRetry(payload, apiKey) {
  if (!apiKey || typeof apiKey !== "string" || !apiKey.trim()) {
    throw new GeminiClientError({
      code: ERROR_CODES.AUTH_ERROR,
      message: "Missing Gemini API key",
      userMessage: "Error: Missing Gemini API key",
      retryable: false,
    });
  }

  const url = getInteractionsEndpoint();
  const headers = {
    "Content-Type": "application/json",
    "x-goog-api-key": apiKey.trim(),
    "Api-Revision": AI_CONFIG.apiRevision,
  };

  let activePayload = payload;
  let useGenerateContentFallback = false;
  let lastError = null;

  for (let attempt = 0; attempt <= AI_CONFIG.maxRetries + 1; attempt++) {
    const url = useGenerateContentFallback
      ? getGenerateContentEndpoint(activePayload.model)
      : getInteractionsEndpoint();
    const headers = useGenerateContentFallback
      ? {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey.trim(),
        }
      : {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey.trim(),
          "Api-Revision": AI_CONFIG.apiRevision,
        };
    const requestPayload = useGenerateContentFallback
      ? toGenerateContentPayload(activePayload)
      : activePayload;
    const body = JSON.stringify(requestPayload);
    try {
      debugLog(`Sending Gemini request (attempt ${attempt + 1}/${AI_CONFIG.maxRetries + 1})`, {
        model: activePayload.model,
        thinkingLevel: activePayload.generation_config?.thinking_level,
        fallbackEndpoint: useGenerateContentFallback,
      });

      const response = await fetchWithTimeout(
        url,
        { method: "POST", headers, body },
        AI_CONFIG.timeoutMs,
      );

      let parsedBody = null;
      const rawBodyText = await response.text();
      if (rawBodyText) {
        try {
          parsedBody = JSON.parse(rawBodyText);
        } catch {
          if (response.ok) {
            throw new GeminiClientError({
              code: ERROR_CODES.INVALID_RESPONSE,
              message: "Gemini returned non-JSON HTTP response",
              userMessage: "Error: Invalid Gemini response",
              status: response.status,
              retryable: false,
            });
          }
        }
      }

      if (!response.ok) {
        throw classifyHttpError(response.status, parsedBody, response);
      }

      if (!parsedBody || typeof parsedBody !== "object") {
        throw new GeminiClientError({
          code: ERROR_CODES.EMPTY_RESPONSE,
          message: "Gemini returned empty JSON body",
          userMessage: "Error: Empty Gemini response",
          status: response.status,
          retryable: false,
        });
      }

      return parsedBody;
    } catch (err) {
      const classified =
        err instanceof GeminiClientError
          ? err
          : new GeminiClientError({
              code: ERROR_CODES.UNKNOWN_ERROR,
              message: err?.message || "Unexpected request error",
              userMessage: "Error: Please try again !",
              retryable: false,
            });

      lastError = classified;
      debugWarn(`Attempt ${attempt + 1} failed:`, classified.code, classified.message);

      const canSwitchToGenerateContent =
        classified.status === 400 && !useGenerateContentFallback;

      const canFallbackModel =
        AI_CONFIG.fallbackModel &&
        activePayload.model !== AI_CONFIG.fallbackModel &&
        (classified.status === 404 ||
          classified.status === 429 ||
          classified.status === 500 ||
          classified.status === 503);

      const shouldRetry =
        canSwitchToGenerateContent ||
        ((classified.retryable || canFallbackModel) &&
          attempt < AI_CONFIG.maxRetries);

      if (!shouldRetry) {
        throw classified;
      }

      if (canSwitchToGenerateContent) {
        useGenerateContentFallback = true;
        debugLog("Interactions API returned 400; retrying via generateContent endpoint...");
        continue;
      }

      if (classified.status === 500 && activePayload.response_format) {
        const { response_format: _omitted, ...withoutFormat } = activePayload;
        activePayload = withoutFormat;
      }

      if (canFallbackModel && attempt >= 0) {
        activePayload = {
          ...activePayload,
          model: AI_CONFIG.fallbackModel,
          generation_config: {
            ...(activePayload.generation_config || {}),
            thinking_level: AI_CONFIG.fallbackThinkingLevel || "minimal",
          },
        };
      }

      const delayMs = computeBackoffDelayMs(attempt, classified.retryAfterMs);
      debugLog(`Retrying in ${delayMs}ms...`);
      await sleep(delayMs);
    }
  }

  throw lastError;
}

function extractGeminiText(data) {
  if (!data || typeof data !== "object") {
    throw new GeminiClientError({
      code: ERROR_CODES.INVALID_RESPONSE,
      message: "Missing response object",
      userMessage: "Error: Invalid Gemini response",
    });
  }

  if (data.status === "failed") {
    const detail = data.error?.message || "Interaction status failed";
    throw new GeminiClientError({
      code: ERROR_CODES.GEMINI_ERROR,
      message: detail,
      userMessage: `Error: ${detail.slice(0, 60)}`,
    });
  }

  const textParts = [];

  if (Array.isArray(data.steps)) {
    for (const step of data.steps) {
      if (step?.type === "model_output" && Array.isArray(step.content)) {
        for (const item of step.content) {
          if (item?.type === "text" && typeof item.text === "string" && item.text.trim()) {
            textParts.push(item.text);
          }
        }
      }
    }
  }

  if (textParts.length === 0 && Array.isArray(data.outputs)) {
    for (const output of data.outputs) {
      if (typeof output?.text === "string" && output.text.trim()) {
        textParts.push(output.text);
      }
    }
  }

  if (
    textParts.length === 0 &&
    Array.isArray(data.candidates) &&
    Array.isArray(data.candidates[0]?.content?.parts)
  ) {
    for (const part of data.candidates[0].content.parts) {
      if (typeof part?.text === "string" && part.text.trim()) {
        textParts.push(part.text);
      }
    }
  }

  const combined = textParts.join("\n").trim();
  if (!combined) {
    throw new GeminiClientError({
      code: ERROR_CODES.EMPTY_RESPONSE,
      message: "Gemini response contained no output text",
      userMessage: "Error: Empty Gemini response",
    });
  }

  return combined;
}

function stripCodeFences(text) {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fenceMatch ? fenceMatch[1].trim() : trimmed;
}

function formatMultiSelectIndices(indices) {
  const uniqueSorted = [...new Set(indices)].sort((a, b) => a - b);
  return uniqueSorted.join(", ");
}

function normalizeMultiSelectCandidate(candidate) {
  const unwrapped = candidate.replace(/^\(([\s\S]*)\)$|^\[([\s\S]*)\]$/, "$1$2").trim();

  // Case 1: Comma/space-separated 1-based numbers such as "1, 3, 2" or "1,2,3"
  if (/^\d+(?:\s*,\s*\d+)+$/.test(unwrapped)) {
    const nums = unwrapped
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
    if (nums.length > 0) {
      return formatMultiSelectIndices(nums);
    }
  }

  // Case 2: Multiple option letters such as "A, C" or "A, B, D" -> convert to 1-based indices
  if (/^[A-Za-z](?:\s*,\s*[A-Za-z])+$/.test(unwrapped)) {
    const nums = unwrapped
      .split(",")
      .map((s) => s.trim().toUpperCase().charCodeAt(0) - 64)
      .filter((n) => n >= 1 && n <= 26);
    if (nums.length > 0) {
      return formatMultiSelectIndices(nums);
    }
  }

  return candidate;
}

function normalizeGeminiAnswer(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    throw new GeminiClientError({
      code: ERROR_CODES.EMPTY_RESPONSE,
      message: "Empty raw answer text",
      userMessage: "Error: Empty Gemini response",
    });
  }

  const cleaned = stripCodeFences(rawText);
  let candidate = "";

  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === "object" && parsed.answer !== undefined && parsed.answer !== null) {
      if (Array.isArray(parsed.answer)) {
        candidate = parsed.answer.map((x) => String(x).trim()).join(", ");
      } else {
        candidate = String(parsed.answer).trim();
      }
    } else if (typeof parsed === "string") {
      candidate = parsed.trim();
    }
  } catch {
    // Fall through to plain-text normalizer.
  }

  if (!candidate) {
    const embeddedJsonMatch = cleaned.match(/\{[\s\S]*"answer"\s*:\s*"([^"]+)"[\s\S]*\}/);
    if (embeddedJsonMatch) {
      candidate = embeddedJsonMatch[1].trim();
    }
  }

  if (!candidate) {
    candidate = cleaned
      .replace(/^(?:final\s+)?(?:answer|đáp án)\s*[:\-]\s*/i, "")
      .replace(/^["'`]+|["'`]+$/g, "")
      .trim();
  }

  if (/^[A-Za-z]\.$/.test(candidate)) {
    candidate = candidate.slice(0, 1);
  }

  candidate = normalizeMultiSelectCandidate(candidate);

  if (!candidate) {
    throw new GeminiClientError({
      code: ERROR_CODES.EMPTY_RESPONSE,
      message: "Normalized answer is empty",
      userMessage: "Error: Empty Gemini response",
    });
  }

  return {
    answer: candidate,
    rawText,
  };
}

function buildInteractionPayload({ input, mode }) {
  const isDeep = mode === EXTENSION_MODES.DEEP;
  const model = isDeep ? AI_CONFIG.models.deep : AI_CONFIG.models.fast;
  const thinkingLevel = isDeep
    ? AI_CONFIG.thinkingLevels.deep
    : AI_CONFIG.thinkingLevels.fast;

  return {
    model,
    system_instruction: MCQ_SYSTEM_INSTRUCTION,
    input,
    store: AI_CONFIG.storeInteractions,
    generation_config: {
      thinking_level: thinkingLevel,
    },
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: ANSWER_RESPONSE_SCHEMA,
    },
  };
}

function estimateBase64ByteSize(base64) {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return Math.floor((base64.length * 3) / 4) - padding;
}

function parseImageDataUrl(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) {
    throw new GeminiClientError({
      code: ERROR_CODES.SCREENSHOT_ERROR,
      message: "Invalid screenshot data URL",
      userMessage: "Error: Screenshot capture failed",
    });
  }

  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex === -1) {
    throw new GeminiClientError({
      code: ERROR_CODES.SCREENSHOT_ERROR,
      message: "Malformed screenshot data URL",
      userMessage: "Error: Screenshot capture failed",
    });
  }

  const metadata = dataUrl.slice(5, commaIndex);
  const base64Data = dataUrl.slice(commaIndex + 1).trim();
  const mimeType = metadata.split(";")[0].toLowerCase();

  if (!SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
    throw new GeminiClientError({
      code: ERROR_CODES.SCREENSHOT_ERROR,
      message: `Unsupported image MIME type: ${mimeType}`,
      userMessage: "Error: Unsupported screenshot format",
    });
  }

  if (!metadata.toLowerCase().includes(";base64") || !base64Data) {
    throw new GeminiClientError({
      code: ERROR_CODES.SCREENSHOT_ERROR,
      message: "Screenshot is not base64 encoded or empty",
      userMessage: "Error: Screenshot capture failed",
    });
  }

  const byteSize = estimateBase64ByteSize(base64Data);
  if (byteSize <= 0 || byteSize > AI_CONFIG.maxImageBytes) {
    throw new GeminiClientError({
      code: ERROR_CODES.SCREENSHOT_ERROR,
      message: `Screenshot size out of bounds: ${byteSize} bytes`,
      userMessage: "Error: Screenshot too large",
    });
  }

  return { mimeType, base64Data };
}

async function queryGeminiWithText(questionText, apiKey, mode = EXTENSION_MODES.FAST) {
  const normalizedQuestion = typeof questionText === "string" ? questionText.trim() : "";
  if (!normalizedQuestion) {
    throw new GeminiClientError({
      code: ERROR_CODES.NO_INPUT,
      message: "Empty question text",
      userMessage: "Please Select Text",
    });
  }

  const prompt = [
    "Solve the following question accurately. Read the entire question and all choices carefully before choosing the answer.",
    "If it allows multiple selections, return 1-based positions of all correct choices in order (e.g. \"1, 2, 3\"):",
    "",
    normalizedQuestion,
  ].join("\n");

  const payload = buildInteractionPayload({
    input: prompt,
    mode,
  });

  const responseData = await callGeminiWithRetry(payload, apiKey);
  const rawText = extractGeminiText(responseData);
  return normalizeGeminiAnswer(rawText);
}

async function queryGeminiWithScreenshotDataUrl(
  dataUrl,
  apiKey,
  mode = EXTENSION_MODES.FAST,
) {
  const { mimeType, base64Data } = parseImageDataUrl(dataUrl);

  const payload = buildInteractionPayload({
    input: [
      {
        type: "text",
        text: "Examine this screenshot carefully. Read the full question and all visible answer options without skipping any choice. If it is a multiple-selection question (checkboxes / choose multiple), return ONLY the 1-based position numbers of the correct options in order (e.g. \"1, 2, 3\"); otherwise return only the final answer.",
      },
      {
        type: "image",
        mime_type: mimeType,
        data: base64Data,
      },
    ],
    mode,
  });

  const responseData = await callGeminiWithRetry(payload, apiKey);
  const rawText = extractGeminiText(responseData);
  return normalizeGeminiAnswer(rawText);
}
