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

  function getSavedCooldownTs(pageId) {
    try {
      const raw = Number(localStorage.getItem(cooldownStorageKey(pageId)));
      return Number.isFinite(raw) ? raw : 0;
    } catch {
      return 0;
    }
  }

  function saveCooldownTs(pageId, ts) {
    lastSentTs = ts;
    try {
      localStorage.setItem(cooldownStorageKey(pageId), String(ts));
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

  async function upsertMyRequest(ctx) {
    const key = buildPropKey(ctx.remoteUser);
    const baseUrl = `/rest/api/content/${encodeURIComponent(ctx.pageId)}/property`;
    const keyUrl = `${baseUrl}/${encodeURIComponent(key)}`;
    const payload = {
      user: ctx.remoteUser,
      fullName: ctx.fullName,
      ts: Date.now(),
    };

    const getRes = await fetch(keyUrl, { credentials: "include" });
    if (getRes.ok) {
      const existing = await getRes.json();
      const nextVersion = (existing && existing.version && existing.version.number ? existing.version.number : 1) + 1;
      const putRes = await fetch(keyUrl, {
        method: "PUT",
        credentials: "include",
        headers: API_HEADERS,
        body: JSON.stringify({
          key,
          value: payload,
          version: { number: nextVersion },
        }),
      });
      if (!putRes.ok) throw new Error(`HTTP ${putRes.status}`);
      return payload;
    }

    if (getRes.status === 404) {
      const postRes = await fetch(baseUrl, {
        method: "POST",
        credentials: "include",
        headers: API_HEADERS,
        body: JSON.stringify({ key, value: payload }),
      });
      if (!postRes.ok) throw new Error(`HTTP ${postRes.status}`);
      return payload;
    }

    throw new Error(`HTTP ${getRes.status}`);
  }

  async function deleteProperty(pageId, key, { keepalive = false } = {}) {
    const url = `/rest/api/content/${encodeURIComponent(pageId)}/property/${encodeURIComponent(key)}`;
    try {
      await fetch(url, {
        method: "DELETE",
        credentials: "include",
        headers: { "X-Atlassian-Token": "no-check" },
        keepalive,
      });
    } catch {
      // игнорируем сетевые ошибки при очистке
    }
  }

  async function fetchEditRequests(pageId, currentUser) {
    const url = `/rest/api/content/${encodeURIComponent(pageId)}/property?limit=50`;
    const res = await fetch(url, { credentials: "include" });
    if (!res.ok) return { active: [], staleKeys: [] };
    const data = await res.json();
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
  let lastSentTs = 0;
  let slotPollTimer = null;
  let slotPollInFlight = false;
  let slotFreeNotified = false;

  function stopSlotPolling() {
    if (slotPollTimer) {
      clearInterval(slotPollTimer);
      slotPollTimer = null;
    }
    slotPollInFlight = false;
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

  function enhanceLimitFlag(spanEl) {
    const messageEl = spanEl.closest(".aui-message");
    if (!messageEl || messageEl.querySelector(".rhelper-edit-req-controls")) return;

    const ctx = getPageContext();
    if (!ctx.pageId || !ctx.remoteUser) return;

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

    let cooldownTimer = null;

    function stopCooldown() {
      if (cooldownTimer) {
        clearInterval(cooldownTimer);
        cooldownTimer = null;
      }
    }

    function startCooldown(targetBtn, baseLabel) {
      stopCooldown();
      const tick = () => {
        const currentPageId = getPageContext().pageId;
        const ts = Math.max(lastSentTs, currentPageId ? getSavedCooldownTs(currentPageId) : 0);
        const left = Math.ceil((ts + REMIND_COOLDOWN_MS - Date.now()) / 1000);
        if (left <= 0) {
          stopCooldown();
          targetBtn.disabled = false;
          targetBtn.textContent = baseLabel;
        } else {
          targetBtn.disabled = true;
          targetBtn.textContent = `${baseLabel} (${formatCooldown(left)})`;
        }
      };
      tick();
      cooldownTimer = setInterval(tick, 1000);
    }

    function applyInitialCooldown() {
      const ts = Math.max(lastSentTs, getSavedCooldownTs(ctx.pageId));
      const left = Math.ceil((ts + REMIND_COOLDOWN_MS - Date.now()) / 1000);
      if (left > 0) {
        startCooldown(requestBtn, "Запросить вход на редактирование");
      }
    }

    async function checkSlotAvailable() {
      if (slotPollInFlight || !myRequestActive) return;
      const currentCtx = getPageContext();
      if (!currentCtx.pageId) return;

      // Прекращаем опрос, если вышло время жизни запроса
      if (Date.now() - lastSentTs > REQUEST_TTL_MS) {
        stopSlotPolling();
        statusText.textContent = "Время ожидания истекло — нажмите «Напомнить», чтобы продолжить";
        return;
      }

      slotPollInFlight = true;
      try {
        const res = await fetch(
          `/rest/tinymce/1/content/${encodeURIComponent(currentCtx.pageId)}.json?_=${Date.now()}`,
          { credentials: "include" }
        );
        if (!myRequestActive || !slotPollTimer) return;
        if (res.ok) {
          // Слот освободился — останавливаем опрос и снимаем свой запрос с редакторов
          stopSlotPolling();
          stopCooldown();
          myRequestActive = false;
          try { sessionStorage.removeItem(sessionMarkerKey(currentCtx.pageId)); } catch {}
          deleteProperty(currentCtx.pageId, buildPropKey(currentCtx.remoteUser));

          statusText.textContent = "Слот освободился! Можно заходить";
          remindBtn.hidden = true;
          cancelBtn.hidden = true;
          openEditorBtn.hidden = false;

          slotFreeNotified = true;
          setTitlePrefix(SLOT_FREE_TITLE_PREFIX);
          R.sendMessage({
            action: "showSlotFreeNotification",
            pageId: currentCtx.pageId,
            pageTitle: currentCtx.pageTitle,
          }).catch(() => {});
        }
      } catch {
        // сетевую ошибку игнорируем, попробуем на следующем тике
      } finally {
        slotPollInFlight = false;
      }
    }

    function startSlotPolling() {
      stopSlotPolling();
      slotPollTimer = setInterval(checkSlotAvailable, SLOT_POLL_INTERVAL_MS);
    }

    async function sendRequest(isRemind) {
      errorEl.hidden = true;
      requestBtn.disabled = true;
      remindBtn.disabled = true;
      try {
        const currentCtx = getPageContext();
        clearSlotFreeState(currentCtx.pageId);
        await upsertMyRequest(currentCtx);
        myRequestActive = true;
        saveCooldownTs(currentCtx.pageId, Date.now());
        try { sessionStorage.setItem(sessionMarkerKey(currentCtx.pageId), "1"); } catch {}

        requestBtn.hidden = true;
        statusLine.hidden = false;
        openEditorBtn.hidden = true;
        remindBtn.hidden = false;
        cancelBtn.hidden = false;
        statusText.textContent = isRemind
          ? "Напоминание отправлено · Ждём свободный слот…"
          : "Запрос отправлен · Ждём свободный слот…";
        startCooldown(remindBtn, "Напомнить");
        startSlotPolling();
      } catch (err) {
        errorEl.textContent = `Не удалось отправить запрос (${err.message})`;
        errorEl.hidden = false;
        requestBtn.disabled = false;
        remindBtn.disabled = false;
      }
    }

    async function cancelRequest() {
      cancelBtn.disabled = true;
      stopSlotPolling();
      stopCooldown();
      const currentCtx = getPageContext();
      clearSlotFreeState(currentCtx.pageId);
      await deleteProperty(currentCtx.pageId, buildPropKey(currentCtx.remoteUser));
      myRequestActive = false;
      try { sessionStorage.removeItem(sessionMarkerKey(currentCtx.pageId)); } catch {}
      cancelBtn.disabled = false;
      statusLine.hidden = true;
      requestBtn.hidden = false;
      requestBtn.disabled = false;
      requestBtn.textContent = "Запросить вход на редактирование";
      applyInitialCooldown();
    }

    function closeFlag() {
      const closeBtn = messageEl.querySelector(".aui-close-button");
      if (closeBtn) {
        closeBtn.click();
      } else {
        const flag = messageEl.closest(".aui-flag");
        if (flag) flag.remove();
      }
    }

    function openEditorNow() {
      const currentCtx = getPageContext();
      clearSlotFreeState(currentCtx.pageId);
      closeFlag();
      const editLink = document.getElementById("editPageLink");
      if (editLink) {
        editLink.click();
      } else if (currentCtx.pageId) {
        location.href = `/pages/editpage.action?pageId=${encodeURIComponent(currentCtx.pageId)}`;
      }
    }

    requestBtn.addEventListener("click", () => sendRequest(false));
    remindBtn.addEventListener("click", () => sendRequest(true));
    cancelBtn.addEventListener("click", cancelRequest);
    openEditorBtn.addEventListener("click", openEditorNow);

    // Если кулдаун ещё не истёк (после закрытия флага, отмены или F5) — блокируем кнопку с таймером
    applyInitialCooldown();

    // Если пользователь закрыл сам AUI-флаг крестиком — снимаем запрос и уведомление
    const flagCloseBtn = messageEl.querySelector(".aui-close-button");
    if (flagCloseBtn) {
      flagCloseBtn.addEventListener("click", () => {
        if (myRequestActive) {
          cancelRequest();
        } else {
          clearSlotFreeState(getPageContext().pageId);
        }
      });
    }
  }

  function scanForLimitFlags() {
    document.querySelectorAll(LIMIT_REACHED_SELECTOR).forEach(enhanceLimitFlag);
  }

  // ===== Сторона текущих редакторов (отслеживание #avatar-list + поллинг) =====

  let avatarListEl = null;
  let avatarObserver = null;
  let pollTimer = null;
  let pollInFlight = false;
  let bannerEl = null;
  let dismissedSignature = null;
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

  function getDismissedSignature(pageId) {
    if (dismissedSignature) return dismissedSignature;
    try {
      return sessionStorage.getItem(dismissedStorageKey(pageId));
    } catch {
      return null;
    }
  }

  function setDismissedSignature(pageId, sig) {
    dismissedSignature = sig;
    try {
      if (sig) sessionStorage.setItem(dismissedStorageKey(pageId), sig);
      else sessionStorage.removeItem(dismissedStorageKey(pageId));
    } catch {}
  }

  function renderBanner(requesters, signature, pageId) {
    if (getDismissedSignature(pageId) === signature) {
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
        setDismissedSignature(pageId, signature);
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

  function clearNotificationsAndUi(pageId, { resetDismissed = false } = {}) {
    removeBanner();
    setTitleAlert(false);
    if (resetDismissed && pageId) {
      setDismissedSignature(pageId, null);
    }
    if (notifiedTsByUser.size > 0 && pageId) {
      R.sendMessage({ action: "clearEditRequestNotification", pageId }).catch(() => {});
    }
  }

  async function pollEditRequests() {
    if (pollInFlight) return;
    const ctx = getPageContext();
    if (!ctx.pageId || !ctx.remoteUser) return;

    pollInFlight = true;
    try {
      const { active, staleKeys } = await fetchEditRequests(ctx.pageId, ctx.remoteUser);

      // Подчищаем протухшие ключи (не более 2 за цикл, в фоне)
      for (const staleKey of staleKeys.slice(0, 2)) {
        deleteProperty(ctx.pageId, staleKey);
      }

      // Пока шёл запрос, поллинг мог остановиться
      if (!pollTimer) return;

      if (active.length === 0) {
        notifiedTsByUser.clear();
        clearNotificationsAndUi(ctx.pageId, { resetDismissed: true });
        return;
      }

      const signature = active.map((r) => `${r.user}:${r.ts}`).join("|");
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
        if (getDismissedSignature(ctx.pageId) !== signature) {
          setDismissedSignature(ctx.pageId, null);
        }
        R.sendMessage({
          action: "showEditRequestNotification",
          pageId: ctx.pageId,
          pageTitle: ctx.pageTitle,
          requesters: active,
        }).catch(() => {});
      }

      setTitleAlert(true);
      renderBanner(active, signature, ctx.pageId);
    } finally {
      pollInFlight = false;
    }
  }

  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(pollEditRequests, POLL_INTERVAL_MS);
    pollEditRequests();
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    const ctx = getPageContext();
    clearNotificationsAndUi(ctx.pageId);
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
    clearSlotFreeState(ctx.pageId);

    // Закрываем оставшийся AUI-флаг 412 (при quick-edit страница не перезагружается)
    document.querySelectorAll(".rhelper-edit-req-controls").forEach((ctrl) => {
      const msg = ctrl.closest(".aui-message");
      const closeBtn = msg && msg.querySelector(".aui-close-button");
      if (closeBtn) closeBtn.click();
      else {
        const flag = ctrl.closest(".aui-flag");
        if (flag) flag.remove();
      }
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
    stopPolling();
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
    const ctx = getPageContext();
    clearSlotFreeState(ctx.pageId);
    if (myRequestActive && ctx.pageId && ctx.remoteUser) {
      deleteProperty(ctx.pageId, buildPropKey(ctx.remoteUser), { keepalive: true });
      myRequestActive = false;
      try { sessionStorage.removeItem(sessionMarkerKey(ctx.pageId)); } catch {}
    }
    if (notifiedTsByUser.size > 0 && ctx.pageId) {
      R.sendMessage({ action: "clearEditRequestNotification", pageId: ctx.pageId }).catch(() => {});
    }
  });
})();
