importScripts("config.js", "gemini.js");

const preFlightLocks = new Set();
const inFlightRequests = new Map();
const MAX_LOCK_AGE_MS =
  AI_CONFIG.timeoutMs * (AI_CONFIG.maxRetries + 1) + 10000;

function hashString(input) {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function isRequestInFlight(dedupeKey) {
  const startedAt = inFlightRequests.get(dedupeKey);
  if (!startedAt) return false;
  if (Date.now() - startedAt > MAX_LOCK_AGE_MS) {
    inFlightRequests.delete(dedupeKey);
    return false;
  }
  return true;
}

async function getCurrentMode() {
  try {
    const result = await chrome.storage.local.get([STORAGE_KEYS.MODE]);
    return result?.[STORAGE_KEYS.MODE] === EXTENSION_MODES.DEEP
      ? EXTENSION_MODES.DEEP
      : EXTENSION_MODES.FAST;
  } catch (err) {
    debugWarn("Failed to read mode from storage:", err?.message);
    return EXTENSION_MODES.FAST;
  }
}

async function setCurrentMode(mode) {
  const normalized =
    mode === EXTENSION_MODES.DEEP ? EXTENSION_MODES.DEEP : EXTENSION_MODES.FAST;
  await chrome.storage.local.set({ [STORAGE_KEYS.MODE]: normalized });
  await updateBadgeForMode(normalized);
  return normalized;
}

async function updateBadgeForMode(mode) {
  try {
    if (mode === EXTENSION_MODES.DEEP) {
      await chrome.action.setBadgeText({ text: "LOC" });
      await chrome.action.setBadgeBackgroundColor({ color: "#FF0000" });
    } else {
      await chrome.action.setBadgeText({ text: "NET" });
      await chrome.action.setBadgeBackgroundColor({ color: "#00FF00" });
    }
  } catch (err) {
    debugWarn("Failed to update badge:", err?.message);
  }
}

async function syncBadgeFromStorage() {
  const mode = await getCurrentMode();
  await updateBadgeForMode(mode);
}

async function getApiKey() {
  try {
    const localData = await chrome.storage.local.get([STORAGE_KEYS.API_KEY]);
    const localKey = localData?.[STORAGE_KEYS.API_KEY];
    if (typeof localKey === "string" && localKey.trim()) {
      return localKey.trim();
    }

    const syncData = await chrome.storage.sync.get([
      STORAGE_KEYS.API_KEY,
      STORAGE_KEYS.LEGACY_INVITE_KEY,
    ]);
    const syncKey =
      syncData?.[STORAGE_KEYS.API_KEY] || syncData?.[STORAGE_KEYS.LEGACY_INVITE_KEY];
    if (typeof syncKey === "string" && syncKey.trim()) {
      return syncKey.trim();
    }
  } catch (err) {
    debugWarn("Failed to read API key from storage:", err?.message);
  }
  return "";
}

async function sendMessageWithInjectionFallback(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (firstErr) {
    debugLog("Content script unreachable, injecting and retrying...", firstErr?.message);
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ["content.js"],
      });
      return await chrome.tabs.sendMessage(tabId, message);
    } catch (secondErr) {
      throw new GeminiClientError({
        code: ERROR_CODES.CONTENT_SCRIPT_ERROR,
        message: secondErr?.message || "Failed to communicate with tab",
        userMessage: "Error: Cannot access this page",
      });
    }
  }
}

async function displayMessageOnTab(tabId, text) {
  const safeText =
    typeof text === "string" && text.trim()
      ? text.trim()
      : "Error: Please try again !";
  try {
    await sendMessageWithInjectionFallback(tabId, {
      action: "displayAnswer",
      answer: safeText,
    });
  } catch (err) {
    debugWarn("Unable to display answer on tab:", err?.message);
  }
}

function toUserErrorMessage(err) {
  if (err instanceof GeminiClientError && err.userMessage) {
    return err.userMessage;
  }
  return "Error: Please try again !";
}

