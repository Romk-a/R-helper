(function () {
  "use strict";

  const jiraUrlInput = document.getElementById("jiraUrl");
  const confluenceUrlInput = document.getElementById("confluenceUrl");
  const projectKeyInput = document.getElementById("projectKey");
  const actualizationPageIdsInput = document.getElementById("actualizationPageIds");
  const saveBtn = document.getElementById("saveBtn");
  const testBtn = document.getElementById("testBtn");
  const statusMessage = document.getElementById("statusMessage");

  function showStatus(text, type) {
    statusMessage.textContent = text;
    statusMessage.className = "rhelper-options-status rhelper-options-status-" + type;
    statusMessage.hidden = false;
  }

  function hideStatus() {
    statusMessage.hidden = true;
  }

  function validateUrl(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" && url.protocol !== "http:") return false;
      return true;
    } catch (e) {
      return false;
    }
  }

  function normalizeUrl(value) {
    return value.replace(/\/+$/, "");
  }

  // Ключ проекта Jira: латиница в верхнем регистре, цифры и "_", начинается с буквы.
  // Частые ошибки ввода исправляем сами: нижний регистр, полный префикс ("BT-T",
  // "BT-C") или дефис на конце — иначе префикс получался "BT-T-T" и ячейки не находились.
  const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]*$/;

  function normalizeProjectKey(value) {
    return value.trim().toUpperCase().replace(/-[TC]?$/, "");
  }

  // Принимает пустую строку (= дефолт 488384555), один или несколько числовых pageId
  // через запятую/пробел, либо полные ссылки Confluence с ?pageId=…
  function parseActualizationPageIds(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return { ok: true, value: "" };
    const ids = [];
    const seen = new Set();
    for (const token of trimmed.split(/[,;\s]+/)) {
      if (!token) continue;
      let id = null;
      if (/^\d+$/.test(token)) {
        id = token;
      } else {
        const m = /[?&]pageId=(\d+)(?:[&#]|$)/.exec(token);
        if (m) id = m[1];
      }
      if (!id) return { ok: false, value: "" };
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return { ok: true, value: ids.join(", ") };
  }

  function hostPattern(urlStr) {
    try {
      const url = new URL(urlStr);
      return url.origin + "/*";
    } catch (e) {
      return null;
    }
  }

  async function loadSettings() {
    const data = await chrome.storage.local.get("settings");
    if (data.settings) {
      jiraUrlInput.value = data.settings.jiraUrl || "";
      confluenceUrlInput.value = data.settings.confluenceUrl || "";
      projectKeyInput.value = data.settings.projectKey
        || (data.settings.testCasePrefix || "").replace(/-T$/, "")
        || "";
      actualizationPageIdsInput.value = data.settings.actualizationPageIds || "";
    }
  }

  function clearInputErrors() {
    for (const input of [jiraUrlInput, confluenceUrlInput, projectKeyInput, actualizationPageIdsInput]) {
      input.classList.remove("rhelper-options-input-error");
    }
  }

  saveBtn.addEventListener("click", async () => {
    hideStatus();
    clearInputErrors();

    const jiraUrl = normalizeUrl(jiraUrlInput.value.trim());
    const confluenceUrl = normalizeUrl(confluenceUrlInput.value.trim());
    const projectKey = normalizeProjectKey(projectKeyInput.value);
    const parsedActIds = parseActualizationPageIds(actualizationPageIdsInput.value);

    let hasError = false;
    let keyError = false;
    let actIdsError = false;

    if (!jiraUrl || !validateUrl(jiraUrl)) {
      jiraUrlInput.classList.add("rhelper-options-input-error");
      hasError = true;
    }
    if (!confluenceUrl || !validateUrl(confluenceUrl)) {
      confluenceUrlInput.classList.add("rhelper-options-input-error");
      hasError = true;
    }
    if (!PROJECT_KEY_RE.test(projectKey)) {
      projectKeyInput.classList.add("rhelper-options-input-error");
      hasError = true;
      keyError = !!projectKey;
    }
    if (!parsedActIds.ok) {
      actualizationPageIdsInput.classList.add("rhelper-options-input-error");
      hasError = true;
      actIdsError = true;
    }

    if (hasError) {
      const msg = keyError
        ? "Ключ проекта — латинские буквы и цифры, начинается с буквы (например BT)."
        : actIdsError
          ? "Раздел актуализации — числовой pageId (или несколько через запятую)."
          : "Заполните все поля корректно.";
      showStatus(msg, "error");
      return;
    }

    // Request host permissions for both domains
    const origins = [];
    const jiraPattern = hostPattern(jiraUrl);
    const confluencePattern = hostPattern(confluenceUrl);
    if (jiraPattern) origins.push(jiraPattern);
    if (confluencePattern) origins.push(confluencePattern);

    if (origins.length > 0) {
      try {
        const granted = await chrome.permissions.request({ origins });
        if (!granted) {
          showStatus("Разрешения не были предоставлены. Настройки не сохранены.", "error");
          return;
        }
      } catch (e) {
        showStatus("Ошибка запроса разрешений: " + e.message, "error");
        return;
      }
    }

    jiraUrlInput.value = jiraUrl;
    confluenceUrlInput.value = confluenceUrl;
    projectKeyInput.value = projectKey;
    actualizationPageIdsInput.value = parsedActIds.value;

    const settings = { jiraUrl, confluenceUrl, projectKey };
    if (parsedActIds.value) settings.actualizationPageIds = parsedActIds.value;
    await chrome.storage.local.set({ settings });

    try {
      await chrome.runtime.sendMessage({ action: "settingsUpdated" });
    } catch (e) {
      // background may not be ready
    }

    showStatus("Настройки сохранены.", "success");
  });

  testBtn.addEventListener("click", async () => {
    hideStatus();
    clearInputErrors();

    const jiraUrl = normalizeUrl(jiraUrlInput.value.trim());
    if (!jiraUrl || !validateUrl(jiraUrl)) {
      jiraUrlInput.classList.add("rhelper-options-input-error");
      showStatus("Введите корректный Jira URL.", "error");
      return;
    }

    testBtn.disabled = true;
    testBtn.textContent = "Проверка...";

    // До первого сохранения доступа к домену Jira ещё нет, и fetch падал с
    // невнятным "Failed to fetch". Запрашиваем доступ здесь же. Вызов должен идти
    // до первого await: Firefox разрешает permissions.request только синхронно
    // в обработчике клика. Если доступ уже выдан, окно не показывается.
    try {
      const granted = await chrome.permissions.request({ origins: [hostPattern(jiraUrl)] });
      if (!granted) {
        showStatus("Без доступа к Jira проверить подключение нельзя. Разрешите доступ, когда браузер спросит.", "error");
        resetTestBtn();
        return;
      }
    } catch (e) {
      showStatus("Ошибка запроса разрешений: " + e.message, "error");
      resetTestBtn();
      return;
    }

    try {
      const resp = await fetch(jiraUrl + "/rest/api/2/myself", { credentials: "include" });
      if (resp.ok) {
        const data = await resp.json();
        showStatus("Подключение успешно! Пользователь: " + (data.displayName || data.name), "success");
      } else if (resp.status === 401 || resp.status === 403) {
        showStatus("Требуется авторизация. Войдите в Jira в браузере.", "error");
      } else {
        showStatus("Ошибка: " + resp.status + " " + resp.statusText, "error");
      }
    } catch (e) {
      showStatus("Не удалось подключиться к " + jiraUrl + ". Проверьте адрес и доступ к сети.", "error");
    }

    resetTestBtn();
  });

  function resetTestBtn() {
    testBtn.disabled = false;
    testBtn.textContent = "Проверить подключение";
  }

  loadSettings();
})();
