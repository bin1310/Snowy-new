const keyInput = document.getElementById("inviteKey");
const saveButton = document.getElementById("saveButton");
const statusEl = document.getElementById("status");

function setStatus(message, isError = false) {
  statusEl.textContent = message;
  if (isError) {
    statusEl.classList.add("error");
  } else {
    statusEl.classList.remove("error");
  }
}

saveButton.addEventListener("click", () => {
  const apiKey = keyInput.value.trim();

  if (!apiKey) {
    setStatus("Please enter a valid Gemini API key.", true);
    return;
  }

  chrome.storage.local.set({ GEMINI_API_KEY: apiKey }, () => {
    if (chrome.runtime.lastError) {
      setStatus("Failed to save API key locally.", true);
      return;
    }
    chrome.storage.sync.remove(["INVITE_KEY", "GEMINI_API_KEY", "OPENAI_API_KEY", "GROQ_API_KEY"], () => {
      chrome.storage.local.remove(["OPENAI_API_KEY", "GROQ_API_KEY"], () => {
        keyInput.value = "";
        setStatus("Gemini API key saved successfully!");
        setTimeout(() => {
          setStatus("Gemini API key is configured (stored locally).");
        }, 2500);
      });
    });
  });
});

chrome.storage.local.get(["GEMINI_API_KEY"], (localData) => {
  if (localData?.GEMINI_API_KEY) {
    setStatus("Gemini API key is configured. Enter a new key to replace.");
    return;
  }

  chrome.storage.sync.get(["GEMINI_API_KEY", "INVITE_KEY"], (syncData) => {
    if (syncData?.GEMINI_API_KEY || syncData?.INVITE_KEY) {
      setStatus("Legacy key detected. Enter your Gemini API key to update.");
    }
  });
});