async function handleSwitchMode(tabId) {
  const currentMode = await getCurrentMode();
  const nextMode =
    currentMode === EXTENSION_MODES.DEEP
      ? EXTENSION_MODES.FAST
      : EXTENSION_MODES.DEEP;

  await setCurrentMode(nextMode);

  const msg =
    nextMode === EXTENSION_MODES.DEEP
      ? "Đã chuyển sang: DEEP MODE (Gemini 4 Hydrogen)"
      : "Đã chuyển sang: FAST MODE (Flash-Lite instant)";

  debugLog(msg);
  await displayMessageOnTab(tabId, `[SYSTEM] ${msg}`);
}

async function handleTextMode(tabId, apiKey, mode) {
  const preLockKey = `${tabId}:mode1`;
  if (preFlightLocks.has(preLockKey)) {
    debugLog("Text capture already in progress for tab", tabId);
    return;
  }

  let selection = "";
  preFlightLocks.add(preLockKey);
  try {
    const response = await sendMessageWithInjectionFallback(tabId, {
      action: "getSelection",
    });
    selection = typeof response?.selection === "string" ? response.selection.trim() : "";
  } finally {
    preFlightLocks.delete(preLockKey);
  }

  if (!selection) {
    await displayMessageOnTab(tabId, "Please Select Text");
    return;
  }

  const dedupeKey = `${tabId}:text:${hashString(selection)}`;
  if (isRequestInFlight(dedupeKey)) {
    debugLog("Duplicate text request suppressed for tab", tabId);
    return;
  }

  inFlightRequests.set(dedupeKey, Date.now());
  try {
    const result = await queryGeminiWithText(selection, apiKey, mode);
    await displayMessageOnTab(tabId, result.answer);
  } catch (err) {
    debugWarn("Text mode error:", err?.code, err?.message);
    await displayMessageOnTab(tabId, toUserErrorMessage(err));
  } finally {
    inFlightRequests.delete(dedupeKey);
  }
}

async function handleScreenshotMode(tabId, windowId, apiKey, mode) {
  const preLockKey = `${tabId}:mode2`;
  if (preFlightLocks.has(preLockKey)) {
    debugLog("Screenshot capture already in progress for tab", tabId);
    return;
  }

  let dataUrl = "";
  preFlightLocks.add(preLockKey);
  try {
    dataUrl = await chrome.tabs.captureVisibleTab(windowId ?? null, {
      format: "jpeg",
      quality: 80,
    });
  } catch (err) {
    debugWarn("Screenshot capture failed:", err?.message);
    await displayMessageOnTab(tabId, "Error: Screenshot capture failed");
    return;
  } finally {
    preFlightLocks.delete(preLockKey);
  }

  if (!dataUrl) {
    await displayMessageOnTab(tabId, "Error: Screenshot capture failed");
    return;
  }

  const dedupeKey = `${tabId}:img:${hashString(dataUrl)}`;
  if (isRequestInFlight(dedupeKey)) {
    debugLog("Duplicate screenshot request suppressed for tab", tabId);
    return;
  }

  inFlightRequests.set(dedupeKey, Date.now());
  try {
    const result = await queryGeminiWithScreenshotDataUrl(dataUrl, apiKey, mode);
    await displayMessageOnTab(tabId, result.answer);
  } catch (err) {
    debugWarn("Screenshot mode error:", err?.code, err?.message);
    await displayMessageOnTab(tabId, toUserErrorMessage(err));
  } finally {
    inFlightRequests.delete(dedupeKey);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void syncBadgeFromStorage();
});

chrome.runtime.onStartup.addListener(() => {
  void syncBadgeFromStorage();
});

void syncBadgeFromStorage();

chrome.commands.onCommand.addListener(async (command) => {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!Array.isArray(tabs) || tabs.length === 0) return;

    const activeTab = tabs[0];
    const tabId = activeTab.id;
    if (typeof tabId !== "number") return;

    if (command === "switch_mode") {
      await handleSwitchMode(tabId);
      return;
    }

    const apiKey = await getApiKey();
    if (!apiKey) {
      await displayMessageOnTab(
        tabId,
        "Error: Missing Gemini API key",
      );
      return;
    }

    const mode = await getCurrentMode();

    if (command === "mode1_send_text") {
      await handleTextMode(tabId, apiKey, mode);
      return;
    }

    if (command === "mode2_capture_screenshot") {
      await handleScreenshotMode(tabId, activeTab.windowId, apiKey, mode);
    }
  } catch (err) {
    debugWarn("Command handler error:", err?.message);
  }
});
