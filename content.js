(async () => {
  "use strict";

  const settingsData = await chrome.storage.local.get("settings");
  if (!settingsData.settings || !settingsData.settings.jiraUrl || !settingsData.settings.confluenceUrl) return;

  const R = window.RHelper;
  const JIRA_BASE = settingsData.settings.jiraUrl;
  const PROJECT_KEY = settingsData.settings.projectKey
    || (settingsData.settings.testCasePrefix || "").replace(/-T$/, "");
  if (!PROJECT_KEY) return;
  const TEST_CASE_PREFIX = PROJECT_KEY + "-T";
  const TEST_RUN_PREFIX = PROJECT_KEY + "-C";
  const DEFAULT_ACTUALIZATION_ROOT_ID = "488384555";
  const ACTUALIZATION_ROOT_IDS = (() => {
    const ids = String(settingsData.settings.actualizationPageIds || "")
      .split(/[,;\s]+/)
      .map((s) => s.trim())
      .filter((s) => /^\d+$/.test(s));
    return new Set(ids.length > 0 ? ids : [DEFAULT_ACTUALIZATION_ROOT_ID]);
  })();
  const HISTORY_LIMIT = 20;

  let currentTooltip = null;
  let hoverTimeout = null;
  let tooltipRequestId = 0;
  let currentPopup = null;
  let currentColorPalette = null;
  let currentPaletteCell = null;
  let currentHighlightedCell = null;
  let highlightOverlay = null;
  let currentUserName = null;

  // Состояние плавающей панели «Мои в разборе» (сама панель — в конце файла).
  // Объявлено здесь, потому что attachIframe() дёргает scheduleDockUpdate() ещё
  // на синхронном проходе скрипта — объявления ниже попали бы в TDZ.
  const DOCK_STATE_KEY = "dockState"; // тот же ключ объявлен в popup.js — менять парой
  const DOCK_UPDATE_DELAY = 300;
  const DOCK_DEFAULT_TOP = 92;    // ниже плавающей шапки Confluence
  const DOCK_MARGIN = 16;
  const DOCK_HEAD_KEEP = 80;      // столько пикселей панели держим видимыми у нижнего края
  const DOCK_COLUMNS = 4;         // максимум номеров в ряду
  // Таблицы появляются не сразу: в режиме просмотра — вскоре после document_idle,
  // в редакторе — только когда прогрузится и отрисуется iframe
  const DOCK_RETRY_DELAYS = [1500, 3000, 6000, 10000, 15000];
  // Сколько ячеек можно держать в разборе, не получая напоминания
  const IN_PROGRESS_LIMIT = 3;
  const LIMIT_TOAST_TIMEOUT = 8000;
  const TAKEOVER_TOAST_TIMEOUT = 20000;
  const TAKEOVER_TOAST_MAX = 3;

  let dockEl = null;
  let dockUpdateTimeout = null;
  // Сколько ячеек было в разборе на прошлом пересчёте; null — считаем впервые.
  // Первый пересчёт только запоминает число: иначе открытие страницы с уже накопленным
  // разбором каждый раз встречало бы напоминанием
  let lastCount = null;
  let limitToastEl = null;
  let limitToastTimeout = null;
  let authToastEl = null;
  let authToastTimeout = null;
  // Активные тосты перезахвата: cell → { el, timeout, hovered, originalSnapshot, appliedSnapshot, startTimer }
  const takeoverToasts = new Map();
  // Пока состояние не прочитано из storage, панель не строим: иначе скрытая
  // крестиком панель успела бы мелькнуть на ранних пересчётах
  let dockStateLoaded = false;
  // top/left — null, пока панель не перетаскивали: тогда она сама встаёт в правый верхний угол
  let dockState = { hidden: false, collapsed: false, top: null, left: null };

  // ===== Table cell detection =====

  function getCellColumnIndex(cell) {
    let idx = 0;
    let prev = cell.previousElementSibling;
    while (prev) {
      idx += prev.colSpan || 1;
      prev = prev.previousElementSibling;
    }
    return idx;
  }

  function getColumnHeader(cell) {
    const table = cell.closest("table");
    if (!table) return null;

    const colIdx = getCellColumnIndex(cell);
    const headerRow = table.querySelector("tr");
    if (!headerRow) return null;

    let currentIdx = 0;
    for (const th of headerRow.children) {
      const span = th.colSpan || 1;
      if (colIdx >= currentIdx && colIdx < currentIdx + span) {
        return th.textContent.trim();
      }
      currentIdx += span;
    }
    return null;
  }

  function extractTestRunKey(headerText) {
    if (!headerText) return null;
    const match = headerText.match(/^C(\d+)$/);
    return match ? TEST_RUN_PREFIX + match[1] : null;
  }

  function extractTestCaseNumber(cellText) {
    const trimmed = cellText.trim();
    if (/^\d+$/.test(trimmed)) return trimmed;
    return null;
  }

  function isTestCaseCell(cell) {
    if (cell.tagName !== "TD" && cell.tagName !== "TH") return false;
    const text = cell.textContent.trim();
    const num = extractTestCaseNumber(text);
    if (!num) return false;
    const header = getColumnHeader(cell);
    const runKey = extractTestRunKey(header);
    return !!runKey;
  }

  function getKeysFromCell(cell) {
    const text = cell.textContent.trim();
    const num = extractTestCaseNumber(text);
    if (!num) return null;
    const header = getColumnHeader(cell);
    const testRunKey = extractTestRunKey(header);
    if (!testRunKey) return null;
    return {
      testCaseKey: TEST_CASE_PREFIX + num,
      testRunKey,
    };
  }

  // ===== "Актуализация" page & table detection =====

  function getMetaContent(name) {
    const el = document.querySelector(`meta[name="${name}"]`);
    return el ? (el.getAttribute("content") || "").trim() : "";
  }

  // Страница относится к разделу актуализации, если её родитель (ajs-parent-page-id)
  // или любой предок в хлебных крошках (#breadcrumbs) входит в ACTUALIZATION_ROOT_IDS.
  // Оба источника присутствуют в главном document и в просмотре, и в редакторе
  // (resumedraft.action). Саму головную страницу исключаем: в редакторе последняя
  // крошка указывает на текущую страницу.
  function isActualizationPage() {
    const pageId = getMetaContent("ajs-page-id");
    if (!pageId || ACTUALIZATION_ROOT_IDS.has(pageId)) return false;

    const parentId = getMetaContent("ajs-parent-page-id");
    if (parentId && ACTUALIZATION_ROOT_IDS.has(parentId)) return true;

    for (const a of document.querySelectorAll('#breadcrumbs a[href*="pageId="]')) {
      const m = /[?&]pageId=(\d+)(?:[&#]|$)/.exec(a.getAttribute("href") || "");
      if (m && ACTUALIZATION_ROOT_IDS.has(m[1])) return true;
    }
    return false;
  }

  const testCasePrefixRe = new RegExp("^" + TEST_CASE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\d+$");

  function isTestCaseKeyCell(cell) {
    if (cell.tagName !== "TD" && cell.tagName !== "TH") return false;
    if ((cell.colSpan || 1) > 1) return false;
    return testCasePrefixRe.test(cell.textContent.trim());
  }

  function detectCell(cell) {
    if (!cell || (cell.tagName !== "TD" && cell.tagName !== "TH")) return null;
    const keys = getKeysFromCell(cell);
    if (keys) return { type: "testRun", ...keys };
    if (isTestCaseKeyCell(cell)) return { type: "testCase", testCaseKey: cell.textContent.trim() };
    return null;
  }

  const RHELPER_UI_SELECTOR = ".rhelper-tooltip, .rhelper-dock, .rhelper-overlay, .rhelper-lightbox, .rhelper-color-palette, .rhelper-toast-stack";

  function detectTestCaseLink(target) {
    const link = target && target.closest ? target.closest("a[href]") : null;
    if (!link) return null;
    if (link.closest(RHELPER_UI_SELECTOR)) return null;
    const text = link.textContent.trim();
    if (!testCasePrefixRe.test(text)) return null;
    return { el: link, testCaseKey: text };
  }

  // Активное поведение в редакторе (перехват клика + палитра покраски) для ячеек BT-T…
  // включается только на страницах раздела актуализации, чтобы не мешать редактировать
  // обычные таблицы (например, требования) в других пространствах. Тултип работает везде.
  function canPaintDetectedCell(detected) {
    if (!detected) return false;
    if (detected.type === "testRun") return true;
    return detected.type === "testCase" && isActualizationPage();
  }

  // ===== Communication with background =====

  async function ensureCurrentUser() {
    if (currentUserName) return currentUserName;
    const resp = await R.sendMessage({ action: "getCurrentUser" });
    if (resp && !resp.error && resp.name) {
      currentUserName = resp.name;
    }
    return currentUserName;
  }

  function ensureHighlightOverlay() {
    if (highlightOverlay) return highlightOverlay;
    const el = document.createElement("div");
    el.className = "rhelper-highlight-overlay";
    el.setAttribute("data-mce-bogus", "all");
    el.style.display = "none";
    document.body.appendChild(el);
    highlightOverlay = el;
    return el;
  }

  function positionHighlightOverlay(cell) {
    const overlay = ensureHighlightOverlay();
    const rect = cell.getBoundingClientRect();
    let left = rect.left;
    let top = rect.top;

    const ownerDoc = cell.ownerDocument;
    if (ownerDoc !== document) {
      const iframe = findIframeFor(ownerDoc);
      if (iframe) {
        const iframeRect = iframe.getBoundingClientRect();
        left += iframeRect.left;
        top += iframeRect.top;
      }
    }

    overlay.style.left = (left + window.scrollX) + "px";
    overlay.style.top = (top + window.scrollY) + "px";
    overlay.style.width = rect.width + "px";
    overlay.style.height = rect.height + "px";
    overlay.style.display = "block";
  }

  function clearCellHighlight() {
    if (highlightOverlay) {
      highlightOverlay.style.display = "none";
    }
    currentHighlightedCell = null;
  }

  // ===== Tooltip =====

  function removeTooltip() {
    tooltipRequestId++;
    if (currentTooltip) {
      currentTooltip.remove();
      currentTooltip = null;
    }
    if (hoverTimeout) {
      clearTimeout(hoverTimeout);
      hoverTimeout = null;
    }
  }

  // Прямоугольник ячейки в координатах окна верхнего документа (ячейка может быть в iframe редактора)
  function getCellViewportRect(cell) {
    const rect = cell.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    const ownerDoc = cell.ownerDocument;
    if (ownerDoc !== document) {
      const iframe = findIframeFor(ownerDoc);
      if (iframe) {
        const iframeRect = iframe.getBoundingClientRect();
        dx = iframeRect.left;
        dy = iframeRect.top;
      }
    }
    return {
      left: rect.left + dx, right: rect.right + dx,
      top: rect.top + dy, bottom: rect.bottom + dy,
    };
  }

  function mountTooltip(tooltip, cell) {
    // Ячейку меряем до вставки подсказки — placeTooltip() вставит её сам (см. там почему)
    R.placeTooltip(tooltip, getCellViewportRect(cell));
    currentTooltip = tooltip;

    tooltip.addEventListener("mouseenter", () => {
      if (hoverTimeout) { clearTimeout(hoverTimeout); hoverTimeout = null; }
    });
    tooltip.addEventListener("mouseleave", () => {
      removeTooltip();
    });
  }

  // Единая оценка текущего состояния покраски ячейки относительно rhh-истории:
  //   painter            — актуальный автор R-Helper (null, если заливка снята или изменена штатной палитрой);
  //   currentSlot        — текущий цвет ячейки (hex без «#» или «000000» без заливки);
  //   history            — записи rhh-* по возрастанию ts;
  //   lastEntry          — последняя запись rhh-* или null;
  //   lastMatchesCurrent — описывает ли lastEntry текущее состояние ячейки.
  function getCellPaintState(cell) {
    const history = getPaintHistory(cell);
    const lastEntry = history.length > 0 ? history[history.length - 1] : null;
    const rawColour = (cell.getAttribute("data-highlight-colour") || "").replace(/^#/, "").toLowerCase();
    const currentSlot = rawColour || "000000";
    const painter = getEffectivePainter(cell);
    const lastMatchesCurrent = !!lastEntry && (
      currentSlot === "000000"
        ? lastEntry.color === "000000"
        : (painter !== null && lastEntry.color === currentSlot && lastEntry.user === painter)
    );
    return { painter, currentSlot, history, lastEntry, lastMatchesCurrent };
  }

  function buildCellPainterBadge(cell) {
    const { painter, history, lastEntry, lastMatchesCurrent } = getCellPaintState(cell);
    if (!painter && history.length === 0) return null;

    const span = document.createElement("span");
    span.className = "rhelper-tooltip-painter rhelper-tooltip-painter-clickable"
      + (!painter ? " rhelper-tooltip-painter-muted" : "");
    span.textContent = painter || "История";

    const currentTs = (painter && lastMatchesCurrent && lastEntry) ? lastEntry.ts : 0;
    span.title = currentTs
      ? "Покрашено: " + formatPaintTs(currentTs) + " · Нажмите для просмотра истории покраски"
      : "Нажмите для просмотра истории покраски";
    span.addEventListener("click", (ev) => {
      ev.stopPropagation();
      showPaintHistoryPopup(cell);
    });
    return span;
  }

  function showTooltip(cell, e) {
    removeTooltip();

    const keys = getKeysFromCell(cell);
    if (!keys) return;

    const requestId = ++tooltipRequestId;

    R.sendMessage({
      action: "getTestResult",
      testRunKey: keys.testRunKey,
      testCaseKey: keys.testCaseKey,
      includeAttachments: false,
    }).then((resp) => {
      if (requestId !== tooltipRequestId) return;

      const tooltip = R.buildTooltipContent(resp, {
        onMore: () => showPopup(cell),
        painterBadge: buildCellPainterBadge(cell),
        projectKey: PROJECT_KEY,
        testCaseKey: keys.testCaseKey,
      });

      mountTooltip(tooltip, cell);
    });
  }

  // ===== Popup =====

  function removePopup() {
    if (currentPopup) {
      currentPopup.remove();
      currentPopup = null;
    }
  }

  function showPopup(cell) {
    removePopup();
    removeTooltip();
    clearCellHighlight();

    const keys = getKeysFromCell(cell);
    if (!keys) return;

    // Build Confluence-specific header
    const titleSpan = document.createElement("span");
    titleSpan.className = "rhelper-popup-title";
    titleSpan.appendChild(document.createTextNode("Тест-кейс: "));
    const tcLink = document.createElement("a");
    tcLink.href = JIRA_BASE + "/secure/Tests.jspa#/testCase/" + keys.testCaseKey;
    tcLink.target = "_blank";
    tcLink.rel = "noopener";
    tcLink.textContent = keys.testCaseKey;
    titleSpan.appendChild(tcLink);
    titleSpan.appendChild(document.createTextNode(" / Прогон: "));
    const trLink = document.createElement("a");
    trLink.href = JIRA_BASE + "/secure/Tests.jspa#/testPlayer/" + keys.testRunKey;
    trLink.target = "_blank";
    trLink.rel = "noopener";
    trLink.textContent = keys.testRunKey;
    titleSpan.appendChild(trLink);
    titleSpan.appendChild(document.createTextNode(" / "));
    const allRunsLink = document.createElement("a");
    allRunsLink.href = JIRA_BASE + "/secure/Tests.jspa?rhelper_tab=TEST_RESULTS#/testCase/" + keys.testCaseKey;
    allRunsLink.target = "_blank";
    allRunsLink.rel = "noopener";
    allRunsLink.textContent = "Все запуски теста";
    titleSpan.appendChild(allRunsLink);

    const titleBlock = document.createElement("div");
    titleBlock.className = "rhelper-popup-title-block";
    titleBlock.appendChild(titleSpan);
    const subtitleDiv = document.createElement("div");
    subtitleDiv.className = "rhelper-popup-subtitle";
    titleBlock.appendChild(subtitleDiv);
    // Клик по названию тест-кейса копирует его. Текст строки не подменяем на
    // «Скопировано!»: длинное название занимает несколько строк, и шапка прыгала бы по высоте.
    let copiedTimer = null;
    subtitleDiv.addEventListener("click", () => {
      const name = subtitleDiv.textContent;
      if (!name) return;
      navigator.clipboard.writeText(name).then(() => {
        subtitleDiv.classList.add("rhelper-popup-subtitle-copied");
        clearTimeout(copiedTimer);
        copiedTimer = setTimeout(() => {
          subtitleDiv.classList.remove("rhelper-popup-subtitle-copied");
        }, 1000);
      });
    });
    const packageDiv = document.createElement("div");
    packageDiv.className = "rhelper-popup-package";
    titleBlock.appendChild(packageDiv);

    const { overlay, body, setRemovePopup } = R.createPopupShell(titleBlock);

    document.body.appendChild(overlay);
    currentPopup = overlay;
    setRemovePopup(removePopup);

    R.sendMessage({
      action: "getTestCaseInfo",
      testCaseKey: keys.testCaseKey,
    }).then((info) => {
      if (!currentPopup || currentPopup !== overlay) return;
      if (info && !info.error) {
        if (info.name) {
          subtitleDiv.textContent = info.name;
          subtitleDiv.classList.add("rhelper-popup-subtitle-copyable");
          subtitleDiv.title = "Копировать в буфер";
        }
        const pkg = info.customFields && info.customFields["Package"];
        if (pkg) {
          const labelSpan = document.createElement("span");
          labelSpan.className = "rhelper-popup-package-label";
          labelSpan.textContent = "Пакеты: ";
          const valueSpan = document.createElement("span");
          valueSpan.className = "rhelper-popup-package-value";
          valueSpan.textContent = pkg;
          packageDiv.appendChild(labelSpan);
          packageDiv.appendChild(valueSpan);
        }
      }
    });

    R.sendMessage({
      action: "getTestResult",
      testRunKey: keys.testRunKey,
      testCaseKey: keys.testCaseKey,
    }).then((resp) => {
      if (!currentPopup || currentPopup !== overlay) return;

      if (!resp || resp.error) {
        body.textContent = "";
        const errDiv = document.createElement("div");
        errDiv.className = "rhelper-error";
        errDiv.textContent = resp?.error || "Не удалось загрузить данные. Проверьте, что вы авторизованы в Jira.";
        body.appendChild(errDiv);
        return;
      }

      if (!resp.found) {
        body.textContent = "";
        const nfDiv = document.createElement("div");
        nfDiv.className = "rhelper-error";
        nfDiv.textContent = "Результат " + keys.testCaseKey + " в прогоне " + keys.testRunKey + " не найден.";
        body.appendChild(nfDiv);
        return;
      }

      R.renderPopupContent(body, resp, JIRA_BASE, PROJECT_KEY);
    });
  }

  // ===== Test case info tooltip (Актуализация tables) =====

  function formatEstimatedTime(ms) {
    if (!ms || ms <= 0) return null;
    const totalMin = Math.round(ms / 60000);
    if (totalMin < 60) return totalMin + " мин";
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return m > 0 ? h + " ч " + m + " мин" : h + " ч";
  }

  function showTestCaseTooltip(anchorEl, testCaseKey, { showPainter = true, showName = false } = {}) {
    removeTooltip();

    const requestId = ++tooltipRequestId;

    R.sendMessage({
      action: "getTestCaseInfo",
      testCaseKey,
    }).then((resp) => {
      if (requestId !== tooltipRequestId) return;

      const painterBadge = showPainter ? buildCellPainterBadge(anchorEl) : null;
      if ((!resp || resp.error) && !painterBadge) return;

      const tooltip = document.createElement("div");
      tooltip.className = "rhelper-tooltip";
      tooltip.setAttribute("data-mce-bogus", "all");

      if (painterBadge) {
        const badgesRow = document.createElement("div");
        badgesRow.className = "rhelper-tooltip-badges";
        badgesRow.appendChild(painterBadge);
        tooltip.appendChild(badgesRow);
      }

      if (!resp || resp.error) {
        const errDiv = document.createElement("div");
        errDiv.style.color = "#ff8a80";
        errDiv.textContent = resp?.error || "Не удалось загрузить данные";
        tooltip.appendChild(errDiv);
        mountTooltip(tooltip, anchorEl);
        return;
      }

      if (showName && resp.name) {
        const div = document.createElement("div");
        div.className = "rhelper-tooltip-field";
        const labelSpan = document.createElement("span");
        labelSpan.className = "rhelper-tooltip-field-label";
        labelSpan.textContent = "Название: ";
        div.appendChild(labelSpan);
        const valueSpan = document.createElement("span");
        valueSpan.textContent = resp.name;
        div.appendChild(valueSpan);
        tooltip.appendChild(div);
      }

      const fields = [];
      const cf = resp.customFields || {};
      if (cf["Режим ОС"]) fields.push(["Режим ОС", cf["Режим ОС"]]);
      if (cf["Package"]) fields.push(["Package", cf["Package"]]);
      if (resp.objective) fields.push(["Objective", resp.objective]);
      if (resp.component) fields.push(["Component", resp.component]);
      if (resp.folder) fields.push(["Folder", resp.folder]);
      const time = formatEstimatedTime(resp.estimatedTime);
      if (time) fields.push(["Время", time]);

      for (const [label, value] of fields) {
        const div = document.createElement("div");
        div.className = "rhelper-tooltip-field";
        const labelSpan = document.createElement("span");
        labelSpan.className = "rhelper-tooltip-field-label";
        labelSpan.textContent = label + ": ";
        div.appendChild(labelSpan);
        const valueSpan = document.createElement("span");
        // Поля Zephyr (Objective и т. п.) — HTML; вставляем только очищенным
        valueSpan.appendChild(R.sanitizeHtml(value));
        div.appendChild(valueSpan);
        tooltip.appendChild(div);
      }

      if (fields.length === 0 && !tooltip.hasChildNodes()) {
        const emptySpan = document.createElement("span");
        emptySpan.style.color = "#999";
        emptySpan.textContent = "Нет данных";
        tooltip.appendChild(emptySpan);
      }

      mountTooltip(tooltip, anchorEl);
    });
  }

  // ===== Color Palette & Paint History =====

  // Цвет «ячейка в разборе»
  const IN_PROGRESS_COLOR = "#ffe380";
  const IN_PROGRESS_SLOT = "ffe380"; // как цвет записан в rhh-классах истории

  const PALETTE_COLORS = [
    { color: "#ff8f73", label: "Красный" },
    { color: "#ffe380", label: "Жёлтый (в разборе)" },
    { color: "#79f2c0", label: "Зелёный" },
    { color: "#4c9aff", label: "Синий" },
    { color: "#998dd9", label: "Фиолетовый" },
    { color: "#c1c7d0", label: "Серый" },
  ];

  const PAINT_COLOR_LABELS = Object.assign(
    { "000000": "Снята заливка" },
    Object.fromEntries(
      PALETTE_COLORS.map(({ color, label }) => [color.replace(/^#/, "").toLowerCase(), label])
    )
  );

  function formatCssColor(colorSlot) {
    return /^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(colorSlot)
      ? "#" + colorSlot
      : colorSlot;
  }

  function createHistorySwatch(colorSlot) {
    const swatch = document.createElement("span");
    swatch.className = "rhelper-history-swatch";
    if (!colorSlot || colorSlot === "000000") {
      swatch.classList.add("rhelper-history-swatch-none");
      swatch.title = "Снята заливка";
    } else {
      const cssColor = formatCssColor(colorSlot);
      swatch.style.backgroundColor = cssColor;
      swatch.title = PAINT_COLOR_LABELS[colorSlot] || cssColor;
    }
    return swatch;
  }

  function createHistoryRow({ color, user, timeText, isCurrent, isExternal }) {
    const row = document.createElement("div");
    row.className = "rhelper-history-row"
      + (isExternal ? " rhelper-history-row-external" : (isCurrent ? " rhelper-history-row-current" : ""));

    row.appendChild(createHistorySwatch(color));

    const info = document.createElement("div");
    info.className = "rhelper-history-info";

    const userRow = document.createElement("div");
    userRow.className = "rhelper-history-user-line";
    const userEl = document.createElement("span");
    userEl.className = "rhelper-history-user" + (isExternal ? " rhelper-history-user-external" : "");
    userEl.textContent = user;
    userRow.appendChild(userEl);
    if (isCurrent) {
      const badge = document.createElement("span");
      badge.className = "rhelper-history-current-badge";
      badge.textContent = "сейчас";
      userRow.appendChild(badge);
    }
    info.appendChild(userRow);

    const colorEl = document.createElement("span");
    colorEl.className = "rhelper-history-color";
    colorEl.textContent = PAINT_COLOR_LABELS[color] || formatCssColor(color);
    info.appendChild(colorEl);

    row.appendChild(info);

    if (timeText) {
      const timeEl = document.createElement("span");
      timeEl.className = "rhelper-history-time";
      timeEl.textContent = timeText;
      row.appendChild(timeEl);
    }

    return row;
  }

  function showPaintHistoryPopup(cell) {
    removePopup();
    removeTooltip();
    removeColorPalette();
    clearCellHighlight();

    const detected = detectCell(cell);
    const titleSpan = document.createElement("span");
    titleSpan.className = "rhelper-popup-title";
    titleSpan.textContent = "История покраски";
    let subtitleText = null;
    if (detected?.type === "testRun") {
      subtitleText = detected.testCaseKey + " · " + detected.testRunKey;
    } else if (detected?.type === "testCase") {
      subtitleText = detected.testCaseKey;
    }

    const titleBlock = document.createElement("div");
    titleBlock.className = "rhelper-popup-title-block";
    titleBlock.appendChild(titleSpan);
    if (subtitleText) {
      const sub = document.createElement("div");
      sub.className = "rhelper-popup-subtitle";
      sub.textContent = subtitleText;
      titleBlock.appendChild(sub);
    }

    const { overlay, body, setRemovePopup } = R.createPopupShell(titleBlock);
    const popupEl = overlay.querySelector(".rhelper-popup");
    if (popupEl) popupEl.classList.add("rhelper-popup-history");

    body.textContent = "";

    const { painter, currentSlot, history, lastMatchesCurrent } = getCellPaintState(cell);

    if (!painter && history.length === 0) {
      const empty = document.createElement("div");
      empty.className = "rhelper-popup-empty";
      empty.textContent = "История покраски для этой ячейки отсутствует.";
      body.appendChild(empty);
    } else {
      const list = document.createElement("div");
      list.className = "rhelper-history-list";

      if (!lastMatchesCurrent) {
        if (painter) {
          list.appendChild(createHistoryRow({
            color: currentSlot,
            user: painter,
            timeText: "время неизвестно",
            isCurrent: true,
          }));
        } else {
          list.appendChild(createHistoryRow({
            color: currentSlot,
            user: "Изменено вне R-Helper",
            isCurrent: true,
            isExternal: true,
          }));
        }
      }

      [...history].reverse().forEach((entry, idx) => {
        list.appendChild(createHistoryRow({
          color: entry.color,
          user: entry.user || "Неизвестно",
          timeText: entry.ts ? formatPaintTs(entry.ts) : "время неизвестно",
          isCurrent: idx === 0 && lastMatchesCurrent,
        }));
      });

      body.appendChild(list);

      if (history.length === 0 && painter) {
        const note = document.createElement("div");
        note.className = "rhelper-history-note";
        note.textContent = "Подробная история недоступна (ячейка покрашена в более ранней версии R-Helper)";
        body.appendChild(note);
      } else if (history.length >= HISTORY_LIMIT) {
        const note = document.createElement("div");
        note.className = "rhelper-history-note";
        note.textContent = "Показаны последние " + HISTORY_LIMIT + " записей истории";
        body.appendChild(note);
      }
    }

    document.body.appendChild(overlay);
    currentPopup = overlay;
    setRemovePopup(removePopup);
  }

  function applyHighlight(cell, color) {
    for (const cls of [...cell.classList]) {
      if (cls.startsWith("highlight-") || cls.startsWith("rhelper-painter-")) cell.classList.remove(cls);
    }
    cell.classList.add("highlight-" + color);
    cell.setAttribute("data-highlight-colour", color);
    cell.removeAttribute("title");
    if (currentUserName) {
      cell.classList.add("rhelper-painter-" + currentUserName);
    }
  }

  function removeHighlight(cell) {
    for (const cls of [...cell.classList]) {
      if (cls.startsWith("highlight-") || cls.startsWith("rhelper-painter-")) cell.classList.remove(cls);
    }
    cell.removeAttribute("data-highlight-colour");
    cell.removeAttribute("title");
  }

  function pushHistoryClass(cell, colorOrNull, user) {
    if (!isEditorContext(cell)) return;
    if (!user) return;

    const ts = Date.now();
    const colorSlot = colorOrNull === null
      ? "000000"
      : String(colorOrNull).replace(/^#/, "").toLowerCase();
    const newClass = `rhh-${ts}-${colorSlot}-${user}`;

    const existing = [...cell.classList].filter(c => c.startsWith("rhh-"));
    for (const c of existing) cell.classList.remove(c);

    const all = [...existing, newClass]
      .sort((a, b) => {
        const ta = Number(a.split("-")[1]) || 0;
        const tb = Number(b.split("-")[1]) || 0;
        return ta - tb;
      })
      .slice(-HISTORY_LIMIT);

    for (const c of all) cell.classList.add(c);
  }

  // Метка времени последней покраски ячейки (из rhh-* классов вида rhh-<ts>-<цвет>-<юзер>),
  // 0 если истории нет. colorSlot («ffe380») ограничивает поиск покраской в конкретный цвет.
  function getLastPaintTs(cell, colorSlot) {
    let maxTs = 0;
    for (const cls of cell.classList) {
      if (!cls.startsWith("rhh-")) continue;
      const parts = cls.split("-");
      if (colorSlot && parts[2] !== colorSlot) continue;
      const ts = Number(parts[1]) || 0;
      if (ts > maxTs) maxTs = ts;
    }
    return maxTs;
  }

  function formatPaintTs(ts) {
    return new Date(ts).toLocaleString("ru-RU", {
      day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    });
  }

  function getPainterName(cell) {
    const cls = [...cell.classList].find(c => c.startsWith("rhelper-painter-"));
    return cls ? cls.substring("rhelper-painter-".length) : null;
  }

  // Автор актуальной заливки R-Helper: если заливку сняли штатной кнопкой Confluence
  // (нет data-highlight-colour) или перекрасили штатной палитрой (Confluence вешает title),
  // старый класс rhelper-painter-* в DOM уже не отражает текущую заливку.
  function getEffectivePainter(cell) {
    if (!cell.hasAttribute("data-highlight-colour") || cell.hasAttribute("title")) return null;
    return getPainterName(cell);
  }

  function snapshotCellPaint(cell) {
    return {
      classes: [...cell.classList].filter(
        (c) => c.startsWith("highlight-") || c.startsWith("rhelper-painter-") || c.startsWith("rhh-")
      ),
      highlightColour: cell.getAttribute("data-highlight-colour"),
      title: cell.getAttribute("title"),
    };
  }

  function sameCellPaint(a, b) {
    if (!a || !b) return false;
    if (a.highlightColour !== b.highlightColour || a.title !== b.title) return false;
    if (a.classes.length !== b.classes.length) return false;
    const setB = new Set(b.classes);
    return a.classes.every((c) => setB.has(c));
  }

  function restoreCellPaint(cell, snapshot) {
    if (!cell || !cell.isConnected || !snapshot) return;
    for (const cls of [...cell.classList]) {
      if (cls.startsWith("highlight-") || cls.startsWith("rhelper-painter-") || cls.startsWith("rhh-")) {
        cell.classList.remove(cls);
      }
    }
    for (const cls of snapshot.classes) {
      cell.classList.add(cls);
    }
    if (snapshot.highlightColour !== null) {
      cell.setAttribute("data-highlight-colour", snapshot.highlightColour);
    } else {
      cell.removeAttribute("data-highlight-colour");
    }
    if (snapshot.title !== null) {
      cell.setAttribute("title", snapshot.title);
    } else {
      cell.removeAttribute("title");
    }
  }

  function removeColorPalette() {
    if (currentColorPalette) {
      if (currentColorPalette._outsideListener) {
        document.removeEventListener("mousedown", currentColorPalette._outsideListener);
        if (currentColorPalette._cellDoc) {
          currentColorPalette._cellDoc.removeEventListener("mousedown", currentColorPalette._outsideListener);
        }
      }
      currentColorPalette.remove();
      currentColorPalette = null;
      currentPaletteCell = null;
    }
  }

  async function changeCellHighlight(cell, color) {
    removeColorPalette();
    const user = await ensureCurrentUser();
    if (!cell || !cell.isConnected || !isEditorContext(cell)) return;
    if (!user) {
      showAuthToast();
      return;
    }
    removeAuthToast();
    const prevPainter = getEffectivePainter(cell);
    const beforeSnapshot = snapshotCellPaint(cell);
    const existingEntry = takeoverToasts.get(cell);
    const isContinuation = !!(existingEntry && sameCellPaint(beforeSnapshot, existingEntry.appliedSnapshot));

    if (color === null) {
      removeHighlight(cell);
    } else {
      applyHighlight(cell, color);
    }
    pushHistoryClass(cell, color, user);
    const appliedSnapshot = snapshotCellPaint(cell);
    scheduleDockUpdate();

    if (isContinuation) {
      existingEntry.appliedSnapshot = appliedSnapshot;
      if (!existingEntry.hovered) existingEntry.startTimer();
    } else if (prevPainter && prevPainter !== user) {
      showTakeoverToast(cell, prevPainter, beforeSnapshot, appliedSnapshot);
    } else if (existingEntry) {
      removeTakeoverToast(cell);
    }
  }

  function showColorPalette(cell, e) {
    removeColorPalette();
    removeTooltip();
    clearCellHighlight();
    ensureCurrentUser();

    const palette = document.createElement("div");
    palette.className = "rhelper-color-palette";
    palette.setAttribute("data-mce-bogus", "all");
    R.applyThemeToElement(palette);

    PALETTE_COLORS.forEach(({ color }) => {
      const swatch = document.createElement("div");
      swatch.className = "rhelper-color-swatch";
      swatch.style.backgroundColor = color;
      swatch.dataset.color = color;
      swatch.addEventListener("click", (ev) => {
        ev.stopPropagation();
        changeCellHighlight(cell, color);
      });
      palette.appendChild(swatch);
    });

    const removeSwatch = document.createElement("div");
    removeSwatch.className = "rhelper-color-swatch rhelper-color-remove";
    removeSwatch.title = "Убрать заливку";
    removeSwatch.addEventListener("click", (ev) => {
      ev.stopPropagation();
      changeCellHighlight(cell, null);
    });
    palette.appendChild(removeSwatch);

    // Position above and slightly left of the cell
    const rect = cell.getBoundingClientRect();
    let left = rect.left - 4;
    let top = rect.top;

    const ownerDoc = cell.ownerDocument;
    if (ownerDoc !== document) {
      const iframe = findIframeFor(ownerDoc);
      if (iframe) {
        const iframeRect = iframe.getBoundingClientRect();
        left += iframeRect.left;
        top += iframeRect.top;
      }
    }

    document.body.appendChild(palette);
    currentColorPalette = palette;
    currentPaletteCell = cell;

    const paletteHeight = palette.offsetHeight;
    palette.style.left = (left + window.scrollX) + "px";
    palette.style.top = (top + window.scrollY - paletteHeight - 4) + "px";

    // Close on click outside
    const cellDoc = cell.ownerDocument;
    const outsideListener = (ev) => {
      if (!palette.contains(ev.target) && !cell.contains(ev.target)) {
        removeColorPalette();
      }
    };
    palette._outsideListener = outsideListener;
    palette._cellDoc = cellDoc !== document ? cellDoc : null;
    setTimeout(() => {
      document.addEventListener("mousedown", outsideListener);
      if (cellDoc !== document) {
        cellDoc.addEventListener("mousedown", outsideListener);
      }
    }, 0);
  }

  // ===== Event handling =====

  function handleMouseOver(e) {
    if (e.target.closest?.(RHELPER_UI_SELECTOR)) return;

    const cell = e.target.closest("td, th");
    const detected = detectCell(cell);
    if (detected) {
      if (e.relatedTarget && cell.contains(e.relatedTarget)) return;

      if (canPaintDetectedCell(detected)) {
        currentHighlightedCell = cell;
        positionHighlightOverlay(cell);
      }

      tooltipRequestId++;
      if (hoverTimeout) { clearTimeout(hoverTimeout); hoverTimeout = null; }
      hoverTimeout = setTimeout(() => {
        if (detected.type === "testRun") {
          showTooltip(cell, e);
        } else {
          showTestCaseTooltip(cell, detected.testCaseKey, { showName: !isActualizationPage() });
        }
      }, R.HOVER_DELAY);
      return;
    }

    const tcLink = detectTestCaseLink(e.target);
    if (!tcLink) return;
    if (e.relatedTarget && tcLink.el.contains(e.relatedTarget)) return;

    tooltipRequestId++;
    if (hoverTimeout) { clearTimeout(hoverTimeout); hoverTimeout = null; }
    hoverTimeout = setTimeout(() => {
      showTestCaseTooltip(tcLink.el, tcLink.testCaseKey, { showPainter: false, showName: true });
    }, R.HOVER_DELAY);
  }

  function handleMouseOut(e) {
    const cell = e.target.closest("td, th");
    if (cell && cell.contains(e.relatedTarget) && detectCell(cell)) return;
    if (cell && currentHighlightedCell === cell) {
      clearCellHighlight();
    }
    const tcLink = detectTestCaseLink(e.target);
    if (tcLink && tcLink.el.contains(e.relatedTarget)) return;
    // Don't hide if mouse is moving to/within the tooltip
    if (currentTooltip && currentTooltip.contains(e.relatedTarget)) return;
    if (hoverTimeout) { clearTimeout(hoverTimeout); hoverTimeout = null; }
    hoverTimeout = setTimeout(() => removeTooltip(), 150);
  }

  function findIframeFor(doc) {
    if (doc === document) return null;
    for (const iframe of document.querySelectorAll("iframe")) {
      try {
        if (iframe.contentDocument === doc) return iframe;
      } catch (e) { /* cross-origin */ }
    }
    return null;
  }

  // Вызывает fn для документа каждого доступного (same-origin) iframe страницы
  function forEachIframeDoc(fn) {
    for (const iframe of document.querySelectorAll("iframe")) {
      try {
        const doc = iframe.contentDocument || iframe.contentWindow?.document;
        if (doc) fn(doc);
      } catch (e) { /* cross-origin */ }
    }
  }

  function isEditorContext(cell) {
    const body = cell.ownerDocument.body;
    return body && body.classList.contains("mce-content-body");
  }

  function handleMouseDown(e) {
    const cell = e.target.closest("td, th");
    const detected = detectCell(cell);
    if (!detected) return;
    if (isEditorContext(cell)) {
      if (canPaintDetectedCell(detected) || e.ctrlKey || e.metaKey) {
        e.preventDefault();
      }
    }
  }

  function handleClick(e) {
    const cell = e.target.closest("td, th");
    const detected = detectCell(cell);
    if (!detected) {
      clearCellHighlight();
      removeColorPalette();
      return;
    }

    if (isEditorContext(cell)) {
      if (detected.type === "testCase" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        const link = cell.querySelector("a[href]");
        if (link) (window.top || window).open(link.href, "_blank");
        return;
      }
      if (!canPaintDetectedCell(detected)) {
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        e.stopPropagation();
        showPopup(cell);
      } else if (currentColorPalette && currentPaletteCell === cell) {
        removeColorPalette();
        if (detected.type === "testRun") {
          showTooltip(cell, e);
        }
      } else {
        showColorPalette(cell, e);
      }
      return;
    }

    // View mode
    if (detected.type === "testRun") {
      e.preventDefault();
      e.stopPropagation();
      showPopup(cell);
    }
    // testCase в просмотре → переход по ссылке (не блокируем)
  }

  function handleKeyDown(e) {
    if (e.key === "Escape") {
      if (currentColorPalette) {
        removeColorPalette();
      } else if (R.hasLightbox()) {
        R.removeLightbox();
      } else {
        removePopup();
      }
    }
  }

  // ===== Init =====

  const attachedRoots = new WeakSet();

  function attach(root) {
    if (attachedRoots.has(root)) return;
    attachedRoots.add(root);
    root.addEventListener("mouseover", handleMouseOver);
    root.addEventListener("mouseout", handleMouseOut);
    root.addEventListener("mousedown", handleMouseDown);
    root.addEventListener("click", handleClick);
    root.addEventListener("keydown", handleKeyDown);
  }

  function injectCssInto(doc) {
    if (doc.querySelector("link[data-rhelper-css]")) return;
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = chrome.runtime.getURL("content.css");
    link.setAttribute("data-rhelper-css", "1");
    (doc.head || doc.documentElement).appendChild(link);
  }

  function attachIframe(iframe) {
    try {
      const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document;
      if (iframeDoc && iframeDoc.body) {
        injectCssInto(iframeDoc);
        attach(iframeDoc);
        // Таблицы редактора живут в iframe — панель считаем после его готовности
        scheduleDockUpdate();
      }
    } catch (e) {
      // Cross-origin iframe, ignore
    }
  }

  function tryAttachIframe(iframe) {
    // Attach now if ready
    attachIframe(iframe);
    // Also attach on load (editor iframe may not have content yet)
    iframe.addEventListener("load", () => attachIframe(iframe));
  }

  // Attach to main document
  attach(document);

  // Observe for new iframes (Confluence editor)
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === "IFRAME") {
          tryAttachIframe(node);
        }
        // Also check nested iframes inside added subtrees
        if (node.querySelectorAll) {
          node.querySelectorAll("iframe").forEach(tryAttachIframe);
        }
      }
      for (const node of mutation.removedNodes) {
        if (node.nodeType !== 1) continue;
        if (node.tagName === "IFRAME" || (node.querySelector && node.querySelector("iframe"))) {
          scheduleDockUpdate();
        }
      }
    }
  });

  observer.observe(document.body, { childList: true, subtree: true });

  // Attach to any existing iframes
  document.querySelectorAll("iframe").forEach(tryAttachIframe);

  // ===== Collect test run keys from page =====

  function collectTestRunKeys(doc, existingSet) {
    const keys = existingSet || new Set();
    const tables = doc.querySelectorAll("table");
    for (const table of tables) {
      const headerRow = table.querySelector("tr");
      if (!headerRow) continue;
      for (const cell of headerRow.children) {
        const runKey = extractTestRunKey(cell.textContent.trim());
        if (runKey) keys.add(runKey);
      }
    }
    return keys;
  }

  // ===== Page statistics =====

  const UNKNOWN_PAINTER = "Неизвестно";
  const FLASH_DURATION = 1500; // синхронно с анимацией .rhelper-flash в content.css
  const COMMENT_HEADER_RE = /^коммент/i;
  const REASON_HEADER_RE = /^причина/i;
  const ERRORS_HEADER_RE = /^ошибк/i;
  const NAME_HEADER_RE = /^(?:name|названи)/i;
  const EMPTY_COMMENT_PLACEHOLDER_RE = /^[-—–]+$/;
  const COMMENT_HEADER_ROWS = 2; // шапка таблицы занимает до двух строк

  // Ищет столбец комментариев в шапке: { row, index } или null.
  function findCommentColumn(table) {
    const rows = Math.min(COMMENT_HEADER_ROWS, table.rows.length);
    for (let r = 0; r < rows; r++) {
      const cells = table.rows[r].children;
      for (let i = 0; i < cells.length; i++) {
        if (COMMENT_HEADER_RE.test(cells[i].textContent.trim())) return { row: r, index: i };
      }
    }
    return null;
  }

  function getRowComment(row, index) {
    const cell = row.children[index];
    if (!cell) return "";
    return cell.textContent.replace(/\s+/g, " ").trim();
  }

  // Раскладывает ячейки строки заголовка по индексам колонок (с учётом colspan)
  function mapHeaderRow(row, transform) {
    const map = [];
    let idx = 0;
    for (const cell of row.children) {
      const value = transform(cell.textContent.trim());
      const span = cell.colSpan || 1;
      for (let i = 0; i < span; i++) map[idx + i] = value;
      idx += span;
    }
    return map;
  }

  // Вторая строка шапки (названия стендов): в колонках прогонов стоит текст, а не номера тестов.
  function isSubHeaderRow(row, runKeys) {
    let hasText = false;
    for (const cell of row.children) {
      if (!runKeys[getCellColumnIndex(cell)]) continue;
      const text = cell.textContent.trim();
      if (!text) continue;
      if (extractTestCaseNumber(text)) return false;
      hasText = true;
    }
    return hasText;
  }

  function getRowTextAtCol(row, targetColIdx) {
    if (targetColIdx < 0) return "";
    let idx = 0;
    for (const cell of row.children) {
      const span = cell.colSpan || 1;
      if (targetColIdx >= idx && targetColIdx < idx + span) {
        const text = cell.textContent.replace(/\s+/g, " ").trim();
        return EMPTY_COMMENT_PLACEHOLDER_RE.test(text) ? "" : text;
      }
      idx += span;
    }
    return "";
  }

  // Заголовок или подпись прямо перед таблицей (например, <h3>Astra 1.8</h3> или
  // абзац «Astra 1.7: неактивные тесты с тегом „required“…»). В просмотре Confluence
  // оборачивает <table> в <div class="table-wrap">, поэтому поднимаемся из одиночной обёртки.
  function findPrecedingTableTitle(table) {
    let anchor = table;
    while (
      anchor.parentElement &&
      anchor.parentElement.tagName === "DIV" &&
      anchor.parentElement.children.length === 1
    ) {
      anchor = anchor.parentElement;
    }
    let prev = anchor.previousElementSibling;
    for (let steps = 0; prev && steps < 5; steps++, prev = prev.previousElementSibling) {
      if (prev.tagName === "TABLE" || (prev.querySelector && prev.querySelector("table"))) break;
      const text = prev.textContent.replace(/\s+/g, " ").trim();
      if (!text) continue;
      if (/^H[1-6]$/.test(prev.tagName)) return text;
      if ((prev.tagName === "P" || prev.tagName === "DIV") && text.length <= 160) return text;
      break;
    }
    return "";
  }

  function extractActualizationRowComment(row, cols) {
    if (cols.reasonIdx >= 0) {
      const reason = getRowTextAtCol(row, cols.reasonIdx);
      if (reason) return reason;
    }
    if (cols.commentIdx >= 0) {
      const comment = getRowTextAtCol(row, cols.commentIdx);
      if (comment) return comment;
    }
    if (cols.errorsIdx >= 0) {
      const errors = getRowTextAtCol(row, cols.errorsIdx);
      if (errors) return errors;
    }
    if (cols.reasonIdx < 0 && cols.commentIdx < 0 && cols.errorsIdx < 0 && cols.nameIdx >= 0) {
      return getRowTextAtCol(row, cols.nameIdx);
    }
    return "";
  }

  // Общая классификация ячейки для таблиц прогонов и таблиц актуализации:
  // без заливки → unpainted; жёлтая (#ffe380) → painted + inProgress; иная → painted + done.
  // getComment вызывается лениво только для закрашенных ячеек.
  function addCellToStats(stats, {
    cell,
    number,
    testRunKey = "",
    columnLabel = "",
    tableTitle = "",
    colIdx,
    tableIdx,
    rowIdx,
    sectionIdx = 0,
    getComment,
  }) {
    stats.total++;

    const colour = (cell.getAttribute("data-highlight-colour") || "").toLowerCase();
    if (!colour) {
      // colIdx — чтобы стенды в списке шли в том же порядке, что колонки на странице
      stats.unpainted.push({
        cell, number, testRunKey, columnLabel, tableTitle, colIdx, tableIdx, rowIdx, sectionIdx,
      });
      return;
    }

    const item = {
      cell,
      number,
      testRunKey,
      colour,
      painter: getEffectivePainter(cell),
      columnLabel,
      tableTitle,
      colIdx,
      tableIdx,
      rowIdx,
      comment: getComment ? getComment() : "",
    };
    stats.painted.push(item);
    if (colour === IN_PROGRESS_COLOR) {
      // время именно последней покраски в жёлтый — от него считается «сколько в разборе»
      item.ts = getLastPaintTs(cell, IN_PROGRESS_SLOT);
      stats.inProgress.push(item);
    } else {
      stats.done++;
    }
  }

  // Разбирает рабочую таблицу на странице раздела актуализации. Мини-таблицы с легендами
  // цветов не содержат ячеек BT-T… и пропускаются без увеличения stats.tableCount.
  function collectActualizationTableStats(table, stats) {
    const headerRow = table.rows[0];
    if (!headerRow) return;

    const headers = mapHeaderRow(headerRow, (text) => text);
    const cols = {
      reasonIdx: headers.findIndex((h) => REASON_HEADER_RE.test(h)),
      commentIdx: headers.findIndex((h) => COMMENT_HEADER_RE.test(h)),
      errorsIdx: headers.findIndex((h) => ERRORS_HEADER_RE.test(h)),
      nameIdx: headers.findIndex((h) => NAME_HEADER_RE.test(h)),
    };

    const baseTitle = findPrecedingTableTitle(table);
    let sectionTitle = "";
    let sectionIdx = 0;
    let tableIdx = -1;

    for (let r = 1; r < table.rows.length; r++) {
      const row = table.rows[r];
      if (row.children.length === 1 && (row.children[0].colSpan || 1) > 1) {
        const dividerText = row.children[0].textContent.replace(/\s+/g, " ").trim();
        if (dividerText && !testCasePrefixRe.test(dividerText)) {
          sectionTitle = dividerText;
          sectionIdx++;
        }
        continue;
      }

      let keyCell = null;
      let keyColIdx = -1;
      for (const cell of row.children) {
        if (isTestCaseKeyCell(cell)) {
          keyCell = cell;
          keyColIdx = getCellColumnIndex(cell);
          break;
        }
      }
      if (!keyCell) continue;

      if (tableIdx < 0) tableIdx = stats.tableCount++;
      const testCaseKey = keyCell.textContent.trim();
      const groupTitle = sectionTitle || baseTitle || ("Таблица " + (tableIdx + 1));

      addCellToStats(stats, {
        cell: keyCell,
        number: testCaseKey,
        tableTitle: groupTitle,
        colIdx: keyColIdx,
        tableIdx,
        rowIdx: r,
        sectionIdx,
        getComment: () => extractActualizationRowComment(row, cols),
      });
    }
  }

  // Проходит по всем таблицам документа и раскладывает ячейки прогонов
  // (числа в колонках вида C12345) или — на страницах раздела актуализации —
  // ячейки ключей тест-кейсов (BT-T…) на неразобранные / в разборе / разобранные.
  function collectPageStats(doc, stats) {
    for (const table of doc.querySelectorAll("table")) {
      const headerRow = table.rows[0];
      if (!headerRow) continue;

      // Индекс колонки → ключ прогона (с учётом colspan в заголовке)
      const runKeys = mapHeaderRow(headerRow, extractTestRunKey);
      if (!runKeys.some(Boolean)) {
        if (stats.isActualization) {
          collectActualizationTableStats(table, stats);
        }
        continue;
      }

      // Индекс колонки → название стенда из второй строки шапки («Смоленск», «Воронеж», …)
      const subHeader = table.rows[1] && isSubHeaderRow(table.rows[1], runKeys) ? table.rows[1] : null;
      const colLabels = subHeader ? mapHeaderRow(subHeader, (text) => text) : [];

      const commentCol = findCommentColumn(table);
      const firstDataRow = subHeader ? 2 : 1;
      // Заголовок таблицы («FAIL KSZ», «BLOCK UPD») стоит в шапке прямо над «Комментариями».
      // Нужен для группировки неразобранных, когда строка стендов пустая.
      const tableTitle = commentCol && commentCol.row > 0
        ? getRowComment(table.rows[commentCol.row - 1], commentCol.index)
        : "";
      const tableIdx = stats.tableCount++;

      for (let r = firstDataRow; r < table.rows.length; r++) {
        for (const cell of table.rows[r].children) {
          const colIdx = getCellColumnIndex(cell);
          const testRunKey = runKeys[colIdx];
          if (!testRunKey) continue;
          const num = extractTestCaseNumber(cell.textContent);
          if (!num) continue;

          stats.runKeys.add(testRunKey);
          addCellToStats(stats, {
            cell,
            number: num,
            testRunKey,
            columnLabel: colLabels[colIdx] || "",
            tableTitle,
            colIdx,
            tableIdx,
            rowIdx: r,
            getComment: () => (commentCol ? getRowComment(table.rows[r], commentCol.index) : ""),
          });
        }
      }
    }
    return stats;
  }

  function collectPageStatsAll() {
    const stats = {
      total: 0,
      tableCount: 0,
      unpainted: [],
      done: 0,
      inProgress: [],
      painted: [],
      runKeys: new Set(),
      isActualization: isActualizationPage(),
    };
    collectPageStats(document, stats);
    forEachIframeDoc((doc) => collectPageStats(doc, stats));
    return stats;
  }

  function extractNumericOrder(label) {
    const m = /(\d+)$/.exec(String(label || ""));
    return m ? Number(m[1]) : 0;
  }

  // Единый порядок ячеек «в разборе» для статистики и панели: сначала те, что взяты
  // в разбор раньше. Время покраски неизвестно (красили не через R-Helper) — в конец,
  // при равном времени порядок задаёт номер, иначе он скакал бы между пересчётами.
  function compareByPaintTime(a, b) {
    return (a.ts || Infinity) - (b.ts || Infinity) || extractNumericOrder(a.number) - extractNumericOrder(b.number);
  }

  function scrollToCellElement(cell) {
    const ownerDoc = cell.ownerDocument;
    if (ownerDoc !== document) {
      const iframe = findIframeFor(ownerDoc);
      if (iframe) iframe.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    cell.scrollIntoView({ behavior: "smooth", block: "center" });
    cell.classList.add("rhelper-flash");
    setTimeout(() => cell.classList.remove("rhelper-flash"), FLASH_DURATION);
  }

  function pluralRu(n, one, few, many) {
    const mod10 = n % 10;
    const mod100 = n % 100;
    if (mod10 === 1 && mod100 !== 11) return one;
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 10 || mod100 >= 20)) return few;
    return many;
  }

  // Сколько прошло времени: «3 дня 8 часов», «5 часов 12 минут», «7 минут»
  function formatElapsed(ms) {
    const totalMin = Math.max(0, Math.floor(ms / 60000));
    if (totalMin === 0) return "меньше минуты";

    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;

    const parts = [];
    if (days > 0) {
      parts.push(days + " " + pluralRu(days, "день", "дня", "дней"));
      if (hours > 0) parts.push(hours + " " + pluralRu(hours, "час", "часа", "часов"));
    } else if (hours > 0) {
      parts.push(hours + " " + pluralRu(hours, "час", "часа", "часов"));
      if (mins > 0) parts.push(mins + " " + pluralRu(mins, "минута", "минуты", "минут"));
    } else {
      parts.push(mins + " " + pluralRu(mins, "минута", "минуты", "минут"));
    }
    return parts.join(" ");
  }

  const COMMENT_HINT_LIMIT = 300;

  function truncate(text, limit) {
    return text.length > limit ? text.slice(0, limit).trimEnd() + "…" : text;
  }

  // Помечает строку (или номер в сетке неразобранных), по которой кликнули. Снимаем метку
  // по всему попапу, а не только внутри своей группы — иначе в каждой группе останется по метке.
  function markActiveRow(row) {
    const scope = row.closest(".rhelper-popup-body") || row.parentElement;
    for (const el of scope.querySelectorAll(".rhelper-stats-row-active, .rhelper-stats-cell-active")) {
      el.classList.remove("rhelper-stats-row-active", "rhelper-stats-cell-active");
    }
    row.classList.add(row.classList.contains("rhelper-stats-cell")
      ? "rhelper-stats-cell-active"
      : "rhelper-stats-row-active");
  }

  // На время вспышки делает попап полупрозрачным, чтобы под ним была видна ячейка
  let peekTimeout = null;
  function peekAtPage() {
    if (!currentPopup) return;
    currentPopup.classList.add("rhelper-overlay-peek");
    clearTimeout(peekTimeout);
    peekTimeout = setTimeout(() => {
      if (currentPopup) currentPopup.classList.remove("rhelper-overlay-peek");
      peekTimeout = null;
    }, FLASH_DURATION);
  }

  function buildStatTile(value, label, modifier, hint) {
    const tile = document.createElement("div");
    tile.className = "rhelper-stat-tile" + (modifier ? " " + modifier : "");
    if (hint) tile.title = hint;
    const valueEl = document.createElement("div");
    valueEl.className = "rhelper-stat-tile-value";
    valueEl.textContent = value;
    const labelEl = document.createElement("div");
    labelEl.className = "rhelper-stat-tile-label";
    labelEl.textContent = label;
    tile.appendChild(valueEl);
    tile.appendChild(labelEl);
    return tile;
  }

  // Общая часть строки списка ячеек: номер (клик — показать ячейку), бейдж стенда,
  // необязательные значки и комментарий строки таблицы. Время дописывает вызывающий.
  function buildCellRow(item, { coloured = false, hard = false } = {}) {
    const row = document.createElement("div");
    row.className = "rhelper-stats-row";

    const chip = document.createElement("a");
    chip.className = "rhelper-stats-cell";
    chip.href = "#";
    chip.textContent = item.number;
    if (coloured) {
      // В «Моей статистике» цвета разные — номер закрашен так же, как ячейка
      chip.classList.add("rhelper-stats-cell-coloured");
      chip.style.setProperty("--rhelper-cell-colour", item.colour);
    }
    const chipContext = [item.columnLabel, item.testRunKey || item.tableTitle].filter(Boolean).join(" · ");
    chip.title = (chipContext ? chipContext + " — " : "") + "показать ячейку на странице";
    chip.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      markActiveRow(row);
      peekAtPage();
      scrollToCellElement(item.cell);
    });
    row.appendChild(chip);

    if (item.columnLabel) {
      const columnEl = document.createElement("span");
      columnEl.className = "rhelper-stats-row-column";
      columnEl.textContent = item.columnLabel.charAt(0).toUpperCase();
      columnEl.title = item.columnLabel;
      row.appendChild(columnEl);
    }

    if (hard) {
      const hardEl = document.createElement("span");
      hardEl.className = "rhelper-stats-row-hard";
      hardEl.textContent = "\u2691"; // ⚑
      hardEl.title = HARD_CASE_HINT;
      row.appendChild(hardEl);
    }

    const commentEl = document.createElement("span");
    commentEl.className = "rhelper-stats-row-comment";
    if (item.comment) {
      commentEl.textContent = item.comment;
      commentEl.title = truncate(item.comment, COMMENT_HINT_LIMIT);
    } else {
      commentEl.textContent = "без комментария";
      commentEl.classList.add("rhelper-stats-row-comment-empty");
    }
    row.appendChild(commentEl);
    return row;
  }

  // Больше стольких неразобранных — секция и группы в ней открываются свёрнутыми,
  // чтобы длинная сетка номеров не уталкивала секцию «В разборе» вниз.
  const UNPAINTED_COLLAPSE_LIMIT = 10;

  // Группа неразобранной ячейки: стенд, если в шапке есть строка стендов; иначе заголовок
  // таблицы (таблицы с одинаковым заголовком сливаются в одну группу); иначе ключ прогона.
  // order — порядок групп: стенды по колонкам, таблицы — как идут на странице.
  function unpaintedGroupOf(item) {
    if (item.columnLabel) return { key: item.columnLabel, order: [0, item.colIdx] };
    if (item.tableTitle) return { key: item.tableTitle, order: [1, item.tableIdx, item.sectionIdx || 0] };
    return { key: item.testRunKey || "Тест-кейсы", order: [2, item.tableIdx, item.colIdx] };
  }

  function compareOrder(a, b) {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const diff = (a[i] || 0) - (b[i] || 0);
      if (diff) return diff;
    }
    return 0;
  }

  // Неразобранные ячейки по группам (см. unpaintedGroupOf): у них нет ни времени, ни хозяина,
  // ни (обычно) комментария, поэтому вместо строк — плотная сетка номеров, внутри группы
  // сверху вниз, как в таблице.
  function buildUnpaintedSection(items) {
    const section = document.createElement("div");
    section.className = "rhelper-popup-section";
    const title = document.createElement("div");
    title.className = "rhelper-popup-section-title";
    title.textContent = "Не разобрано — " + items.length;
    section.appendChild(title);

    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "rhelper-popup-empty";
      empty.textContent = "Все ячейки разобраны или в разборе.";
      section.appendChild(empty);
      return section;
    }

    const collapsed = items.length > UNPAINTED_COLLAPSE_LIMIT;
    // Сам заголовок секции — тоже раскрывающийся список
    const titleArrow = document.createElement("span");
    titleArrow.className = "rhelper-stats-group-arrow";
    title.prepend(titleArrow);
    title.classList.add("rhelper-stats-group-head-toggle");
    title.title = "Свернуть / развернуть";
    title.addEventListener("click", () => section.classList.toggle("rhelper-stats-section-collapsed"));
    if (collapsed) section.classList.add("rhelper-stats-section-collapsed");

    const groups = new Map();
    for (const item of items) {
      const { key, order } = unpaintedGroupOf(item);
      if (!groups.has(key)) groups.set(key, { order, items: [] });
      const group = groups.get(key);
      if (compareOrder(order, group.order) < 0) group.order = order;
      group.items.push(item);
    }
    const sortedGroups = [...groups.entries()]
      .sort((a, b) => compareOrder(a[1].order, b[1].order) || a[0].localeCompare(b[0], "ru"));

    for (const [label, { items: groupItems }] of sortedGroups) {
      const group = document.createElement("div");
      group.className = "rhelper-stats-group";
      if (collapsed) group.classList.add("rhelper-stats-group-collapsed");

      const head = document.createElement("div");
      head.className = "rhelper-stats-group-head rhelper-stats-group-head-toggle";
      head.title = "Свернуть / развернуть";
      const arrow = document.createElement("span");
      arrow.className = "rhelper-stats-group-arrow";
      const nameEl = document.createElement("span");
      nameEl.className = "rhelper-stats-painter";
      nameEl.textContent = label;
      const countEl = document.createElement("span");
      countEl.className = "rhelper-stats-painter-count";
      countEl.textContent = groupItems.length;
      head.appendChild(arrow);
      head.appendChild(nameEl);
      head.appendChild(countEl);
      head.addEventListener("click", () => group.classList.toggle("rhelper-stats-group-collapsed"));
      group.appendChild(head);

      const chips = document.createElement("div");
      chips.className = "rhelper-stats-chips";
      for (const item of groupItems) {
        const chip = document.createElement("a");
        chip.className = "rhelper-stats-cell rhelper-stats-cell-plain";
        chip.href = "#";
        chip.textContent = item.number;
        const place = item.columnLabel || item.tableTitle;
        const chipContext = [place, item.testRunKey].filter(Boolean).join(" · ");
        chip.title = (chipContext ? chipContext + " — " : "") + "показать ячейку на странице";
        chip.addEventListener("click", (e) => {
          e.preventDefault();
          e.stopPropagation();
          markActiveRow(chip);
          peekAtPage();
          scrollToCellElement(item.cell);
        });
        chips.appendChild(chip);
      }
      group.appendChild(chips);
      section.appendChild(group);
    }
    return section;
  }

  function renderPageStats(body, stats) {
    body.textContent = "";

    if (stats.total === 0) {
      const empty = document.createElement("div");
      empty.className = "rhelper-popup-empty";
      empty.textContent = stats.isActualization
        ? "На странице нет тест-кейсов для актуализации."
        : "На странице не найдено таблиц с колонками прогонов (C…).";
      body.appendChild(empty);
      return;
    }

    const totalTileHint = stats.isActualization && stats.runKeys.size === 0
      ? "Все ячейки с ключами тест-кейсов в таблицах актуализации"
      : "Все ячейки с номерами тест-кейсов в колонках прогонов";

    const grid = document.createElement("div");
    grid.className = "rhelper-stats-grid";
    grid.appendChild(buildStatTile(stats.total, "Всего ячеек", "", totalTileHint));
    grid.appendChild(buildStatTile(stats.unpainted.length, "Не разобрано", "rhelper-stat-tile-plain", "Ячейки без заливки"));
    grid.appendChild(buildStatTile(stats.inProgress.length, "В разборе", "rhelper-stat-tile-progress", "Ячейки, закрашенные жёлтым"));
    grid.appendChild(buildStatTile(stats.done, "Разобрано", "rhelper-stat-tile-done", "Ячейки, закрашенные любым цветом, кроме жёлтого"));
    body.appendChild(grid);
    body.appendChild(buildUnpaintedSection(stats.unpainted));

    const section = document.createElement("div");
    section.className = "rhelper-popup-section";
    const title = document.createElement("div");
    title.className = "rhelper-popup-section-title";
    title.textContent = "В разборе — " + stats.inProgress.length;
    section.appendChild(title);

    if (stats.inProgress.length === 0) {
      const empty = document.createElement("div");
      empty.className = "rhelper-popup-empty";
      empty.textContent = "Нет ячеек в разборе.";
      section.appendChild(empty);
      body.appendChild(section);
      return;
    }

    // Группировка по художнику: сначала те, у кого ячеек больше
    const groups = new Map();
    for (const item of stats.inProgress) {
      const painter = item.painter || UNKNOWN_PAINTER;
      if (!groups.has(painter)) groups.set(painter, []);
      groups.get(painter).push(item);
    }
    const sortedGroups = [...groups.entries()]
      .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], "ru"));

    for (const [painter, items] of sortedGroups) {
      items.sort(compareByPaintTime);

      const group = document.createElement("div");
      group.className = "rhelper-stats-group";

      const head = document.createElement("div");
      head.className = "rhelper-stats-group-head";
      const nameEl = document.createElement("span");
      nameEl.className = "rhelper-stats-painter";
      nameEl.textContent = painter;
      if (painter === UNKNOWN_PAINTER) nameEl.title = "Ячейка закрашена не через R-Helper";
      const countEl = document.createElement("span");
      countEl.className = "rhelper-stats-painter-count";
      countEl.textContent = items.length;
      head.appendChild(nameEl);
      head.appendChild(countEl);
      group.appendChild(head);

      const list = document.createElement("div");
      list.className = "rhelper-stats-cells";
      const now = Date.now();
      for (const item of items) {
        const row = buildCellRow(item);

        if (item.ts) {
          const timeEl = document.createElement("span");
          timeEl.className = "rhelper-stats-row-time";
          timeEl.textContent = formatPaintTs(item.ts);
          row.appendChild(timeEl);

          const elapsedEl = document.createElement("span");
          elapsedEl.className = "rhelper-stats-row-elapsed";
          elapsedEl.textContent = formatElapsed(now - item.ts) + " в разборе";
          row.appendChild(elapsedEl);
        } else {
          const unknownEl = document.createElement("span");
          unknownEl.className = "rhelper-stats-row-time rhelper-stats-row-time-unknown";
          unknownEl.textContent = "время покраски неизвестно";
          unknownEl.title = "Ячейка покрашена не через R-Helper или до появления истории покраски";
          row.appendChild(unknownEl);
        }

        list.appendChild(row);
      }
      group.appendChild(list);
      section.appendChild(group);
    }

    body.appendChild(section);
  }

  // ===== Моя статистика =====
  //
  // Режим того же окна: все ячейки страницы, последним покрасил которые я (тот же признак
  // rhelper-painter-*, что у панели «Мои в разборе»), любого цвета, свежие сверху.
  // Время разбора считается по rhh-истории — см. describeMyPaint().

  const HARD_CASE_HINT = "Сложный тест-кейс: до вас его уже пытались разбирать";

  // rhh-<ts>-<цвет>-<юзер> → [{ ts, color, user }] по возрастанию времени.
  // Логин собирается из хвоста: в нём самом может быть дефис.
  function getPaintHistory(cell) {
    const entries = [];
    for (const cls of cell.classList) {
      if (!cls.startsWith("rhh-")) continue;
      const [, ts, color, ...user] = cls.split("-");
      entries.push({ ts: Number(ts) || 0, color, user: user.join("-") });
    }
    return entries.sort((a, b) => a.ts - b.ts);
  }

  // Что известно о моей покраске ячейки:
  //   lastTs — когда ячейку покрасили в её текущий цвет (0 — неизвестно);
  //   kind   — "inProgress" (сейчас жёлтая), "done" (мой жёлтый → финальный, есть duration),
  //            "direct" (сразу финальный, без жёлтого), "taken" (последний жёлтый перед финальным
  //            ставил не я — время не считаем), "unknown" (в истории нет покраски в текущий цвет);
  //   hard   — в истории есть чужой жёлтый: ячейку до меня уже пытались разбирать.
  function describeMyPaint(item, me) {
    const history = getPaintHistory(item.cell);
    const slot = item.colour.replace(/^#/, "");
    const hard = history.some((h) => h.color === IN_PROGRESS_SLOT && h.user !== me);

    let finalIdx = -1;
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i].color === slot) { finalIdx = i; break; }
    }
    if (finalIdx < 0) return { kind: "unknown", lastTs: 0, hard };

    const lastTs = history[finalIdx].ts;
    if (slot === IN_PROGRESS_SLOT) return { kind: "inProgress", lastTs, hard };

    // Последний жёлтый перед финальным: при перекраске жёлтый → зелёный → жёлтый → красный
    // время считается от второго жёлтого
    let yellow = null;
    for (let i = finalIdx - 1; i >= 0; i--) {
      if (history[i].color === IN_PROGRESS_SLOT) { yellow = history[i]; break; }
    }
    if (!yellow) return { kind: "direct", lastTs, hard };
    if (yellow.user !== me) return { kind: "taken", lastTs, hard };
    return { kind: "done", lastTs, hard, duration: lastTs - yellow.ts };
  }

  // Свежие сверху; время неизвестно — в конец; при равенстве порядок задаёт номер
  function compareByLastPaintDesc(a, b) {
    return (b.paint.lastTs || -Infinity) - (a.paint.lastTs || -Infinity)
      || extractNumericOrder(a.number) - extractNumericOrder(b.number);
  }

  function collectMyPainted(stats) {
    return stats.painted
      .filter((item) => item.painter === currentUserName)
      .map((item) => ({ ...item, paint: describeMyPaint(item, currentUserName) }))
      .sort(compareByLastPaintDesc);
  }

  function appendRowSpan(row, className, text, title) {
    const el = document.createElement("span");
    el.className = className;
    el.textContent = text;
    if (title) el.title = title;
    row.appendChild(el);
  }

  function renderMyStats(body, items) {
    body.textContent = "";

    if (!currentUserName) {
      const empty = document.createElement("div");
      empty.className = "rhelper-popup-empty";
      empty.textContent = "Не удалось определить пользователя Jira — проверьте, что вы залогинены.";
      body.appendChild(empty);
      return;
    }

    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "rhelper-popup-empty";
      empty.textContent = "На этой странице нет ячеек, покрашенных вами.";
      body.appendChild(empty);
      return;
    }

    const list = document.createElement("div");
    list.className = "rhelper-stats-cells";
    const now = Date.now();
    for (const item of items) {
      const { paint } = item;
      const row = buildCellRow(item, { coloured: true, hard: paint.hard });

      if (paint.lastTs) {
        appendRowSpan(row, "rhelper-stats-row-time", formatPaintTs(paint.lastTs));
      } else {
        appendRowSpan(row, "rhelper-stats-row-time rhelper-stats-row-time-unknown",
          "время покраски неизвестно",
          "Ячейка покрашена не через R-Helper или до появления истории покраски");
      }

      if (paint.kind === "inProgress") {
        appendRowSpan(row, "rhelper-stats-row-elapsed", formatElapsed(now - paint.lastTs) + " в разборе");
      } else if (paint.kind === "done") {
        appendRowSpan(row, "rhelper-stats-row-elapsed rhelper-stats-row-elapsed-done",
          "разобрано за " + formatElapsed(paint.duration),
          "От покраски в жёлтый до покраски в текущий цвет");
      } else if (paint.kind === "direct") {
        appendRowSpan(row, "rhelper-stats-row-elapsed rhelper-stats-row-elapsed-none",
          "без этапа разбора", "Ячейку сразу покрасили в финальный цвет, минуя жёлтый");
      }

      list.appendChild(row);
    }
    body.appendChild(list);
  }

  // Окно статистики в двух режимах: "all" — «Статистика страницы», "mine" — «Моя статистика».
  // Переключатель в заголовке пересобирает данные заново — страницу могли перекрасить.
  async function showPageStatsPopup(mode = "all") {
    removePopup();
    removeTooltip();
    removeColorPalette();
    clearCellHighlight();

    await ensureCurrentUser();

    const titleBlock = document.createElement("div");
    titleBlock.className = "rhelper-popup-title-block";
    const titleSpan = document.createElement("span");
    titleSpan.className = "rhelper-popup-title";
    titleBlock.appendChild(titleSpan);
    const subtitle = document.createElement("div");
    subtitle.className = "rhelper-popup-subtitle";
    titleBlock.appendChild(subtitle);

    const switcher = document.createElement("div");
    switcher.className = "rhelper-stats-switch";
    const modeButtons = {};
    for (const [value, label] of [["all", "Все"], ["mine", "Мои"]]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "rhelper-stats-switch-btn";
      btn.textContent = label;
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (value !== mode) render(value);
      });
      switcher.appendChild(btn);
      modeButtons[value] = btn;
    }
    titleBlock.appendChild(switcher);

    const { overlay, body, setRemovePopup } = R.createPopupShell(titleBlock);
    document.body.appendChild(overlay);
    currentPopup = overlay;
    setRemovePopup(removePopup);

    function render(nextMode) {
      mode = nextMode;
      for (const [value, btn] of Object.entries(modeButtons)) {
        btn.classList.toggle("rhelper-stats-switch-btn-active", value === mode);
      }
      const stats = collectPageStatsAll();
      if (mode === "mine") {
        const items = collectMyPainted(stats);
        titleSpan.textContent = "Моя статистика";
        subtitle.textContent = currentUserName ? "Покрашено вами: " + items.length : "";
        renderMyStats(body, items);
      } else {
        titleSpan.textContent = "Статистика страницы";
        if (stats.runKeys.size > 0) {
          subtitle.textContent = "Прогонов на странице: " + stats.runKeys.size;
        } else if (stats.isActualization && stats.tableCount > 0) {
          subtitle.textContent = "Таблиц на странице: " + stats.tableCount;
        } else {
          subtitle.textContent = "";
        }
        renderPageStats(body, stats);
      }
      body.scrollTop = 0;
    }

    render(mode);
  }

  // ===== Плавающая панель «Мои в разборе» =====
  //
  // Живёт только в главном документе (content script зарегистрирован с allFrames: false),
  // поэтому position: fixed прибит к окну, а не к iframe редактора. Ячейки при этом
  // ищутся и в главном документе, и в iframe — через collectPageStatsAll().

  // Расширение перезагрузили, а страницу — нет: chrome.runtime.id пропадает,
  // а обращения к storage либо бросают TypeError, либо реджектят промис
  function isExtensionAlive() {
    return !!(chrome.runtime && chrome.runtime.id);
  }

  // Панель переживает потерю контекста молча: положение просто не сохранится
  function saveDockState() {
    if (!isExtensionAlive()) return;
    try {
      const saving = chrome.storage.local.set({ [DOCK_STATE_KEY]: dockState });
      // set() возвращает промис — без catch его отказ всплыл бы как unhandled rejection
      if (saving && typeof saving.catch === "function") saving.catch(() => {});
    } catch (e) {
      // Extension context invalidated
    }
  }

  // Мои жёлтые ячейки в том же порядке, что и в «Статистике страницы»:
  // взятые в разбор раньше — первыми
  function collectMyInProgress() {
    if (!currentUserName) return [];
    return collectPageStatsAll().inProgress
      .filter((item) => item.painter === currentUserName)
      .sort(compareByPaintTime);
  }

  function getToastStack() {
    let stack = document.querySelector(".rhelper-toast-stack");
    if (!stack) {
      stack = document.createElement("div");
      stack.className = "rhelper-toast-stack";
      document.body.appendChild(stack);
    }
    return stack;
  }

  function cleanupToastStack() {
    const stack = document.querySelector(".rhelper-toast-stack");
    if (stack && stack.childElementCount === 0) {
      stack.remove();
    }
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (err) {
        // Fallback ниже для HTTP / отсутствия фокуса / ограничений Clipboard API
      }
    }
    const prevActive = document.activeElement;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (err) {
      ok = false;
    }
    ta.remove();
    if (prevActive && typeof prevActive.focus === "function") {
      try {
        prevActive.focus({ preventScroll: true });
      } catch (err) {
        // ignore
      }
    }
    return ok;
  }

  function removeAuthToast() {
    clearTimeout(authToastTimeout);
    authToastTimeout = null;
    if (authToastEl) {
      authToastEl.remove();
      authToastEl = null;
      cleanupToastStack();
    }
  }

  function showAuthToast() {
    removeAuthToast();

    const toast = document.createElement("div");
    toast.className = "rhelper-limit-toast";
    R.applyThemeToElement(toast);

    const body = document.createElement("div");
    body.className = "rhelper-limit-toast-body";

    const title = document.createElement("div");
    title.className = "rhelper-limit-toast-title";
    title.textContent = "Не удалось определить пользователя Jira";
    body.appendChild(title);

    const text = document.createElement("div");
    text.className = "rhelper-limit-toast-text";
    text.textContent = "Проверьте авторизацию в Jira или обновите страницу и повторите попытку.";
    body.appendChild(text);

    toast.appendChild(body);

    const btn = document.createElement("button");
    btn.className = "rhelper-limit-toast-btn";
    btn.type = "button";
    btn.textContent = "Понятно";
    btn.addEventListener("click", removeAuthToast);
    toast.appendChild(btn);

    getToastStack().appendChild(toast);
    authToastEl = toast;
    authToastTimeout = setTimeout(removeAuthToast, LIMIT_TOAST_TIMEOUT);
  }

  function removeTakeoverToast(cell) {
    const entry = takeoverToasts.get(cell);
    if (!entry) return;
    clearTimeout(entry.timeout);
    entry.el.remove();
    takeoverToasts.delete(cell);
    cleanupToastStack();
  }

  function clearAllTakeoverToasts() {
    for (const cell of [...takeoverToasts.keys()]) {
      removeTakeoverToast(cell);
    }
  }

  function showTakeoverToast(cell, prevPainter, originalSnapshot, appliedSnapshot) {
    // Для одной ячейки — максимум один тост
    if (takeoverToasts.has(cell)) {
      removeTakeoverToast(cell);
    }
    // Не больше TAKEOVER_TOAST_MAX одновременно видимых предупреждений
    while (takeoverToasts.size >= TAKEOVER_TOAST_MAX) {
      const oldestCell = takeoverToasts.keys().next().value;
      removeTakeoverToast(oldestCell);
    }

    const toast = document.createElement("div");
    toast.className = "rhelper-limit-toast rhelper-takeover-toast";
    R.applyThemeToElement(toast);

    const body = document.createElement("div");
    body.className = "rhelper-limit-toast-body";

    const title = document.createElement("div");
    title.className = "rhelper-limit-toast-title";
    title.textContent = "Вы изменили чужую заливку";
    body.appendChild(title);

    const rawLabel = (cell.textContent || "").trim();
    const cellLabel = rawLabel.length > 60 ? rawLabel.slice(0, 60) + "…" : rawLabel;

    const text = document.createElement("div");
    text.className = "rhelper-limit-toast-text";
    if (cellLabel) {
      text.appendChild(document.createTextNode("Ячейку "));
      const link = document.createElement("a");
      link.className = "rhelper-takeover-cell-link";
      link.href = "#";
      link.textContent = cellLabel;
      link.title = "Показать ячейку на странице";
      link.addEventListener("click", (e) => {
        e.preventDefault();
        if (cell && cell.isConnected) scrollToCellElement(cell);
      });
      text.appendChild(link);
      text.appendChild(document.createTextNode(" ранее закрасил "));
    } else {
      text.appendChild(document.createTextNode("Эту ячейку ранее закрасил "));
    }
    const userSpan = document.createElement("span");
    userSpan.className = "rhelper-takeover-user-copy";
    userSpan.textContent = prevPainter;
    userSpan.title = "Копировать логин в буфер";
    let userCopiedTimer = null;
    userSpan.addEventListener("click", (e) => {
      e.stopPropagation();
      copyTextToClipboard(prevPainter).then((ok) => {
        if (!ok) return;
        userSpan.textContent = "Скопировано!";
        clearTimeout(userCopiedTimer);
        userCopiedTimer = setTimeout(() => {
          userSpan.textContent = prevPainter;
        }, 1000);
      });
    });
    text.appendChild(userSpan);
    const tailNode = document.createTextNode(
      ". Уведомите коллегу или нажмите «Отмена», если это было по ошибке."
    );
    text.appendChild(tailNode);
    body.appendChild(text);

    toast.appendChild(body);

    const actions = document.createElement("div");
    actions.className = "rhelper-takeover-toast-actions";

    const entry = {
      el: toast,
      timeout: null,
      hovered: false,
      originalSnapshot,
      appliedSnapshot,
      startTimer: null,
    };
    let closeDelay = TAKEOVER_TOAST_TIMEOUT;
    const startTimer = () => {
      if (takeoverToasts.get(cell) !== entry) return;
      clearTimeout(entry.timeout);
      entry.timeout = setTimeout(() => {
        if (takeoverToasts.get(cell) === entry) removeTakeoverToast(cell);
      }, closeDelay);
    };
    entry.startTimer = startTimer;

    const undoBtn = document.createElement("button");
    undoBtn.className = "rhelper-limit-toast-btn rhelper-takeover-undo-btn";
    undoBtn.type = "button";
    undoBtn.textContent = "Отмена";
    undoBtn.addEventListener("click", () => {
      if (!cell || !cell.isConnected || !isEditorContext(cell)) {
        title.textContent = "Не удалось отменить";
        tailNode.textContent = ". Ячейка больше недоступна в редакторе.";
        undoBtn.remove();
        closeDelay = 4000;
        startTimer();
        return;
      }
      if (!sameCellPaint(snapshotCellPaint(cell), entry.appliedSnapshot)) {
        title.textContent = "Не удалось отменить";
        tailNode.textContent = ". Ячейка уже была изменена после вашей покраски.";
        undoBtn.remove();
        closeDelay = 4000;
        startTimer();
        return;
      }
      restoreCellPaint(cell, entry.originalSnapshot);
      scheduleDockUpdate();
      removeTakeoverToast(cell);
    });
    actions.appendChild(undoBtn);

    const closeBtn = document.createElement("button");
    closeBtn.className = "rhelper-limit-toast-btn rhelper-takeover-close-btn";
    closeBtn.type = "button";
    closeBtn.textContent = "×";
    closeBtn.title = "Закрыть";
    closeBtn.addEventListener("click", () => removeTakeoverToast(cell));
    actions.appendChild(closeBtn);

    toast.appendChild(actions);

    toast.addEventListener("mouseenter", () => {
      entry.hovered = true;
      clearTimeout(entry.timeout);
      entry.timeout = null;
    });
    toast.addEventListener("mouseleave", () => {
      entry.hovered = false;
      startTimer();
    });

    takeoverToasts.set(cell, entry);
    getToastStack().appendChild(toast);
    startTimer();
  }

  function removeLimitToast() {
    clearTimeout(limitToastTimeout);
    limitToastTimeout = null;
    if (limitToastEl) {
      limitToastEl.remove();
      limitToastEl = null;
      cleanupToastStack();
    }
  }

  function showLimitToast(count) {
    removeLimitToast();

    const toast = document.createElement("div");
    toast.className = "rhelper-limit-toast";
    R.applyThemeToElement(toast);

    // Заголовок с текстом — в своей колонке, чтобы заголовок центрировался по тексту,
    // а не по всему тосту вместе с кнопкой
    const body = document.createElement("div");
    body.className = "rhelper-limit-toast-body";

    const title = document.createElement("div");
    title.className = "rhelper-limit-toast-title";
    title.textContent = "Много ячеек в разборе!";
    body.appendChild(title);

    const text = document.createElement("div");
    text.className = "rhelper-limit-toast-text";
    text.textContent = "У вас в разборе " + count + " " +
      pluralRu(count, "ячейка", "ячейки", "ячеек") +
      ". Рекомендуется не больше " + IN_PROGRESS_LIMIT + ".";
    body.appendChild(text);

    toast.appendChild(body);

    const btn = document.createElement("button");
    btn.className = "rhelper-limit-toast-btn";
    btn.type = "button";
    btn.textContent = "Понятно";
    btn.addEventListener("click", removeLimitToast);
    toast.appendChild(btn);

    getToastStack().appendChild(toast);
    limitToastEl = toast;
    limitToastTimeout = setTimeout(removeLimitToast, LIMIT_TOAST_TIMEOUT);
  }

  // Напоминаем на каждую покраску сверх порога, но именно на покраску, а не на любой
  // пересчёт: updateDock() зовут ещё и ретраи после инициализации, и attachIframe(),
  // и «Статистика страницы» — проверка на «больше порога» выдавала бы тост на каждый
  // из них. Поэтому сравниваем с прошлым счётом и говорим только о росте.
  function checkInProgressLimit(items) {
    const count = items.length;
    const prev = lastCount;

    // Точку отсчёта задаём по первому непустому пересчёту. Ноль здесь неотличим от
    // «считать ещё нечего»: collectMyInProgress() отдаёт пустой список, пока не ответил
    // getCurrentUser, а attachIframe() зовёт пересчёт, едва у iframe появился body —
    // задолго до того, как редактор отрисует таблицы. Взяв такой ноль за базу, мы бы
    // объявили ростом первое же появление уже накрашенных ячеек и показали напоминание
    // на странице, где пользователь ничего не красил.
    if (prev === null) {
      if (count > 0) lastCount = count;
      return;
    }

    lastCount = count;
    if (count <= IN_PROGRESS_LIMIT) {
      removeLimitToast();
      return;
    }
    if (count > prev) showLimitToast(count);
  }

  function removeDock() {
    if (dockEl) {
      dockEl.remove();
      dockEl = null;
    }
  }

  // Страница открыта в режиме редактирования, если появился iframe с телом TinyMCE —
  // тот же признак, по которому isEditorContext() решает, писать ли историю покраски.
  function isEditorPage() {
    for (const iframe of document.querySelectorAll("iframe")) {
      try {
        const body = iframe.contentDocument && iframe.contentDocument.body;
        if (body && body.classList.contains("mce-content-body")) return true;
      } catch (e) {
        // Cross-origin iframe, ignore
      }
    }
    return false;
  }

  function scheduleDockUpdate() {
    clearTimeout(dockUpdateTimeout);
    dockUpdateTimeout = setTimeout(updateDock, DOCK_UPDATE_DELAY);
  }

  function buildDockButton(className, text, title, onClick) {
    const btn = document.createElement("button");
    btn.className = "rhelper-dock-btn " + className;
    btn.type = "button";
    btn.textContent = text;
    btn.title = title;
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  function buildDock() {
    const dock = document.createElement("div");
    dock.className = "rhelper-dock";
    R.applyThemeToElement(dock);

    const head = document.createElement("div");
    head.className = "rhelper-dock-head";
    head.title = "Перетащите, чтобы переставить панель";

    const dot = document.createElement("span");
    dot.className = "rhelper-dock-dot";
    head.appendChild(dot);

    const title = document.createElement("span");
    title.className = "rhelper-dock-title";
    title.textContent = "Мои в разборе";
    head.appendChild(title);

    const count = document.createElement("span");
    count.className = "rhelper-dock-count";
    head.appendChild(count);

    // Надпись и подсказка зависят от состояния — их проставит applyDockCollapsed()
    const collapseBtn = buildDockButton("rhelper-dock-collapse", "−", "Свернуть", () => {
      dockState.collapsed = !dockState.collapsed;
      saveDockState();
      applyDockCollapsed();
      positionDock(); // свёрнутая панель уже развёрнутой — правый предел сдвинулся
    });
    head.appendChild(collapseBtn);

    head.appendChild(buildDockButton("rhelper-dock-close", "×", "Скрыть панель (вернуть — в панели расширения)", () => {
      dockState.hidden = true;
      saveDockState();
      removeDock();
    }));

    dock.appendChild(head);

    const list = document.createElement("div");
    list.className = "rhelper-dock-list";
    dock.appendChild(list);

    dock._count = count;
    dock._list = list;
    dock._collapseBtn = collapseBtn;

    makeDockDraggable(dock, head);
    return dock;
  }

  function applyDockCollapsed() {
    if (!dockEl) return;
    dockEl.classList.toggle("rhelper-dock-is-collapsed", !!dockState.collapsed);
    dockEl._collapseBtn.textContent = dockState.collapsed ? "+" : "−";
    dockEl._collapseBtn.title = dockState.collapsed ? "Развернуть" : "Свернуть";
  }

  // Держит панель в пределах окна. Сверху предела нет (0), чтобы её можно было
  // поставить вплотную к штатным панелям Confluence; снизу оставляем видимой шапку.
  // Ширину можно передать: при перетаскивании она не меняется, и повторное чтение
  // offsetWidth после записи style заставляло бы браузер пересчитывать раскладку на каждый шаг.
  function clampDockPosition(left, top, width) {
    // Ширина плавающая (панель ужимается по номерам), поэтому меряем фактическую
    const dockWidth = width === undefined ? dockEl.offsetWidth : width;
    const maxLeft = Math.max(DOCK_MARGIN, window.innerWidth - dockWidth - DOCK_MARGIN);
    const maxTop = Math.max(0, window.innerHeight - DOCK_HEAD_KEEP);
    return {
      left: Math.min(Math.max(left, DOCK_MARGIN), maxLeft),
      top: Math.min(Math.max(top, 0), maxTop),
    };
  }

  // Ставит панель по сохранённой позиции, а если её нет — в правый верхний угол.
  // Сохранённая позиция могла остаться от другого размера окна, поэтому её тоже подрезаем.
  function positionDock() {
    if (!dockEl) return;
    // left === null означает «прижать к правому краю» — Infinity подрежется до максимума
    const { left, top } = clampDockPosition(
      dockState.left === null ? Infinity : dockState.left,
      dockState.top === null ? DOCK_DEFAULT_TOP : dockState.top
    );
    dockEl.style.left = left + "px";
    dockEl.style.top = top + "px";
  }

  // Перетаскивание на Pointer Events с захватом указателя: с mousemove на документе
  // панель отставала от курсора, стоило увести его на iframe редактора или за окно —
  // события доставались iframe, а mouseup там же терялся, и перетаскивание залипало.
  // setPointerCapture адресует все события ручке, пока кнопка не отпущена.
  function makeDockDraggable(dock, handle) {
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest(".rhelper-dock-btn")) return;
      e.preventDefault();
      const rect = dock.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;
      dock.classList.add("rhelper-dock-dragging");
      handle.setPointerCapture(e.pointerId);

      const onMove = (ev) => {
        // Подрезаем здесь же, иначе в storage уедет позиция за краем экрана.
        // Ширину берём из замера на старте — она за время перетаскивания не меняется
        const pos = clampDockPosition(ev.clientX - offsetX, ev.clientY - offsetY, rect.width);
        dockState.left = pos.left;
        dockState.top = pos.top;
        // Пишем стиль напрямую, а не через positionDock(): тот снова замерил бы
        // offsetWidth, и чтение вперемешку с записью упёрлось бы в пересчёт раскладки
        dock.style.left = pos.left + "px";
        dock.style.top = pos.top + "px";
      };
      // Захват снимается браузером сам на pointerup/pointercancel — остаётся убрать слушатели
      const onUp = () => {
        handle.removeEventListener("pointermove", onMove);
        handle.removeEventListener("pointerup", onUp);
        handle.removeEventListener("pointercancel", onUp);
        dock.classList.remove("rhelper-dock-dragging");
        saveDockState();
      };
      handle.addEventListener("pointermove", onMove);
      handle.addEventListener("pointerup", onUp);
      handle.addEventListener("pointercancel", onUp);
    });
  }

  // Панель минималистичная: только кликабельные номера, без подсказок при наведении.
  // Стенд, время в разборе и комментарий строки показывает «Статистика страницы».
  function renderDockList(items) {
    const list = dockEl._list;
    // Список пересобирается целиком на каждый пересчёт — место прокрутки возвращаем сами
    const scrollTop = list.scrollTop;
    list.textContent = "";

    dockEl._count.textContent = items.length;
    dockEl._count.classList.toggle("rhelper-dock-count-over", items.length > IN_PROGRESS_LIMIT);

    // Колонок не больше, чем самих номеров: пустые треки держали бы ширину панели
    const columns = Math.max(1, Math.min(items.length, DOCK_COLUMNS));
    list.style.gridTemplateColumns = `repeat(${columns}, minmax(50px, max-content))`;

    for (const item of items) {
      const num = document.createElement("a");
      num.className = "rhelper-dock-num";
      num.href = "#";
      num.textContent = item.number;
      num.addEventListener("click", (e) => {
        e.preventDefault();
        scrollToCellElement(item.cell);
      });
      list.appendChild(num);
    }

    list.scrollTop = scrollTop;
  }

  function updateDock() {
    clearTimeout(dockUpdateTimeout);
    dockUpdateTimeout = null;
    if (!dockStateLoaded) return;
    // Панель нужна только при разборе, то есть в режиме редактирования страницы
    if (!isEditorPage()) {
      removeDock();
      removeLimitToast();
      removeAuthToast();
      clearAllTakeoverToasts();
      removeColorPalette();
      return;
    }

    const items = collectMyInProgress();
    // Напоминание о лимите живёт отдельно от панели: её могли свернуть или закрыть
    // крестиком, а у закрывших панель разбор как раз копится незаметнее всего
    checkInProgressLimit(items);

    if (dockState.hidden || items.length === 0) {
      removeDock();
      return;
    }

    if (!dockEl) dockEl = buildDock();
    // Confluence перерисовывает body — панель могло вынести вместе с ним
    if (!document.body.contains(dockEl)) document.body.appendChild(dockEl);

    applyDockCollapsed();
    renderDockList(items);
    // Позиционируем после отрисовки: от числа номеров зависит ширина, а от неё —
    // насколько панель можно сдвинуть вправо. Иначе прижатая к правому краю
    // панель вылезала бы за окно по мере добавления ячеек.
    positionDock();
  }

  async function initDock() {
    try {
      if (isExtensionAlive()) {
        const data = await chrome.storage.local.get(DOCK_STATE_KEY);
        if (data[DOCK_STATE_KEY]) Object.assign(dockState, data[DOCK_STATE_KEY]);
      }
    } catch (e) {
      // Extension context invalidated — работаем с состоянием по умолчанию
    }
    dockStateLoaded = true;
    await ensureCurrentUser();
    // Несколько попыток: пока таблицы не отрисованы, список пуст и панели нет,
    // а вручную её позвать нечем — остаётся ждать покраски ячейки.
    // Как только панель построилась, оставшиеся попытки становятся холостыми.
    for (const delay of DOCK_RETRY_DELAYS) {
      setTimeout(() => {
        if (!dockEl) updateDock();
      }, delay);
    }
  }

  initDock();
  window.addEventListener("resize", positionDock);

  // Панель расширения включает/выключает док через storage. Реагируем только на
  // смену видимости: позицию и свёрнутость пишем отсюда же, и перерисовывать
  // список на каждое перетаскивание не нужно.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes[DOCK_STATE_KEY]) return;
    const next = changes[DOCK_STATE_KEY].newValue || {};

    // Сброс положения из дебаг-меню: свои записи при перетаскивании всегда числа,
    // поэтому null здесь означает именно сброс, а не эхо собственного сохранения
    if (next.top === null && next.left === null && (dockState.top !== null || dockState.left !== null)) {
      dockState.top = null;
      dockState.left = null;
      positionDock();
    }

    if (!!next.hidden === !!dockState.hidden) return;
    dockState.hidden = !!next.hidden;
    updateDock();
  });

  // ===== Message listener for popup =====

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.action === "getPageTestRunKeys") {
      const keys = collectTestRunKeys(document);
      forEachIframeDoc((doc) => collectTestRunKeys(doc, keys));
      sendResponse({ keys: Array.from(keys) });
    }

    if (message.action === "showPageStats") {
      showPageStatsPopup(message.mode === "mine" ? "mine" : "all");
      // Заодно запасной способ поднять панель, если при загрузке таблиц ещё не было
      scheduleDockUpdate();
      sendResponse({ ok: true });
    }

    if (message.action === "scrollToCell") {
      // Один номер повторяется в строке по стендам (а на страницах актуализации ключ
      // теоретически может встретиться в двух таблицах). Сначала отбираем только свои жёлтые
      // ячейки с нужным ключом и прогоном, затем уточняем по координатам (или по таблице+колонке,
      // если при совместном редактировании сдвинулись строки). При неоднозначности не прыгаем
      // к первому попавшемуся дубликату.
      const targetRunKey = message.testRunKey || "";
      const candidates = collectMyInProgress().filter((item) =>
        item.number === message.cellNumber && (item.testRunKey || "") === targetRunKey);
      const hasPos = Number.isInteger(message.tableIdx) &&
        Number.isInteger(message.rowIdx) &&
        Number.isInteger(message.colIdx);

      let target = null;
      if (hasPos) {
        target = candidates.find((item) =>
          item.tableIdx === message.tableIdx &&
          item.rowIdx === message.rowIdx &&
          item.colIdx === message.colIdx) || null;
        if (!target) {
          const sameCol = candidates.filter((item) =>
            item.tableIdx === message.tableIdx && item.colIdx === message.colIdx);
          if (sameCol.length === 1) target = sameCol[0];
        }
      }
      if (!target && candidates.length === 1) {
        target = candidates[0];
      }

      if (target) scrollToCellElement(target.cell);
      sendResponse({ found: !!target });
    }

    if (message.action === "getInProgressCells") {
      (async () => {
        const username = await ensureCurrentUser();
        if (!username) {
          sendResponse({ username: null, cells: [] });
          return;
        }
        // Тот же источник, что и у панели на странице, — иначе счётчики расходятся
        sendResponse({
          username,
          cells: collectMyInProgress().map((item) => ({
            number: item.number,
            testRunKey: item.testRunKey || "",
            columnLabel: item.columnLabel || item.tableTitle || "",
            tableIdx: item.tableIdx,
            rowIdx: item.rowIdx,
            colIdx: item.colIdx,
          })),
        });
      })();
      return true;
    }
  });
})();
