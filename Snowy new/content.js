(() => {
  if (window.__TINDER_EXT_CONTENT_LOADED__) {
    return;
  }
  window.__TINDER_EXT_CONTENT_LOADED__ = true;

  let savedOriginalTitle = document.title;
  let activeTitleIntervalId = null;
  let activeTitleTimeoutId = null;
  let isDisplayingAnswer = false;

  const clearTitleDisplayTimers = () => {
    if (activeTitleIntervalId !== null) {
      clearInterval(activeTitleIntervalId);
      activeTitleIntervalId = null;
    }
    if (activeTitleTimeoutId !== null) {
      clearTimeout(activeTitleTimeoutId);
      activeTitleTimeoutId = null;
    }
  };

  const restoreOriginalTitle = () => {
    clearTitleDisplayTimers();
    document.title = savedOriginalTitle;
    isDisplayingAnswer = false;
  };

  const scrollTitleText = (answer, interval = 200) => {
    const fullText = ` Answer: ${answer} •`;
    let i = 0;
    const totalSteps = fullText.length;

    const renderFrame = () => {
      document.title = fullText.substring(i) + fullText.substring(0, i);
      i = (i + 1) % totalSteps;
    };

    renderFrame();
    activeTitleIntervalId = setInterval(renderFrame, interval);

    const duration = totalSteps * interval;

    activeTitleTimeoutId = setTimeout(() => {
      restoreOriginalTitle();
    }, duration);
  };

  const extractBlankQuestion = (formulationEl, questionEl) => {
    const clonedQ = questionEl.cloneNode(true);
    let blankCount = 0;
    const perBlankChoices = [];

    // 1. Handle Moodle dropdown blanks (<select> inside .qtext)
    clonedQ.querySelectorAll("select").forEach((selectEl) => {
      blankCount += 1;
      const options = [];
      selectEl.querySelectorAll("option").forEach((opt) => {
        const txt = opt.textContent.trim();
        const val = opt.getAttribute("value");
        const isPlaceholder =
          !txt ||
          val === "" ||
          (val === "0" && /^(choose|select|\.\.\.|---)/i.test(txt)) ||
          /^(choose\.\.\.|select\.\.\.)$/i.test(txt);
        if (!isPlaceholder) {
          options.push(txt);
        }
      });
      if (options.length > 0) {
        perBlankChoices.push(`Choices for [BLANK_${blankCount}]: ${options.join(", ")}`);
      }
      selectEl.replaceWith(document.createTextNode(` [BLANK_${blankCount}] `));
    });

    // 2. Handle Moodle drag-and-drop blanks (.drop inside .qtext)
    clonedQ.querySelectorAll(".drop, span.place").forEach((dropEl) => {
      blankCount += 1;
      dropEl.replaceWith(document.createTextNode(` [BLANK_${blankCount}] `));
    });

    // 3. Handle inline text input blanks (<input type="text"> inside .qtext)
    clonedQ.querySelectorAll('input[type="text"]').forEach((inputEl) => {
      blankCount += 1;
      inputEl.replaceWith(document.createTextNode(` [BLANK_${blankCount}] `));
    });

    if (blankCount === 0) {
      return null;
    }

    // Collect shared word bank (e.g. Moodle drag-and-drop .answercontainer .draghome)
    const wordBank = [];
    const seenWords = new Set();
    formulationEl
      .querySelectorAll(".answercontainer .draghome, .drags .draghome")
      .forEach((wordEl) => {
        const w = wordEl.textContent.trim();
        if (w && !seenWords.has(w)) {
          seenWords.add(w);
          wordBank.push(w);
        }
      });

    const normalizedText = clonedQ.textContent.replace(/\s+/g, " ").trim();
    if (!normalizedText) {
      return null;
    }

    const parts = [
      '[FILL-IN-THE-BLANK: return "1- answer, 2- answer, ..." in order of the blanks]',
      normalizedText,
    ];

    if (perBlankChoices.length > 0) {
      parts.push("", ...perBlankChoices);
    }
    if (wordBank.length > 0) {
      parts.push("", `Word bank: ${wordBank.join(", ")}`);
    }

    return parts.join("\n");
  };

  const extractMoodleQuestion = () => {
    const formulationEl = document.querySelector(".formulation");
    const questionElement = document.querySelector(".formulation .qtext");
    if (!questionElement) return null;

    if (formulationEl) {
      const blankQuestion = extractBlankQuestion(formulationEl, questionElement);
      if (blankQuestion) {
        return blankQuestion;
      }
    }

    const questionText = questionElement.textContent.trim();
    if (!questionText) return null;

    const answerElements = document.querySelectorAll(
      '.formulation .answer > div[class^="r"]',
    );
    const isMultiSelect =
      document.querySelectorAll('.formulation .answer input[type="checkbox"]')
        .length > 0;
    const answers = [];

    answerElements.forEach((answerDiv, idx) => {
      const answerLabel = answerDiv.querySelector('[data-region="answer-label"]');
      if (answerLabel) {
        const answerNumber =
          answerLabel.querySelector(".answernumber")?.textContent.trim() || "";
        const answerContent =
          answerLabel.querySelector(".flex-fill")?.textContent.trim() || "";
        if (answerNumber && answerContent) {
          answers.push(`${answerNumber}${answerContent}`);
          return;
        }
        const labelText = answerLabel.textContent.trim();
        if (labelText) {
          answers.push(isMultiSelect ? `${idx + 1}. ${labelText}` : labelText);
          return;
        }
      }

      const fallbackText = answerDiv.textContent.trim();
      if (fallbackText) {
        answers.push(
          isMultiSelect ? `${idx + 1}. ${fallbackText}` : fallbackText,
        );
      }
    });

    if (answers.length === 0) return null;

    let fullQuestion = isMultiSelect
      ? `[MULTI-SELECT: return 1-based option positions like 1, 2, 3]\n${questionText}\n\n`
      : `${questionText}\n\n`;
    fullQuestion += answers.join("\n");

    return fullQuestion;
  };

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.action === "getSelection") {
      let selection = extractMoodleQuestion();

      if (!selection) {
        selection = window.getSelection()?.toString().trim() || "";
        if (!selection) {
          const selectedNode = window.getSelection()?.anchorNode?.parentElement;
          selection = selectedNode?.innerText?.trim() || "";
        }
      }

      sendResponse({ selection });
      return false;
    }

    if (msg?.action === "displayAnswer") {
      const rawAnswer =
        typeof msg.answer === "string"
          ? msg.answer
          : msg.answer !== undefined && msg.answer !== null
            ? String(msg.answer)
            : "";
      const answer = rawAnswer.trim();
      if (!answer) {
        return false;
      }

      if (!isDisplayingAnswer) {
        savedOriginalTitle = document.title;
      }
      clearTitleDisplayTimers();
      isDisplayingAnswer = true;

      const isMultiIndexAnswer = /^\d+(?:,\s*\d+)+$/.test(answer);
      if (
        (answer.length <= 10 && !answer.includes(" ")) ||
        (isMultiIndexAnswer && answer.length <= 16)
      ) {
        document.title = `Answer: ${answer}`;
        activeTitleTimeoutId = setTimeout(() => {
          restoreOriginalTitle();
        }, isMultiIndexAnswer ? 2500 : 2000);
      } else {
        scrollTitleText(answer);
      }
      return false;
    }

    return false;
  });
})();
