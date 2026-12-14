(function () {
  "use strict";

  const R = window.RHelper;
  if (!R) return;

  const PROP_PREFIX = "r-helper-edit-req-";
  const POLL_INTERVAL_MS = 15000;
  const SLOT_POLL_INTERVAL_MS = 10000; // интервал проверки свободного слота у ждущего
  const REQUEST_TTL_MS = 10 * 60 * 1000; // 10 мин — актуальность запроса
  const STALE_CLEANUP_MS = 60 * 60 * 1000; // 1 час — порог автоочистки зависших ключей
  const REMIND_COOLDOWN_MS = 120 * 1000; // 120 с между повторными напоминаниями
  const FETCH_TIMEOUT_MS = 10000;
  const CLEANUP_TIMEOUT_MS = 4000;
  const MAX_POLL_FAILURES = 8;
  const LIMIT_REACHED_SELECTOR = 'span[class="collab.edit.user.limit.reached"]';
  const TITLE_PREFIX = "🔔 [Запрос входа] ";
  const SLOT_FREE_TITLE_PREFIX = "✅ [Слот свободен] ";

  function getMeta(name) {
    const el = document.querySelector(`meta[name="${name}"]`);
    return el ? el.getAttribute("content") : null;
  }

  function getPageContext() {
    const pageId = getMeta("ajs-page-id");
    const remoteUser = getMeta("ajs-remote-user");
    const fullName = getMeta("ajs-current-user-fullname") || getMeta("ajs-user-display-name") || remoteUser;
    const pageTitle = getMeta("ajs-page-title") || document.title || "";
    const rawMax = Number(getMeta("ajs-max-number-editors"));
    const maxEditors = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 12;
    return { pageId, remoteUser, fullName, pageTitle, maxEditors };
  }

  function buildPropKey(username) {
    return PROP_PREFIX + String(username).toLowerCase().replace(/[^a-z0-9._-]/g, "_");
  }

  function sessionMarkerKey(pageId) {
    return `rhelper_edit_req_sent_${pageId}`;
  }

  function cooldownStorageKey(pageId) {
    return `rhelper_edit_req_cooldown_${pageId}`;
  }

  const sentTsByPage = new Map();

  function getLastSentTs(pageId) {
    return pageId ? sentTsByPage.get(pageId) || 0 : 0;
  }

  function getSavedCooldownTs(pageId) {
    if (!pageId) return 0;
    const memTs = sentTsByPage.get(pageId) || 0;
    let storedTs = 0;
    try {
      const raw = Number(localStorage.getItem(cooldownStorageKey(pageId)));
      if (Number.isFinite(raw)) storedTs = raw;
    } catch {}
    return Math.max(memTs, storedTs);
  }

  function saveCooldownTs(pageId, ts) {
    if (!pageId) return;
    sentTsByPage.set(pageId, ts);
    try {
      localStorage.setItem(cooldownStorageKey(pageId), String(ts));
    } catch {}
  }

  function clearCooldownTs(pageId) {
    if (!pageId) return;
    sentTsByPage.delete(pageId);
    try {
      localStorage.removeItem(cooldownStorageKey(pageId));
    } catch {}
  }

  function formatCooldown(sec) {
    return sec >= 60
      ? `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`
      : `${sec} с`;
  }

  // ===== Confluence Content Properties API =====

  const API_HEADERS = {
    "Content-Type": "application/json",
    "X-Atlassian-Token": "no-check",
  };

  function isTimeoutError(err) {
    return !!(err && (err.name === "AbortError" || err.name === "TimeoutError"));
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
    if (timeoutMs <= 0 || options.keepalive) {
      return fetch(url, options);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function isJsonResponse(res) {
    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    return !res.redirected && contentType.includes("application/json");
  }

  async function parseJsonResponse(res) {
    if (!isJsonResponse(res)) {
      throw new Error("сессия истекла или сервер вернул не JSON");
    }
    let data;
    try {
      data = await res.json();
    } catch {
      throw new Error("некорректный JSON в ответе сервера");
    }
    if (!data || typeof data !== "object") {
      throw new Error("некорректный ответ сервера");
    }
    return data;
  }

  async function postProperty(baseUrl, key, payload) {
    return fetchWithTimeout(baseUrl, {
      method: "POST",
      credentials: "include",
      headers: API_HEADERS,
      body: JSON.stringify({ key, value: payload }),
    });
  }

  async function putProperty(keyUrl, key, payload, versionNumber) {
    return fetchWithTimeout(keyUrl, {
      method: "PUT",
      credentials: "include",
      headers: API_HEADERS,
      body: JSON.stringify({
        key,
        value: payload,
        version: { number: versionNumber },
      }),
    });
  }

  async function upsertMyRequest(ctx, attemptTs) {
    const key = buildPropKey(ctx.remoteUser);
    const baseUrl = `/rest/api/content/${encodeURIComponent(ctx.pageId)}/property`;
    const keyUrl = `${baseUrl}/${encodeURIComponent(key)}`;
    const payload = {
      user: ctx.remoteUser,
      fullName: ctx.fullName,
      ts: attemptTs,
    };

    const getRes = await fetchWithTimeout(keyUrl, { credentials: "include" });
    if (getRes.ok) {
      const existing = await parseJsonResponse(getRes);
      const nextVersion = (existing && existing.version && existing.version.number ? existing.version.number : 1) + 1;
      const putRes = await putProperty(keyUrl, key, payload, nextVersion);
      if (putRes.ok) return payload;

      // Ключ могли удалить между GET и PUT (очистка старого) — одна попытка POST
      if (putRes.status === 404) {
        const postRes = await postProperty(baseUrl, key, payload);
        if (!postRes.ok) throw new Error(`HTTP ${postRes.status}`);
        return payload;
      }

      // Конфликт версий — один раз перечитываем версию и повторяем PUT
      if (putRes.status === 409) {
        const retryGet = await fetchWithTimeout(keyUrl, { credentials: "include" });
        if (retryGet.ok) {
          const fresh = await parseJsonResponse(retryGet);
          const freshVersion = (fresh && fresh.version && fresh.version.number ? fresh.version.number : 1) + 1;
          const retryPut = await putProperty(keyUrl, key, payload, freshVersion);
          if (!retryPut.ok) throw new Error(`HTTP ${retryPut.status}`);
          return payload;
        }
        if (retryGet.status === 404) {
          const postRes = await postProperty(baseUrl, key, payload);
          if (!postRes.ok) throw new Error(`HTTP ${postRes.status}`);
          return payload;
        }
        throw new Error(`HTTP ${retryGet.status}`);
      }

      throw new Error(`HTTP ${putRes.status}`);
    }

    if (getRes.status === 404) {
      const postRes = await postProperty(baseUrl, key, payload);
      if (postRes.ok) return payload;

      // Параллельно создали ключ (например, во второй вкладке) — один раз читаем версию и делаем PUT
      if (postRes.status === 409) {
        const retryGet = await fetchWithTimeout(keyUrl, { credentials: "include" });
        if (!retryGet.ok) throw new Error(`HTTP ${retryGet.status}`);
        const fresh = await parseJsonResponse(retryGet);
        const freshVersion = (fresh && fresh.version && fresh.version.number ? fresh.version.number : 1) + 1;
        const retryPut = await putProperty(keyUrl, key, payload, freshVersion);
        if (!retryPut.ok) throw new Error(`HTTP ${retryPut.status}`);
        return payload;
      }

      throw new Error(`HTTP ${postRes.status}`);
    }

    throw new Error(`HTTP ${getRes.status}`);
  }

  async function deleteOwnRequestIfMatches(pageId, key, attemptTs) {
    const keyUrl = `/rest/api/content/${encodeURIComponent(pageId)}/property/${encodeURIComponent(key)}`;
    try {
      const res = await fetchWithTimeout(keyUrl, { credentials: "include" }, CLEANUP_TIMEOUT_MS);
      if (!res.ok || !isJsonResponse(res)) return;
      const existing = await parseJsonResponse(res);
      const val = existing && existing.value;
      if (val && typeof val.ts === "number" && val.ts === attemptTs) {
        await deleteProperty(pageId, key, { timeoutMs: CLEANUP_TIMEOUT_MS });
      }
    } catch {
      // редкий cleanup-путь — ошибки игнорируем
    }
  }

  async function deleteProperty(pageId, key, { keepalive = false, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
    const url = `/rest/api/content/${encodeURIComponent(pageId)}/property/${encodeURIComponent(key)}`;
    try {
      await fetchWithTimeout(
        url,
        {
          method: "DELETE",
          credentials: "include",
          headers: { "X-Atlassian-Token": "no-check" },
          keepalive,
        },
        keepalive ? 0 : timeoutMs
      );
    } catch {
      // игнорируем сетевые ошибки при очистке
    }
  }

  async function fetchEditRequests(pageId, currentUser) {
    const url = `/rest/api/content/${encodeURIComponent(pageId)}/property?limit=50`;
    const res = await fetchWithTimeout(url, { credentials: "include" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await parseJsonResponse(res);
    const results = Array.isArray(data && data.results) ? data.results : [];
    const now = Date.now();
    const active = [];
    const staleKeys = [];

    for (const prop of results) {
      if (!prop || typeof prop.key !== "string" || !prop.key.startsWith(PROP_PREFIX)) continue;
      const val = prop.value;
      const ts = val && typeof val.ts === "number" ? val.ts : 0;
      const age = now - ts;

      if (!ts || age > STALE_CLEANUP_MS) {
        staleKeys.push(prop.key);
        continue;
      }

      if (age <= REQUEST_TTL_MS && val.user && val.user !== currentUser) {
        active.push({
          key: prop.key,
          user: val.user,
          fullName: val.fullName || val.user,
          ts,
        });
      }
    }

    active.sort((a, b) => a.ts - b.ts);
    return { active, staleKeys };
  }

  // ===== Сторона запрашивающего (кнопка в AUI-флаге 412 + ожидание слота) =====

  let myRequestActive = false;
  let slotPollTimer = null;
  let slotPollInFlight = null;
  let slotFreeNotified = false;
  let reqState = "idle"; // "idle" | "waiting" | "expired" | "slot_free"
  let reqBusy = false;
  let reqError = null;
  let isRemindSent = false;
  let cooldownTimer = null;
  let activeFlagView = null;
  let requestEpoch = 0;
  let sendInFlight = null;

  function stopSlotPolling() {
    if (slotPollTimer) {
      clearInterval(slotPollTimer);
      slotPollTimer = null;
    }
    slotPollInFlight = null;
  }

  function stopCooldown() {
    if (cooldownTimer) {
      clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
  }

  function clearSlotFreeState(pageId) {
    stopSlotPolling();
    if (slotFreeNotified) {
      slotFreeNotified = false;
      setTitlePrefix(null);
      if (pageId) {
        R.sendMessage({ action: "clearSlotFreeNotification", pageId }).catch(() => {});
      }
    }
  }

  function getCooldownLeftSec(pageId) {
    const ts = getSavedCooldownTs(pageId);
    if (!ts) return 0;
    return Math.max(0, Math.ceil((ts + REMIND_COOLDOWN_MS - Date.now()) / 1000));
  }

  function isFlagElementVisible(flagEl, fallbackEl) {
    const target = flagEl || fallbackEl;
    if (!target || !target.isConnected) return false;
    if (flagEl) {
      if (flagEl.hidden) return false;
      if (flagEl.getAttribute("aria-hidden") === "true") return false;
    }
    if (target.getClientRects().length === 0) return false;
    if (getComputedStyle(target).visibility === "hidden") return false;
    return true;
  }

  function isActiveFlagAlive() {
    if (!activeFlagView || !activeFlagView.controls.isConnected) return false;
    return isFlagElementVisible(activeFlagView.flagEl, activeFlagView.controls);
  }

  function detachFlagView() {
    activeFlagView = null;
    stopCooldown();
  }

  function renderActiveFlag() {
    if (!isActiveFlagAlive()) {
      detachFlagView();
      return;
    }

    const view = activeFlagView;
    const currentPageId = getPageContext().pageId;
    const cooldownLeft = getCooldownLeftSec(currentPageId);
    if (cooldownLeft <= 0) {
      stopCooldown();
    }

    if (reqState === "idle") {
      view.requestBtn.hidden = false;
      view.statusLine.hidden = true;
      if (reqBusy) {
        view.requestBtn.disabled = true;
        view.requestBtn.textContent = "Запросить вход на редактирование";
      } else if (cooldownLeft > 0) {
        view.requestBtn.disabled = true;
        view.requestBtn.textContent = `Запросить вход на редактирование (${formatCooldown(cooldownLeft)})`;
      } else {
        view.requestBtn.disabled = false;
        view.requestBtn.textContent = "Запросить вход на редактирование";
      }
    } else if (reqState === "waiting" || reqState === "expired") {
      view.requestBtn.hidden = true;
      view.statusLine.hidden = false;
      view.openEditorBtn.hidden = true;
      view.remindBtn.hidden = false;
      view.cancelBtn.hidden = false;
      view.cancelBtn.disabled = reqBusy;
      if (reqState === "expired") {
        view.statusText.textContent = "Время ожидания истекло — нажмите «Напомнить», чтобы продолжить";
      } else {
        view.statusText.textContent = isRemindSent
          ? "Напоминание отправлено · Ждём свободный слот…"
          : "Запрос отправлен · Ждём свободный слот…";
      }
      if (reqBusy) {
        view.remindBtn.disabled = true;
        view.remindBtn.textContent = "Напомнить";
      } else if (cooldownLeft > 0) {
        view.remindBtn.disabled = true;
        view.remindBtn.textContent = `Напомнить (${formatCooldown(cooldownLeft)})`;
      } else {
        view.remindBtn.disabled = false;
        view.remindBtn.textContent = "Напомнить";
      }
    } else if (reqState === "slot_free") {
      view.requestBtn.hidden = true;
      view.statusLine.hidden = false;
      view.statusText.textContent = "Слот освободился! Можно заходить";
      view.remindBtn.hidden = true;
      view.cancelBtn.hidden = true;
      view.openEditorBtn.hidden = false;
      view.openEditorBtn.disabled = false;
    }

    if (reqError) {
      view.errorEl.textContent = reqError;
      view.errorEl.hidden = false;
    } else {
      view.errorEl.textContent = "";
      view.errorEl.hidden = true;
    }
  }

  function ensureCooldownTimer() {
    if (!isActiveFlagAlive() || reqState === "slot_free") {
      stopCooldown();
      return;
    }
    const currentPageId = getPageContext().pageId;
    if (getCooldownLeftSec(currentPageId) <= 0) {
      stopCooldown();
      return;
    }
    if (!cooldownTimer) {
      cooldownTimer = setInterval(renderActiveFlag, 1000);
    }
  }

  async function checkSlotAvailable() {
    if (slotPollInFlight || !myRequestActive) return;
    const currentCtx = getPageContext();
    if (!currentCtx.pageId) return;

    // Прекращаем опрос, если вышло время жизни запроса
    const sentTs = getLastSentTs(currentCtx.pageId);
    if (sentTs && Date.now() - sentTs > REQUEST_TTL_MS) {
      stopSlotPolling();
      reqState = "expired";
      renderActiveFlag();
      return;
    }

    const pollToken = Symbol();
    slotPollInFlight = pollToken;
    try {
      const res = await fetchWithTimeout(
        `/rest/tinymce/1/content/${encodeURIComponent(currentCtx.pageId)}.json?_=${Date.now()}`,
        { credentials: "include" }
      );
      if (slotPollInFlight !== pollToken || !myRequestActive || !slotPollTimer) return;
      if (res.ok && isJsonResponse(res)) {
        let data = null;
        try {
          data = await parseJsonResponse(res);
        } catch {
          data = null;
        }
        if (slotPollInFlight !== pollToken || !myRequestActive || !slotPollTimer) return;
        if (!data) return;

        // Слот освободился — останавливаем опрос, сбрасываем кулдаун и снимаем свой запрос с редакторов
        stopSlotPolling();
        stopCooldown();
        myRequestActive = false;
        reqState = "slot_free";
        reqError = null;
        clearCooldownTs(currentCtx.pageId);
        try { sessionStorage.removeItem(sessionMarkerKey(currentCtx.pageId)); } catch {}
        deleteProperty(currentCtx.pageId, buildPropKey(currentCtx.remoteUser), { keepalive: true, timeoutMs: 0 });

        slotFreeNotified = true;
        setTitlePrefix(SLOT_FREE_TITLE_PREFIX);
        R.sendMessage({
          action: "showSlotFreeNotification",
          pageId: currentCtx.pageId,
          pageTitle: currentCtx.pageTitle,
        }).catch(() => {});
        renderActiveFlag();
      }
    } catch {
      // сетевую ошибку игнорируем, попробуем на следующем тике
    } finally {
      if (slotPollInFlight === pollToken) slotPollInFlight = null;
    }
  }

  function startSlotPolling() {
    stopSlotPolling();
    slotPollTimer = setInterval(checkSlotAvailable, SLOT_POLL_INTERVAL_MS);
  }

  async function sendRequest(isRemind) {
    if (sendInFlight) return;
    const attempt = Symbol();
    sendInFlight = attempt;
    const myEpoch = ++requestEpoch;
    const attemptTs = Date.now();
    const currentCtx = getPageContext();

    // Во время отправки держим поллинг остановленным, чтобы тик 200 OK не обогнал upsert
    stopSlotPolling();
    reqBusy = true;
    reqError = null;
    renderActiveFlag();

    try {
      await upsertMyRequest(currentCtx, attemptTs);

      if (myEpoch !== requestEpoch) {
        if (!myRequestActive && sendInFlight === attempt && currentCtx.pageId && currentCtx.remoteUser) {
          deleteOwnRequestIfMatches(currentCtx.pageId, buildPropKey(currentCtx.remoteUser), attemptTs);
        }
        return;
      }

      clearSlotFreeState(currentCtx.pageId);
      myRequestActive = true;
      saveCooldownTs(currentCtx.pageId, attemptTs);
      try { sessionStorage.setItem(sessionMarkerKey(currentCtx.pageId), "1"); } catch {}

      reqState = "waiting";
      isRemindSent = isRemind;
      reqBusy = false;
      ensureCooldownTimer();
      renderActiveFlag();
      startSlotPolling();
    } catch (err) {
      if (myEpoch !== requestEpoch) {
        if (!myRequestActive && sendInFlight === attempt && currentCtx.pageId && currentCtx.remoteUser) {
          deleteOwnRequestIfMatches(currentCtx.pageId, buildPropKey(currentCtx.remoteUser), attemptTs);
        }
        return;
      }

      const reason = isTimeoutError(err) ? "превышено время ожидания" : err.message;
      reqBusy = false;
      reqError = `Не удалось отправить запрос (${reason})`;

      // Если это было напоминание поверх активного ожидания — возвращаем опрос слота
      if (myRequestActive && currentCtx.pageId) {
        const prevSentTs = getLastSentTs(currentCtx.pageId);
        if (!prevSentTs || Date.now() - prevSentTs <= REQUEST_TTL_MS) {
          startSlotPolling();
        } else {
          reqState = "expired";
        }
      }

      ensureCooldownTimer();
      renderActiveFlag();
    } finally {
      if (sendInFlight === attempt) sendInFlight = null;
    }
  }

  async function cancelRequest({ silent = false } = {}) {
    requestEpoch++;
    stopSlotPolling();
    stopCooldown();
    const currentCtx = getPageContext();
    clearSlotFreeState(currentCtx.pageId);
    const hadRequest = myRequestActive;
    myRequestActive = false;
    try {
      if (currentCtx.pageId) sessionStorage.removeItem(sessionMarkerKey(currentCtx.pageId));
    } catch {}

    if (silent) {
      reqState = "idle";
      reqBusy = false;
      reqError = null;
      if (hadRequest && currentCtx.pageId && currentCtx.remoteUser) {
        await deleteProperty(currentCtx.pageId, buildPropKey(currentCtx.remoteUser));
      }
      return;
    }

    reqBusy = true;
    reqError = null;
    renderActiveFlag();
    if (hadRequest && currentCtx.pageId && currentCtx.remoteUser) {
      await deleteProperty(currentCtx.pageId, buildPropKey(currentCtx.remoteUser));
    }
    reqState = "idle";
    reqBusy = false;
    ensureCooldownTimer();
    renderActiveFlag();
  }

  function closeActiveFlag() {
    const view = activeFlagView;
    detachFlagView();
    if (!view) return;
    const closeBtn = view.messageEl.querySelector(".aui-close-button");
    if (closeBtn) {
      closeBtn.click();
    } else if (view.flagEl) {
      view.flagEl.remove();
    }
  }

  function openEditorNow() {
    const currentCtx = getPageContext();
    reqState = "idle";
    reqError = null;
    clearSlotFreeState(currentCtx.pageId);
    closeActiveFlag();
    const editLink = document.getElementById("editPageLink");
    if (editLink) {
      editLink.click();
    } else if (currentCtx.pageId) {
      location.href = `/pages/editpage.action?pageId=${encodeURIComponent(currentCtx.pageId)}`;
    }
  }

  function handleActiveFlagClose(view) {
    if (activeFlagView !== view) return;
    requestEpoch++;
    detachFlagView();
    if (myRequestActive) {
      cancelRequest({ silent: true });
    } else {
      reqState = "idle";
      reqBusy = false;
      reqError = null;
      clearSlotFreeState(getPageContext().pageId);
    }
  }

  function mountLimitFlag(spanEl, messageEl) {
    const ctx = getPageContext();
    if (!ctx.pageId || !ctx.remoteUser) return;

    const existingControls = messageEl.querySelector(".rhelper-edit-req-controls");
    if (existingControls) existingControls.remove();

    const controls = document.createElement("div");
    controls.className = "rhelper-edit-req-controls";

    const requestBtn = document.createElement("button");
    requestBtn.type = "button";
    requestBtn.className = "rhelper-edit-req-btn rhelper-edit-req-btn-primary";
    requestBtn.textContent = "Запросить вход на редактирование";

    const statusLine = document.createElement("div");
    statusLine.className = "rhelper-edit-req-status";
    statusLine.hidden = true;

    const statusText = document.createElement("span");
    statusText.className = "rhelper-edit-req-status-text";

    const openEditorBtn = document.createElement("button");
    openEditorBtn.type = "button";
    openEditorBtn.className = "rhelper-edit-req-btn rhelper-edit-req-btn-success";
    openEditorBtn.textContent = "Войти в редактор";
    openEditorBtn.hidden = true;

    const remindBtn = document.createElement("button");
    remindBtn.type = "button";
    remindBtn.className = "rhelper-edit-req-btn";
    remindBtn.textContent = "Напомнить";

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "rhelper-edit-req-btn rhelper-edit-req-btn-link";
    cancelBtn.textContent = "Отменить";

    statusLine.append(statusText, openEditorBtn, remindBtn, cancelBtn);

    const errorEl = document.createElement("div");
    errorEl.className = "rhelper-edit-req-error";
    errorEl.hidden = true;

    controls.append(requestBtn, statusLine, errorEl);
    spanEl.insertAdjacentElement("afterend", controls);

    const view = {
      flagEl: messageEl.closest(".aui-flag"),
      messageEl,
      controls,
      requestBtn,
      statusLine,
      statusText,
      openEditorBtn,
      remindBtn,
      cancelBtn,
      errorEl,
    };

    requestBtn.addEventListener("click", () => sendRequest(false));
    remindBtn.addEventListener("click", () => sendRequest(true));
    cancelBtn.addEventListener("click", () => cancelRequest());
    openEditorBtn.addEventListener("click", openEditorNow);

    // Явное закрытие активного AUI-флага крестиком снимает запрос и уведомление
    const flagCloseBtn = messageEl.querySelector(".aui-close-button");
    if (flagCloseBtn) {
      flagCloseBtn.addEventListener("click", () => handleActiveFlagClose(view));
    }

    activeFlagView = view;
    ensureCooldownTimer();
    renderActiveFlag();
  }

  function scanForLimitFlags() {
    if (activeFlagView && !isActiveFlagAlive()) {
      detachFlagView();
    }

    document.querySelectorAll(LIMIT_REACHED_SELECTOR).forEach((spanEl) => {
      const flagEl = spanEl.closest(".aui-flag");
      const messageEl = spanEl.closest(".aui-message");
      if (!messageEl || !isFlagElementVisible(flagEl, messageEl)) return;

      if (activeFlagView && activeFlagView.messageEl === messageEl) return;

      if (activeFlagView && isActiveFlagAlive()) {
        // Дубликат 412-флага удаляем напрямую, не трогая активный запрос
        if (flagEl) flagEl.remove();
        else messageEl.remove();
        return;
      }

      mountLimitFlag(spanEl, messageEl);
    });
  }

  // ===== Сторона текущих редакторов (отслеживание #avatar-list + поллинг) =====

  let avatarListEl = null;
  let avatarObserver = null;
  let pollTimer = null;
  let pollInFlight = false;
  let consecutivePollErrors = 0;
  let failuresUiCleared = false;
  let emptyOsCleared = false;
  let bannerEl = null;
  let dismissedSnapshot = null;
  let notifiedTsByUser = new Map();
  let originalTitle = null;

  function countActiveEditors() {
    if (!avatarListEl || !avatarListEl.isConnected) return 0;
    const users = new Set();
    avatarListEl.querySelectorAll("li.avatar-item.active [data-username]").forEach((el) => {
      const u = el.getAttribute("data-username");
      if (u) users.add(u);
    });
    return users.size;
  }

  function formatAgo(ts) {
    const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (sec < 60) return "только что";
    const min = Math.floor(sec / 60);
    return `${min} мин назад`;
  }

  let activeTitlePrefix = null;

  function setTitlePrefix(prefix) {
    if (prefix) {
      if (originalTitle === null) {
        let base = document.title;
        if (base.startsWith(TITLE_PREFIX)) base = base.slice(TITLE_PREFIX.length);
        else if (base.startsWith(SLOT_FREE_TITLE_PREFIX)) base = base.slice(SLOT_FREE_TITLE_PREFIX.length);
        originalTitle = base;
      }
      activeTitlePrefix = prefix;
      document.title = prefix + originalTitle;
    } else if (originalTitle !== null) {
      if (activeTitlePrefix && document.title.startsWith(activeTitlePrefix)) {
        document.title = document.title.slice(activeTitlePrefix.length);
      }
      activeTitlePrefix = null;
      originalTitle = null;
    }
  }

  function setTitleAlert(active) {
    setTitlePrefix(active ? TITLE_PREFIX : null);
  }

  function removeBanner() {
    if (bannerEl) {
      bannerEl.remove();
      bannerEl = null;
    }
  }

  function dismissedStorageKey(pageId) {
    return `rhelper_edit_req_dismissed_${pageId}`;
  }

  function getDismissedSnapshot(pageId) {
    if (dismissedSnapshot) return dismissedSnapshot;
    if (!pageId) return null;
    try {
      const raw = sessionStorage.getItem(dismissedStorageKey(pageId));
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        dismissedSnapshot = parsed;
        return dismissedSnapshot;
      }
    } catch {}
    return null;
  }

  function setDismissedSnapshot(pageId, snapshot) {
    dismissedSnapshot = snapshot;
    if (!pageId) return;
    try {
      if (snapshot) sessionStorage.setItem(dismissedStorageKey(pageId), JSON.stringify(snapshot));
      else sessionStorage.removeItem(dismissedStorageKey(pageId));
    } catch {}
  }

  function isBannerDismissedFor(pageId, requesters) {
    if (!requesters || requesters.length === 0) return false;
    const snapshot = getDismissedSnapshot(pageId);
    if (!snapshot) return false;
    return requesters.every((r) => typeof snapshot[r.user] === "number" && snapshot[r.user] >= r.ts);
  }

  function renderBanner(requesters, pageId) {
    if (isBannerDismissedFor(pageId, requesters)) {
      removeBanner();
      return;
    }

    if (!bannerEl) {
      bannerEl = document.createElement("div");
      bannerEl.className = "rhelper-edit-req-banner";
      R.applyThemeToElement(bannerEl);
      document.body.appendChild(bannerEl);
    }

    const namesHtml = requesters
      .map((r) => `<strong>${escapeHtml(r.fullName)}</strong> <span class="rhelper-edit-req-age">(${formatAgo(r.ts)})</span>`)
      .join(", ");

    const titleText = requesters.length === 1
      ? "Коллега запрашивает вход на редактирование"
      : `Коллеги (${requesters.length}) запрашивают вход на редактирование`;

    bannerEl.innerHTML =
      `<div class="rhelper-edit-req-banner-body">` +
        `<div class="rhelper-edit-req-banner-title">${titleText}</div>` +
        `<div class="rhelper-edit-req-banner-text">${namesHtml} — освободите слот, если уже закончили.</div>` +
      `</div>` +
      `<button type="button" class="rhelper-edit-req-banner-close">Скрыть</button>`;

    const closeBtn = bannerEl.querySelector(".rhelper-edit-req-banner-close");
    if (closeBtn) {
      closeBtn.addEventListener("click", () => {
        const snapshot = {};
        for (const r of requesters) {
          snapshot[r.user] = r.ts;
        }
        setDismissedSnapshot(pageId, snapshot);
        removeBanner();
      });
    }
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function clearNotificationsAndUi(
    pageId,
    { resetDismissed = false, forgetNotified = true, forceClearOs = false, onlySenderTab = false } = {}
  ) {
    removeBanner();
    setTitleAlert(false);
    if (resetDismissed && pageId) {
      setDismissedSnapshot(pageId, null);
    }
    const hadNotified = notifiedTsByUser.size > 0;
    if (forgetNotified && hadNotified) {
      notifiedTsByUser.clear();
    }
    if (pageId && (hadNotified || forceClearOs)) {
      const msg = { action: "clearEditRequestNotification", pageId };
      if (onlySenderTab) msg.onlySenderTab = true;
      R.sendMessage(msg).catch(() => {});
    }
  }

  async function pollEditRequests() {
    if (pollInFlight) return;
    const ctx = getPageContext();
    if (!ctx.pageId || !ctx.remoteUser) return;

    pollInFlight = true;
    try {
      const { active, staleKeys } = await fetchEditRequests(ctx.pageId, ctx.remoteUser);
      consecutivePollErrors = 0;
      failuresUiCleared = false;

      // Подчищаем протухшие ключи (не более 2 за цикл, в фоне)
      for (const staleKey of staleKeys.slice(0, 2)) {
        deleteProperty(ctx.pageId, staleKey);
      }

      // Пока шёл запрос, поллинг мог остановиться
      if (!pollTimer) return;

      if (active.length === 0) {
        const shouldForceClear = !emptyOsCleared;
        emptyOsCleared = true;
        clearNotificationsAndUi(ctx.pageId, { resetDismissed: true, forceClearOs: shouldForceClear });
        return;
      }

      emptyOsCleared = false;

      let hasNewOrRefreshed = false;
      for (const req of active) {
        const prevTs = notifiedTsByUser.get(req.user);
        if (!prevTs || req.ts > prevTs) {
          hasNewOrRefreshed = true;
          notifiedTsByUser.set(req.user, req.ts);
        }
      }
      // Удаляем из карты тех, кто отменил запрос
      const activeUsersSet = new Set(active.map((r) => r.user));
      for (const user of notifiedTsByUser.keys()) {
        if (!activeUsersSet.has(user)) notifiedTsByUser.delete(user);
      }

      if (hasNewOrRefreshed) {
        R.sendMessage({
          action: "showEditRequestNotification",
          pageId: ctx.pageId,
          pageTitle: ctx.pageTitle,
          requesters: active,
        }).catch(() => {});
      }

      setTitleAlert(true);
      renderBanner(active, ctx.pageId);
    } catch {
      if (pollTimer) {
        consecutivePollErrors++;
        if (consecutivePollErrors >= MAX_POLL_FAILURES && !failuresUiCleared) {
          failuresUiCleared = true;
          clearNotificationsAndUi(ctx.pageId, {
            resetDismissed: false,
            forgetNotified: false,
            forceClearOs: true,
          });
        }
      }
    } finally {
      pollInFlight = false;
    }
  }

  function startPolling() {
    if (pollTimer) return;
    consecutivePollErrors = 0;
    failuresUiCleared = false;
    emptyOsCleared = false;
    pollTimer = setInterval(pollEditRequests, POLL_INTERVAL_MS);
    pollEditRequests();
  }

  function stopPolling({ onlySenderTab = false } = {}) {
    if (!pollTimer) return;
    clearInterval(pollTimer);
    pollTimer = null;
    const ctx = getPageContext();
    clearNotificationsAndUi(ctx.pageId, {
      resetDismissed: false,
      forgetNotified: false,
      forceClearOs: true,
      onlySenderTab,
    });
  }

  function checkEditorCapacity() {
    const ctx = getPageContext();
    const count = countActiveEditors();
    if (count >= ctx.maxEditors) {
      startPolling();
    } else {
      stopPolling();
    }
  }

  function cleanupOwnRequestOnEditorEnter() {
    const ctx = getPageContext();
    if (!ctx.pageId || !ctx.remoteUser) return;
    requestEpoch++;
    reqState = "idle";
    reqBusy = false;
    reqError = null;
    clearSlotFreeState(ctx.pageId);
    closeActiveFlag();

    // Закрываем оставшиеся AUI-флаги 412 (при quick-edit страница не перезагружается)
    document.querySelectorAll(".rhelper-edit-req-controls").forEach((ctrl) => {
      const flag = ctrl.closest(".aui-flag");
      if (flag) flag.remove();
      else ctrl.remove();
    });

    let hadMarker = myRequestActive;
    try {
      if (sessionStorage.getItem(sessionMarkerKey(ctx.pageId))) {
        hadMarker = true;
        sessionStorage.removeItem(sessionMarkerKey(ctx.pageId));
      }
    } catch {}
    if (hadMarker) {
      myRequestActive = false;
      deleteProperty(ctx.pageId, buildPropKey(ctx.remoteUser));
    }
  }

  function bindAvatarList(el) {
    if (avatarListEl === el) return;
    unbindAvatarList();
    avatarListEl = el;
    cleanupOwnRequestOnEditorEnter();

    avatarObserver = new MutationObserver(checkEditorCapacity);
    avatarObserver.observe(avatarListEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class"],
    });
    checkEditorCapacity();
  }

  function unbindAvatarList() {
    if (avatarObserver) {
      avatarObserver.disconnect();
      avatarObserver = null;
    }
    avatarListEl = null;
    stopPolling({ onlySenderTab: true });
  }

  function syncEditorAttachment() {
    const el = document.getElementById("avatar-list");
    if (el) {
      bindAvatarList(el);
    } else if (avatarListEl) {
      unbindAvatarList();
    }
  }

  // ===== Инициализация и очистка при уходе со страницы =====

  let bodyScanTimer = null;
  const bodyObserver = new MutationObserver(() => {
    if (bodyScanTimer) return;
    bodyScanTimer = setTimeout(() => {
      bodyScanTimer = null;
      scanForLimitFlags();
      syncEditorAttachment();
    }, 150);
  });

  if (document.body) {
    bodyObserver.observe(document.body, { childList: true, subtree: true });
    scanForLimitFlags();
    syncEditorAttachment();
  }

  window.addEventListener("pagehide", () => {
    requestEpoch++;
    const ctx = getPageContext();
    clearSlotFreeState(ctx.pageId);
    if (myRequestActive && ctx.pageId && ctx.remoteUser) {
      deleteProperty(ctx.pageId, buildPropKey(ctx.remoteUser), { keepalive: true, timeoutMs: 0 });
      myRequestActive = false;
      try { sessionStorage.removeItem(sessionMarkerKey(ctx.pageId)); } catch {}
    }
    if (notifiedTsByUser.size > 0 && ctx.pageId) {
      R.sendMessage({
        action: "clearEditRequestNotification",
        pageId: ctx.pageId,
        onlySenderTab: true,
      }).catch(() => {});
    }
  });
})();
