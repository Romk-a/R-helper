(function () {
  "use strict";

  const jiraUrlInput = document.getElementById("jiraUrl");
  const confluenceUrlInput = document.getElementById("confluenceUrl");
  const projectKeyInput = document.getElementById("projectKey");
  const actualizationPageIdsInput = document.getElementById("actualizationPageIds");
  const saveBtn = document.getElementById("saveBtn");
  const diagBtn = document.getElementById("diagBtn");
  const statusMessage = document.getElementById("statusMessage");
  const diagResults = document.getElementById("diagResults");

  const DIAG_TIMEOUT_MS = 10000;
  const CACHE_TTL_MS = 15 * 24 * 60 * 60 * 1000; // совпадает с CACHE_TTL в background.js
  let diagRunId = 0;
  let copyResetTimer = null;

  function showStatus(text, type) {
    statusMessage.textContent = text;
    statusMessage.className = "rhelper-options-status rhelper-options-status-" + type;
    statusMessage.hidden = false;
  }

  function hideStatus() {
    statusMessage.hidden = true;
  }

  // Базовый адрес сервера (допускается context-path вроде /jira, но не ссылки
  // на конкретные страницы, REST-ручки, query-параметры или #-фрагменты — иначе
  // приклейка /rest/api/... бьёт мимо API и отдаёт HTML страницы с кодом 200).
  const NON_BASE_PATH_RE = /(?:^|\/)(?:secure|browse|pages|display|rest|plugins)(?:\/|$)|\.(?:jspa|action)$/i;

  function validateUrl(value) {
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" && url.protocol !== "http:") return false;
      if (!url.hostname || url.username || url.password) return false;
      if (url.search || url.hash) return false;
      if (NON_BASE_PATH_RE.test(url.pathname)) return false;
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

  function originOf(urlStr) {
    try {
      return new URL(urlStr).origin;
    } catch (e) {
      return null;
    }
  }

  function jiraScriptMatchPattern(urlStr) {
    try {
      const url = new URL(urlStr);
      const basePath = url.pathname.replace(/\/+$/, "");
      return url.origin + basePath + "/secure/Tests.jspa*";
    } catch (e) {
      return null;
    }
  }

  function hostPattern(urlStr) {
    const origin = originOf(urlStr);
    return origin ? origin + "/*" : null;
  }

  function collectUniqueOrigins(jiraUrl, confluenceUrl, errors) {
    const origins = [];
    if (!errors.jiraUrl) {
      const p = hostPattern(jiraUrl);
      if (p) origins.push(p);
    }
    if (!errors.confluenceUrl) {
      const p = hostPattern(confluenceUrl);
      if (p && !origins.includes(p)) origins.push(p);
    }
    return origins;
  }

  function readFormValues() {
    return {
      jiraUrl: normalizeUrl(jiraUrlInput.value.trim()),
      confluenceUrl: normalizeUrl(confluenceUrlInput.value.trim()),
      projectKey: normalizeProjectKey(projectKeyInput.value),
      actualizationPageIds: actualizationPageIdsInput.value.trim(),
    };
  }

  function validateFormValues(values) {
    const parsedActIds = parseActualizationPageIds(values.actualizationPageIds);
    const errors = {
      jiraUrl: !values.jiraUrl || !validateUrl(values.jiraUrl),
      confluenceUrl: !values.confluenceUrl || !validateUrl(values.confluenceUrl),
      projectKey: !PROJECT_KEY_RE.test(values.projectKey),
      actualizationPageIds: !parsedActIds.ok,
    };
    return { values, parsedActIds, errors, ok: !Object.values(errors).some(Boolean) };
  }

  function clearInputErrors() {
    for (const input of [jiraUrlInput, confluenceUrlInput, projectKeyInput, actualizationPageIdsInput]) {
      input.classList.remove("rhelper-options-input-error");
    }
  }

  function markInvalidFields(errors) {
    clearInputErrors();
    if (errors.jiraUrl) jiraUrlInput.classList.add("rhelper-options-input-error");
    if (errors.confluenceUrl) confluenceUrlInput.classList.add("rhelper-options-input-error");
    if (errors.projectKey) projectKeyInput.classList.add("rhelper-options-input-error");
    if (errors.actualizationPageIds) actualizationPageIdsInput.classList.add("rhelper-options-input-error");
  }

  function hideDiagnostics() {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
    diagResults.hidden = true;
    diagResults.textContent = "";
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

  saveBtn.addEventListener("click", async () => {
    diagRunId++;
    hideStatus();
    hideDiagnostics();

    const validation = validateFormValues(readFormValues());
    const { values, parsedActIds, errors } = validation;
    markInvalidFields(errors);

    if (!validation.ok) {
      const urlError = errors.jiraUrl || errors.confluenceUrl;
      const keyError = errors.projectKey && !!values.projectKey;
      const actIdsError = errors.actualizationPageIds;
      const msg = urlError
        ? "Укажите базовый URL Jira и Confluence (без пути к странице, ?параметров и #)."
        : keyError
          ? "Ключ проекта — латинские буквы и цифры, начинается с буквы (например BT)."
          : actIdsError
            ? "Раздел актуализации — числовой pageId (или несколько через запятую)."
            : "Заполните все поля корректно.";
      showStatus(msg, "error");
      return;
    }

    const { jiraUrl, confluenceUrl, projectKey } = values;

    // Request host permissions for both domains (до первого await — требование Firefox)
    const origins = collectUniqueOrigins(jiraUrl, confluenceUrl, errors);

    saveBtn.disabled = true;
    diagBtn.disabled = true;
    try {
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

      const prevData = await chrome.storage.local.get("settings");
      const prevJiraUrl = (prevData.settings && prevData.settings.jiraUrl) || "";

      const settings = { jiraUrl, confluenceUrl, projectKey };
      if (parsedActIds.value) settings.actualizationPageIds = parsedActIds.value;
      await chrome.storage.local.set({ settings });

      try {
        await chrome.runtime.sendMessage({ action: "settingsUpdated", prevJiraUrl });
      } catch (e) {
        // background may not be ready
      }

      showStatus("Настройки сохранены.", "success");
    } finally {
      saveBtn.disabled = false;
      diagBtn.disabled = false;
    }
  });

  // ===== Диагностика =====
  //
  // Кнопка в настройках прогоняет основные проверки расширения и для каждой
  // проблемы сразу показывает, что сделать пользователю. Проверяются значения
  // из полей (как с «Проверить подключение» раньше) — до сохранения тоже.

  function diagItem(status, title, detail, remedy) {
    return { status, title, detail: detail || "", remedy: remedy || "" };
  }

  // Ошибка сети/таймаут — общий вид для всех внешних запросов
  function networkHint(baseUrl) {
    return `Проверьте VPN и подключение к сети, а также правильность адреса в настройках. Откройте ${baseUrl} в браузере: если сайт не открывается, проблема в сети или в адресе.`;
  }

  function loginHint(service) {
    return `Откройте ${service} в браузере, войдите в аккаунт заново и обновите страницу с разбором.`;
  }

  async function probeJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DIAG_TIMEOUT_MS);
    try {
      const resp = await fetch(url, {
        credentials: "include",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const text = await resp.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch (e) {
        json = null;
      }
      return {
        ok: resp.ok,
        status: resp.status,
        statusText: resp.statusText,
        isJson: json !== null && typeof json === "object",
        json,
      };
    } catch (e) {
      if (e && e.name === "AbortError") return { timeout: true };
      return { networkError: true, message: (e && e.message) || String(e) };
    } finally {
      clearTimeout(timer);
    }
  }

  async function checkSavedSettings(values, parsedActIds) {
    const data = await chrome.storage.local.get("settings");
    const saved = data.settings || null;
    if (!saved) {
      return {
        saved: null,
        item: diagItem(
          "warn",
          "Сохранение настроек",
          "Настройки ещё не сохранены.",
          "Нажмите «Сохранить», чтобы расширение заработало."
        ),
      };
    }
    const savedKey = saved.projectKey || (saved.testCasePrefix || "").replace(/-T$/, "");
    const savedActIds = parseActualizationPageIds(saved.actualizationPageIds || "");
    const savedActValue = savedActIds.ok ? savedActIds.value : (saved.actualizationPageIds || "");
    const same =
      (saved.jiraUrl || "") === values.jiraUrl &&
      (saved.confluenceUrl || "") === values.confluenceUrl &&
      savedKey === values.projectKey &&
      savedActValue === parsedActIds.value;
    if (!same) {
      return {
        saved,
        item: diagItem(
          "warn",
          "Сохранение настроек",
          "В полях есть несохранённые изменения. Диагностика проверила значения из полей, а расширение пока использует сохранённые настройки.",
          "Нажмите «Сохранить», затем повторите диагностику при необходимости."
        ),
      };
    }
    return {
      saved,
      item: diagItem("ok", "Сохранение настроек", "Настройки сохранены — расширение использует именно эти значения.", ""),
    };
  }

  async function checkHostPermissions(jiraPattern, confluencePattern, requestError) {
    if (!jiraPattern && !confluencePattern) {
      return {
        jiraPermitted: false,
        confluencePermitted: false,
        item: diagItem(
          "warn",
          "Разрешения браузера",
          "Проверка пропущена: в настройках некорректные URL.",
          "Исправьте URL в настройках и повторите диагностику."
        ),
      };
    }

    let jiraPermitted = false;
    let confluencePermitted = false;
    try {
      if (jiraPattern) jiraPermitted = await chrome.permissions.contains({ origins: [jiraPattern] });
      if (confluencePattern) confluencePermitted = await chrome.permissions.contains({ origins: [confluencePattern] });
    } catch (e) {
      return {
        jiraPermitted: false,
        confluencePermitted: false,
        item: diagItem(
          "error",
          "Разрешения браузера",
          "Не удалось проверить разрешения: " + ((e && e.message) || e),
          "Обновите страницу настроек и повторите диагностику."
        ),
      };
    }

    const missing = [];
    if (jiraPattern && !jiraPermitted) missing.push(jiraPattern.replace(/\/\*$/, ""));
    if (confluencePattern && !confluencePermitted) missing.push(confluencePattern.replace(/\/\*$/, ""));

    if (missing.length) {
      const detail = "Нет разрешения браузера на доступ к: " + missing.join(", ") + "."
        + (requestError ? " Запрос разрешений завершился ошибкой: " + requestError + "." : "");
      return {
        jiraPermitted,
        confluencePermitted,
        item: diagItem(
          "error",
          "Разрешения браузера",
          detail,
          "Нажмите «Провести диагностику» ещё раз и разрешите доступ в запросе браузера (или нажмите «Сохранить»)."
        ),
      };
    }

    const granted = [];
    if (jiraPermitted) granted.push("Jira");
    if (confluencePermitted) granted.push("Confluence");
    return {
      jiraPermitted,
      confluencePermitted,
      item: diagItem("ok", "Разрешения браузера", "Есть доступ к доменам: " + granted.join(", ") + ".", ""),
    };
  }

  function skipNetworkItem(title, domainLabel, hasSettingsError, permitted) {
    if (hasSettingsError) {
      return diagItem(
        "warn",
        title,
        "Проверка пропущена: некорректные настройки.",
        "Исправьте настройки и повторите диагностику."
      );
    }
    if (!permitted) {
      return diagItem(
        "warn",
        title,
        `Проверка пропущена: нет разрешения браузера на доступ к ${domainLabel}.`,
        "Разрешите доступ к домену в запросе браузера (см. пункт «Разрешения браузера» выше)."
      );
    }
    return diagItem("warn", title, "Проверка пропущена.", "Повторите диагностику.");
  }

  function evaluateJira(probe, jiraUrl) {
    if (probe.timeout) {
      return {
        user: null,
        item: diagItem(
          "error",
          "Доступ к Jira",
          `Jira не ответила за ${DIAG_TIMEOUT_MS / 1000} с.`,
          networkHint(jiraUrl)
        ),
      };
    }
    if (probe.networkError) {
      return {
        user: null,
        item: diagItem(
          "error",
          "Доступ к Jira",
          `Не удалось соединиться с Jira: ${probe.message}.`,
          networkHint(jiraUrl)
        ),
      };
    }
    if (probe.status === 401 || probe.status === 403) {
      return {
        user: null,
        item: diagItem(
          "error",
          "Доступ к Jira",
          `Jira не пустила запрос (код ${probe.status} ${probe.statusText}) — сессия истекла или нет прав.`,
          loginHint("Jira")
        ),
      };
    }
    if (probe.ok && !probe.isJson) {
      return {
        user: null,
        item: diagItem(
          "error",
          "Доступ к Jira",
          "Вместо ответа API пришла HTML-страница — похоже, вас перенаправило на страницу входа или запрос перехватил прокси.",
          loginHint("Jira") + " Если не поможет — проверьте Jira URL в настройках и VPN."
        ),
      };
    }
    if (probe.ok && probe.isJson) {
      const user = probe.json || {};
      const hasIdentity = Boolean(user.name || user.key || user.accountId);
      if (!hasIdentity) {
        return {
          user: null,
          item: diagItem(
            "error",
            "Доступ к Jira",
            "Сервер ответил JSON, но без данных пользователя Jira — возможно, указан неверный Jira URL или ответ перехватил прокси.",
            "Проверьте Jira URL в настройках и доступ к Jira в браузере."
          ),
        };
      }
      const display = user.displayName || user.name || user.emailAddress || user.key || user.accountId;
      if (!user.name) {
        return {
          user,
          item: diagItem(
            "warn",
            "Доступ к Jira",
            `Вход выполнен (${display}), но сервер не вернул логин (поле name) — отметка автора покраски и фильтр «Мои» могут не работать.`,
            "Убедитесь, что используется Jira Server / Data Center; при необходимости сообщите разработчику."
          ),
        };
      }
      return {
        user,
        item: diagItem("ok", "Доступ к Jira", `Вход выполнен: ${display}.`, ""),
      };
    }
    if (probe.status === 404) {
      return {
        user: null,
        item: diagItem(
          "error",
          "Доступ к Jira",
          "REST API Jira не найден по адресу из настроек (код 404).",
          "Проверьте Jira URL — должен быть базовый адрес, например https://jira.example.com."
        ),
      };
    }
    return {
      user: null,
      item: diagItem(
        "error",
        "Доступ к Jira",
        `Jira ответила ошибкой ${probe.status} ${probe.statusText}.`,
        "Если ошибка 5xx — попробуйте позже или обратитесь к администратору Jira; иначе проверьте Jira URL и VPN."
      ),
    };
  }

  function evaluateConfluence(probe, confluenceUrl) {
    const title = "Доступ к Confluence";
    if (probe.timeout) {
      return diagItem(
        "error",
        title,
        `Confluence не ответил за ${DIAG_TIMEOUT_MS / 1000} с.`,
        networkHint(confluenceUrl)
      );
    }
    if (probe.networkError) {
      return diagItem(
        "error",
        title,
        `Не удалось соединиться с Confluence: ${probe.message}.`,
        networkHint(confluenceUrl)
      );
    }
    if (probe.status === 401 || probe.status === 403) {
      return diagItem(
        "error",
        title,
        `Confluence не пустил запрос (код ${probe.status} ${probe.statusText}) — сессия истекла или нет прав.`,
        loginHint("Confluence")
      );
    }
    if (probe.ok && !probe.isJson) {
      return diagItem(
        "error",
        title,
        "Вместо ответа API пришла HTML-страница — похоже, вас перенаправило на страницу входа или запрос перехватил прокси.",
        loginHint("Confluence") + " Если не поможет — проверьте Confluence URL в настройках и VPN."
      );
    }
    if (probe.ok && probe.isJson) {
      const user = probe.json || {};
      if (user.type === "anonymous" || user.username === "anonymous") {
        return diagItem(
          "warn",
          title,
          "Confluence отвечает, но вход не выполнен (анонимный доступ).",
          loginHint("Confluence")
        );
      }
      const hasIdentity = Boolean(user.username || user.userKey || user.accountId);
      if (!hasIdentity || (user.type && user.type !== "known")) {
        return diagItem(
          "error",
          title,
          "Сервер ответил JSON, но без данных пользователя Confluence — возможно, указан неверный Confluence URL или ответ перехватил прокси.",
          "Проверьте Confluence URL в настройках и доступ к Confluence в браузере."
        );
      }
      const name = user.displayName || user.publicName || user.username || user.userKey || user.accountId;
      return diagItem("ok", title, `Вход выполнен: ${name}.`, "");
    }
    if (probe.status === 404) {
      return diagItem(
        "error",
        title,
        "REST API Confluence не найден по адресу из настроек (код 404).",
        "Проверьте Confluence URL — должен быть базовый адрес, например https://wiki.example.com."
      );
    }
    return diagItem(
      "error",
      title,
      `Confluence ответил ошибкой ${probe.status} ${probe.statusText}.`,
      "Если ошибка 5xx — попробуйте позже или обратитесь к администратору Confluence; иначе проверьте Confluence URL и VPN."
    );
  }

  function evaluateZephyr(probe, jiraUrl, projectKey) {
    const title = "Zephyr Scale (через Jira)";
    if (probe.timeout) {
      return diagItem(
        "error",
        title,
        `Zephyr Scale не ответил за ${DIAG_TIMEOUT_MS / 1000} с.`,
        networkHint(jiraUrl)
      );
    }
    if (probe.networkError) {
      return diagItem(
        "error",
        title,
        `Не удалось соединиться с Jira для запроса к Zephyr Scale: ${probe.message}.`,
        networkHint(jiraUrl)
      );
    }
    if (probe.status === 401 || probe.status === 403) {
      return diagItem(
        "error",
        title,
        `Jira не пустила запрос к Zephyr Scale (код ${probe.status} ${probe.statusText}).`,
        "Войдите в Jira в браузере и обновите страницу. Если ошибка 403 остаётся — проверьте, что у вас есть доступ к Zephyr Scale."
      );
    }
    if (probe.ok && !probe.isJson) {
      return diagItem(
        "error",
        title,
        "Вместо ответа Zephyr Scale пришла HTML-страница — похоже, вас перенаправило на страницу входа.",
        loginHint("Jira") + " Если не поможет — проверьте Jira URL в настройках и VPN."
      );
    }
    if (probe.ok && probe.isJson) {
      const list = Array.isArray(probe.json)
        ? probe.json
        : (probe.json && Array.isArray(probe.json.values) ? probe.json.values : null);
      const validItems = list && (list.length === 0 || (list[0] && typeof list[0].key === "string" && list[0].key.length > 0));
      if (!validItems) {
        return diagItem(
          "error",
          title,
          "Zephyr Scale вернул ответ в неожиданном формате.",
          "Проверьте Jira URL в настройках; если адрес верный — сообщите разработчику."
        );
      }
      if (list.length === 0) {
        return diagItem(
          "warn",
          title,
          `Zephyr Scale отвечает, но по проекту ${projectKey} тест-кейсы не найдены.`,
          "Проверьте ключ проекта в настройках — он должен быть указан без -T/-C, например BT."
        );
      }
      return diagItem("ok", title, `Zephyr Scale отвечает: поиск тест-кейсов по проекту ${projectKey} работает.`, "");
    }
    if (probe.status === 400) {
      return diagItem(
        "error",
        title,
        "Zephyr Scale отклонил запрос (код 400) — возможно, неверный ключ проекта.",
        "Проверьте ключ проекта в настройках (только ключ, например BT) и повторите диагностику."
      );
    }
    if (probe.status === 404) {
      return diagItem(
        "error",
        title,
        "Zephyr Scale API не найден (код 404).",
        "Проверьте Jira URL в настройках. Если адрес верный — возможно, плагин Zephyr Scale не установлен или вашему аккаунту он недоступен; обратитесь к администратору Jira."
      );
    }
    return diagItem(
      "error",
      title,
      `Zephyr Scale ответил ошибкой ${probe.status} ${probe.statusText}.`,
      "Попробуйте позже; если ошибка повторяется — обратитесь к администратору Jira или разработчику."
    );
  }

  async function checkContentScripts(jiraUrl, confluenceOrigin, errors, saved) {
    const title = "Content-скрипты расширения";
    if (errors.jiraUrl || errors.confluenceUrl) {
      return diagItem(
        "warn",
        title,
        "Проверка пропущена: в настройках некорректный URL.",
        "Исправьте URL в настройках и повторите диагностику."
      );
    }

    if (!saved) {
      return diagItem(
        "warn",
        title,
        "Скрипты ещё не зарегистрированы, так как настройки ни разу не сохранялись.",
        "Нажмите «Сохранить» — расширение зарегистрирует скрипты для Confluence и Jira."
      );
    }

    let scripts;
    try {
      scripts = await chrome.scripting.getRegisteredContentScripts();
    } catch (e) {
      return diagItem(
        "error",
        title,
        "Не удалось получить список зарегистрированных скриптов: " + ((e && e.message) || e),
        "Перезагрузите расширение и повторите диагностику."
      );
    }

    const jiraMatch = jiraScriptMatchPattern(jiraUrl);
    const savedConfluenceOrigin = saved.confluenceUrl ? originOf(saved.confluenceUrl) : null;
    const savedJiraMatch = saved.jiraUrl ? jiraScriptMatchPattern(saved.jiraUrl) : null;

    const byId = new Map(scripts.map((s) => [s.id, s]));
    const expected = [
      {
        id: "rhelper-content-script",
        label: "Confluence",
        match: confluenceOrigin + "/*",
        originSaved: savedConfluenceOrigin === confluenceOrigin,
        js: ["content-shared.js", "content.js", "content-edit-request.js"],
      },
      {
        id: "rhelper-jira-content-script",
        label: "Jira (Tests.jspa)",
        match: jiraMatch,
        originSaved: savedJiraMatch === jiraMatch,
        js: ["content-shared.js", "content-jira.js"],
      },
    ];

    const problems = [];
    let hasHardProblem = false;
    for (const exp of expected) {
      const script = byId.get(exp.id);
      if (!script) {
        problems.push(`скрипт для ${exp.label} не зарегистрирован`);
        if (exp.originSaved) hasHardProblem = true;
        continue;
      }
      const matches = script.matches || [];
      if (!matches.includes(exp.match)) {
        problems.push(
          `скрипт для ${exp.label} зарегистрирован на другой адрес (${matches.join(", ") || "адреса нет"})`
        );
        if (exp.originSaved) hasHardProblem = true;
      }
      const js = script.js || [];
      const missingJs = exp.js.filter((file) => !js.includes(file));
      if (missingJs.length) {
        problems.push(`в скрипте для ${exp.label} не хватает файлов: ${missingJs.join(", ")}`);
        hasHardProblem = true;
      }
    }

    if (problems.length) {
      if (!hasHardProblem) {
        return diagItem(
          "warn",
          title,
          "Адреса в полях ещё не сохранены: " + problems.join("; ") + ".",
          "Нажмите «Сохранить», чтобы перерегистрировать скрипты на новые адреса, затем обновите открытые вкладки Confluence и Jira (F5)."
        );
      }
      return diagItem(
        "error",
        title,
        "Проблемы: " + problems.join("; ") + ".",
        "Нажмите «Сохранить» — расширение перерегистрирует скрипты, затем обновите открытые вкладки Confluence и Jira (F5). Если не помогло — перезагрузите расширение."
      );
    }
    return diagItem("ok", title, "Скрипты зарегистрированы для Confluence и Jira (Tests.jspa).", "");
  }

  function countFreshEntries(obj, now) {
    if (!obj || typeof obj !== "object") return 0;
    let count = 0;
    for (const entry of Object.values(obj)) {
      if (entry && entry.ts && now - entry.ts <= CACHE_TTL_MS) count++;
    }
    return count;
  }

  async function checkCache(values, jiraUser, saved) {
    const title = "Кэш расширения";
    let data;
    try {
      data = await chrome.storage.local.get([
        "cacheSource", "currentUser", "testRunIndex", "testRunCache",
        "attachmentsCache", "testCaseCache", "testCaseInfoCache",
      ]);
    } catch (e) {
      return diagItem(
        "error",
        title,
        "Не удалось прочитать данные кэша: " + ((e && e.message) || e),
        "Перезагрузите расширение и повторите диагностику."
      );
    }

    const now = Date.now();
    const rawUserEntry = data.currentUser || null;
    const cachedUserEntry = (rawUserEntry && rawUserEntry.ts && now - rawUserEntry.ts <= CACHE_TTL_MS)
      ? rawUserEntry
      : null;
    const cachedUser = cachedUserEntry && cachedUserEntry.data ? cachedUserEntry.data : null;
    const runCount = countFreshEntries(data.testRunIndex, now) || countFreshEntries(data.testRunCache, now);
    const attCount = countFreshEntries(data.attachmentsCache, now);
    const tcCount = countFreshEntries(data.testCaseCache, now);
    const infoCount = countFreshEntries(data.testCaseInfoCache, now);

    const parts = [];
    if (runCount) parts.push(`прогонов: ${runCount}`);
    if (attCount) parts.push(`результатов с вложениями: ${attCount}`);
    if (tcCount) parts.push(`выполнений: ${tcCount}`);
    if (infoCount) parts.push(`тест-кейсов: ${infoCount}`);
    if (!parts.length && !cachedUser) {
      return diagItem("ok", title, "Кэш пуст — устаревших данных нет.", "");
    }
    const summary = parts.join(", ") || "только сведения о пользователе";

    const cachedJiraUrl = (data.cacheSource && data.cacheSource.jiraUrl)
      || (cachedUserEntry && cachedUserEntry.jiraUrl)
      || null;
    if (cachedJiraUrl && values.jiraUrl && cachedJiraUrl !== values.jiraUrl) {
      if (saved && saved.jiraUrl === cachedJiraUrl) {
        return diagItem(
          "warn",
          title,
          `Кэш (${summary}) собран для текущего сохранённого адреса ${cachedJiraUrl}, а в поле введён другой Jira URL.`,
          "При сохранении нового адреса Jira расширение автоматически очистит кэш предыдущего сервера. После сохранения обновите открытые страницы Confluence и Jira."
        );
      }
      return diagItem(
        "warn",
        title,
        `Кэш (${summary}) был сохранён для другого адреса Jira (${cachedJiraUrl}).`,
        "Откройте окно расширения и нажмите «Очистить кэш», затем обновите страницу с разбором."
      );
    }

    if (!jiraUser) {
      return diagItem(
        "warn",
        title,
        `В кэше есть данные (${summary}), но проверить пользователя не удалось — нет доступа к Jira.`,
        "Сначала восстановите доступ к Jira, затем повторите диагностику."
      );
    }

    const currentName = jiraUser.name || jiraUser.key || jiraUser.accountId || null;
    if (cachedUser && cachedUser.name && currentName && cachedUser.name !== currentName) {
      return diagItem(
        "warn",
        title,
        `Кэш содержит данные пользователя ${cachedUser.name}, а сейчас в Jira выполнен вход как ${currentName}.`,
        "Откройте окно расширения и нажмите «Очистить кэш», затем обновите страницу с разбором."
      );
    }
    if (!cachedJiraUrl) {
      const userNote = cachedUser && cachedUser.name
        ? `пользователь Jira — ${cachedUser.name}, но адрес сервера для старого кэша не записан`
        : "адрес сервера, для которого создан старый кэш, неизвестен";
      return diagItem(
        "ok",
        title,
        `Данные в кэше (${summary}); ${userNote}.`,
        ""
      );
    }
    if (cachedUser && cachedUser.name) {
      return diagItem(
        "ok",
        title,
        `Данные в кэше (${summary}) относятся к пользователю Jira ${cachedUser.name} — расхождений нет.`,
        ""
      );
    }
    return diagItem(
      "ok",
      title,
      `Данные в кэше (${summary}) соответствуют адресу Jira — расхождений нет.`,
      ""
    );
  }

  async function collectDiagnostics(validation, permissionRequestError) {
    const { values, parsedActIds, errors } = validation;
    const results = [];

    // 1. Настройки
    const settingProblems = [];
    if (errors.jiraUrl) settingProblems.push("Jira URL не заполнен или содержит лишний путь/параметры вместо базового адреса");
    if (errors.confluenceUrl) settingProblems.push("Confluence URL не заполнен или содержит лишний путь/параметры вместо базового адреса");
    if (errors.projectKey) settingProblems.push("ключ проекта не заполнен или некорректен");
    if (errors.actualizationPageIds) settingProblems.push("раздел актуализации должен состоять из чисел (несколько — через запятую)");
    results.push(settingProblems.length
      ? diagItem(
        "error",
        "Настройки",
        "Проблемы: " + settingProblems.join("; ") + ".",
        "Исправьте поля с красной рамкой и сохраните настройки."
      )
      : diagItem(
        "ok",
        "Настройки",
        "Jira URL, Confluence URL, ключ проекта и раздел актуализации заполнены корректно.",
        ""
      ));

    // 2. Сохранение настроек
    const savedState = await checkSavedSettings(values, parsedActIds);
    results.push(savedState.item);

    // 3. Разрешения браузера
    const confluenceOrigin = errors.confluenceUrl ? null : originOf(values.confluenceUrl);
    const jiraPattern = errors.jiraUrl ? null : hostPattern(values.jiraUrl);
    const confluencePattern = errors.confluenceUrl ? null : hostPattern(values.confluenceUrl);
    const perm = await checkHostPermissions(jiraPattern, confluencePattern, permissionRequestError);
    results.push(perm.item);

    // 4-6. Сетевые проверки — параллельно
    const jiraProbePromise = (!errors.jiraUrl && perm.jiraPermitted)
      ? probeJson(values.jiraUrl + "/rest/api/2/myself")
      : null;
    const confluenceProbePromise = (!errors.confluenceUrl && perm.confluencePermitted)
      ? probeJson(values.confluenceUrl + "/rest/api/user/current")
      : null;
    const zephyrProbePromise = (!errors.jiraUrl && !errors.projectKey && perm.jiraPermitted)
      ? probeJson(
        `${values.jiraUrl}/rest/atm/1.0/testcase/search?query=`
        + encodeURIComponent(`projectKey = "${values.projectKey}"`)
        + "&fields=key&maxResults=1"
      )
      : null;

    const [jiraProbe, confluenceProbe, zephyrProbe] = await Promise.all([
      jiraProbePromise,
      confluenceProbePromise,
      zephyrProbePromise,
    ]);

    let jiraUser = null;
    if (jiraProbe) {
      const evaluated = evaluateJira(jiraProbe, values.jiraUrl);
      results.push(evaluated.item);
      jiraUser = evaluated.user;
    } else {
      results.push(skipNetworkItem("Доступ к Jira", "Jira", errors.jiraUrl, perm.jiraPermitted));
    }

    if (confluenceProbe) {
      results.push(evaluateConfluence(confluenceProbe, values.confluenceUrl));
    } else {
      results.push(skipNetworkItem(
        "Доступ к Confluence",
        "Confluence",
        errors.confluenceUrl,
        perm.confluencePermitted
      ));
    }

    if (zephyrProbe) {
      results.push(evaluateZephyr(zephyrProbe, values.jiraUrl, values.projectKey));
    } else {
      results.push(skipNetworkItem(
        "Zephyr Scale (через Jira)",
        "Jira",
        errors.jiraUrl || errors.projectKey,
        perm.jiraPermitted
      ));
    }

    // 7. Content-скрипты
    results.push(await checkContentScripts(values.jiraUrl, confluenceOrigin, errors, savedState.saved));

    // 8. Кэш
    results.push(await checkCache(values, jiraUser, savedState.saved));

    return results;
  }

  function buildDiagReport(summaryText, results) {
    const manifest = (chrome.runtime && typeof chrome.runtime.getManifest === "function")
      ? chrome.runtime.getManifest()
      : null;
    const header = manifest
      ? `${manifest.name} ${manifest.version} — диагностика`
      : "R-Helper — диагностика";
    const lines = [
      header,
      "Снято: " + new Date().toLocaleString("ru-RU"),
      "Браузер: " + navigator.userAgent,
      "",
      summaryText,
      "",
    ];
    const tags = { ok: "OK", warn: "WARN", error: "ERR" };
    for (const r of results) {
      const tag = tags[r.status] || r.status.toUpperCase();
      lines.push(`[${tag}] ${r.title}${r.detail ? ": " + r.detail : ""}`);
      if (r.remedy) lines.push("  Что сделать: " + r.remedy);
    }
    return lines.join("\n");
  }

  async function copyDiagReport(btn, text) {
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (e) {
      // clipboard API может быть недоступен без фокуса — запасной путь через скрытое поле
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        copied = document.execCommand("copy");
      } catch (err) {
        copied = false;
      }
      ta.remove();
    }
    btn.textContent = copied ? "Скопировано ✓" : "Не удалось";
    clearTimeout(copyResetTimer);
    copyResetTimer = setTimeout(() => {
      copyResetTimer = null;
      btn.textContent = "Скопировать отчёт";
    }, 1500);
  }

  function renderDiagnostics(results) {
    clearTimeout(copyResetTimer);
    copyResetTimer = null;
    diagResults.textContent = "";
    diagResults.hidden = false;

    const errorCount = results.filter((r) => r.status === "error").length;
    const warnCount = results.filter((r) => r.status === "warn").length;

    const summary = document.createElement("div");
    let summaryType = "ok";
    let summaryText = "Диагностика завершена: проблем не найдено.";
    if (errorCount) {
      summaryType = "error";
      summaryText = `Диагностика завершена: ошибок — ${errorCount}`
        + (warnCount ? `, замечаний — ${warnCount}` : "")
        + ". Следуйте рекомендациям ниже.";
    } else if (warnCount) {
      summaryType = "warn";
      summaryText = `Диагностика завершена: замечаний — ${warnCount}. Следуйте рекомендациям ниже.`;
    }
    summary.className = "rhelper-options-diag-summary rhelper-options-diag-summary-" + summaryType;
    summary.textContent = summaryText;
    diagResults.appendChild(summary);

    for (const result of results) {
      const item = document.createElement("div");
      item.className = "rhelper-options-diag-item rhelper-options-diag-item-" + result.status;

      const icon = document.createElement("div");
      icon.className = "rhelper-options-diag-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = result.status === "ok" ? "✓" : result.status === "warn" ? "!" : "✕";

      const body = document.createElement("div");
      body.className = "rhelper-options-diag-body";

      const title = document.createElement("div");
      title.className = "rhelper-options-diag-title";
      title.textContent = result.title;
      body.appendChild(title);

      if (result.detail) {
        const detail = document.createElement("div");
        detail.className = "rhelper-options-diag-detail";
        detail.textContent = result.detail;
        body.appendChild(detail);
      }
      if (result.remedy) {
        const remedy = document.createElement("div");
        remedy.className = "rhelper-options-diag-remedy";
        remedy.textContent = "Что сделать: " + result.remedy;
        body.appendChild(remedy);
      }

      item.appendChild(icon);
      item.appendChild(body);
      diagResults.appendChild(item);
    }

    const footer = document.createElement("div");
    footer.className = "rhelper-options-diag-footer";

    const footnote = document.createElement("div");
    footnote.className = "rhelper-options-diag-footnote";
    footnote.textContent = "Если проблема сохраняется, скопируйте отчёт и отправьте разработчику.";
    footer.appendChild(footnote);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "rhelper-options-btn rhelper-options-btn-secondary rhelper-options-diag-copy-btn";
    copyBtn.textContent = "Скопировать отчёт";
    const reportText = buildDiagReport(summaryText, results);
    copyBtn.addEventListener("click", () => copyDiagReport(copyBtn, reportText));
    footer.appendChild(copyBtn);

    diagResults.appendChild(footer);
  }

  for (const input of [jiraUrlInput, confluenceUrlInput, projectKeyInput, actualizationPageIdsInput]) {
    input.addEventListener("input", () => {
      diagRunId++;
      hideDiagnostics();
    });
  }

  diagBtn.addEventListener("click", async () => {
    const runId = ++diagRunId;
    hideStatus();
    const validation = validateFormValues(readFormValues());
    markInvalidFields(validation.errors);
    const values = validation.values;

    saveBtn.disabled = true;
    diagBtn.disabled = true;
    diagBtn.textContent = "Диагностика...";
    hideDiagnostics();

    // Разрешения запрашиваем до первого await: Firefox разрешает
    // permissions.request только синхронно в обработчике клика.
    const origins = collectUniqueOrigins(values.jiraUrl, values.confluenceUrl, validation.errors);
    let permissionRequestError = null;
    if (origins.length > 0) {
      try {
        await chrome.permissions.request({ origins });
      } catch (e) {
        permissionRequestError = (e && e.message) || String(e);
      }
    }

    try {
      const results = await collectDiagnostics(validation, permissionRequestError);
      if (runId !== diagRunId) return;
      renderDiagnostics(results);
    } catch (e) {
      if (runId !== diagRunId) return;
      renderDiagnostics([
        diagItem(
          "error",
          "Диагностика",
          "Неожиданная ошибка диагностики: " + ((e && e.message) || e),
          "Повторите диагностику; если ошибка остаётся — сообщите разработчику."
        ),
      ]);
    } finally {
      saveBtn.disabled = false;
      diagBtn.disabled = false;
      diagBtn.textContent = "Провести диагностику";
    }
  });

  loadSettings();
})();
