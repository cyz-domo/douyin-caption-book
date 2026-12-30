const STORAGE_KEYS = {
  fontSize: "dybook_font_size",
  theme: "dybook_theme",
  indent: "dybook_indent",
  fontFamily: "dybook_font_family",
  commentFilter: "dybook_comment_filter",
  collectionView: "dybook_collection_view",
  collectionSort: "dybook_collection_sort",
  settingsGuideSeen: "dybook_settings_guide_seen",
  lastRead: "dybook_last_read",
  guestProgress: "dybook_guest_progress",
};

const state = {
  articles: [],
  currentArticle: null,
  currentChapterIdx: 0,
  fontSize: parseInt(localStorage.getItem(STORAGE_KEYS.fontSize) || "18", 10),
  theme: localStorage.getItem(STORAGE_KEYS.theme) || "paper",
  indent: localStorage.getItem(STORAGE_KEYS.indent) !== "false",
  fontFamily: localStorage.getItem(STORAGE_KEYS.fontFamily) || "serif",
  tocOpen: window.innerWidth > 900,
  continueDismissed: false,
  commentFilter: localStorage.getItem(STORAGE_KEYS.commentFilter) === "author" ? "author" : "all",
  collectionView: localStorage.getItem(STORAGE_KEYS.collectionView) === "list" ? "list" : "grid",
  collectionSort: localStorage.getItem(STORAGE_KEYS.collectionSort) === "desc" ? "desc" : "asc",
  expandedReplyIds: new Set(),
  chapterCache: new Map(),
  chapterInflight: new Map(),
  chapterRenderSeq: 0,
  readerSession: {
    authenticated: false,
    registration_enabled: false,
    email_configured: false,
    turnstile_enabled: false,
    turnstile_sitekey: "",
    user: null,
  },
  turnstileWidgets: {
    login: { id: null, token: "" },
    register: { id: null, token: "" },
    reset: { id: null, token: "" },
  },
  turnstileScriptPromise: null,
  cloudProgress: new Map(),
  cloudSyncTimer: null,
  sendCodeTimers: { register: null, reset_password: null },
};

const RING_CIRCUMFERENCE = 125.66;
const topbar = document.getElementById("topbar");
const mainContent = document.getElementById("mainContent");
const readProgress = document.getElementById("readProgress");
const backToTopBtn = document.getElementById("backToTopBtn");
const backToTopRing = document.getElementById("backToTopRing");

const typoTrigger = document.getElementById("typoTrigger");
const typoPopover = document.getElementById("typoPopover");
const settingsGuide = document.getElementById("settingsGuide");

if (typoTrigger) {
  typoTrigger.addEventListener("click", () => hideSettingsGuide(true));
}

function maybeShowSettingsGuide() {
  if (!settingsGuide || !document.body.classList.contains("is-reading")) return;
  if (localStorage.getItem(STORAGE_KEYS.settingsGuideSeen) === "1") return;
  settingsGuide.classList.remove("hidden");
  document.body.classList.add("has-guide");
  if (typoTrigger) typoTrigger.classList.add("guide-highlight");
}

function hideSettingsGuide(markSeen = false) {
  if (settingsGuide) settingsGuide.classList.add("hidden");
  document.body.classList.remove("has-guide");
  if (typoTrigger) typoTrigger.classList.remove("guide-highlight");
  if (markSeen) {
    try {
      localStorage.setItem(STORAGE_KEYS.settingsGuideSeen, "1");
    } catch (_) {}
  }
}

function dismissSettingsGuide() {
  hideSettingsGuide(true);
}

function openSettingsFromGuide() {
  hideSettingsGuide(true);
  if (!typoPopover) return;
  if (supportsPopover) {
    try {
      typoPopover.showPopover();
    } catch (_) {
      typoPopover.classList.add("popover-open");
    }
  } else {
    typoPopover.classList.add("popover-open");
  }
}

/* Popover fallback for browsers lacking native Popover API */
const supportsPopover = Object.hasOwn(HTMLElement.prototype, "popover");
if (!supportsPopover) {
  document.querySelectorAll("[popovertarget]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const target = document.getElementById(btn.getAttribute("popovertarget"));
      if (!target) return;
      const willOpen = !target.classList.contains("popover-open");
      closeAllPopovers();
      if (willOpen) target.classList.add("popover-open");
    });
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("[popover]") && !e.target.closest("[popovertarget]")) {
      closeAllPopovers();
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeAllPopovers();
  });
}

function closeAllPopovers() {
  document.querySelectorAll("[popover]").forEach((el) => {
    if (supportsPopover && el.matches(":popover-open")) {
      try {
        el.hidePopover();
      } catch (_) {}
    }
    el.classList.remove("popover-open");
  });
}

function hasOpenPopover() {
  return Array.from(document.querySelectorAll("[popover]")).some((el) =>
    supportsPopover ? el.matches(":popover-open") : el.classList.contains("popover-open")
  );
}

/* Reading progress bar + back-to-top ring + scroll-state fallback */
const supportsScrollState = CSS.supports("container-type", "scroll-state");
const reducedMotionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
let lastScrollY = window.scrollY;
let lastSaveScrollAt = 0;

if (!supportsScrollState) {
  const sentinel = document.getElementById("scrollSentinel");
  if (sentinel && "IntersectionObserver" in window) {
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        document.body.classList.toggle("is-scrolled", !entry.isIntersecting);
      });
    });
    observer.observe(sentinel);
  }
}

backToTopBtn.addEventListener("focusout", (e) => {
  if (!e.relatedTarget && mainContent) {
    mainContent.focus({ preventScroll: true });
  }
});

function scrollToTop() {
  window.scrollTo({
    top: 0,
    behavior: reducedMotionQuery.matches ? "auto" : "smooth",
  });
}

function updateReadingProgress(pct) {
  const clamped = Math.max(0, Math.min(100, pct));
  readProgress.style.width = `${clamped.toFixed(1)}%`;
  if (backToTopRing) {
    const offset = RING_CIRCUMFERENCE * (1 - clamped / 100);
    backToTopRing.style.strokeDashoffset = offset.toFixed(2);
  }
}

function resetReadingProgress() {
  readProgress.style.width = "0%";
  if (backToTopRing) {
    backToTopRing.style.strokeDashoffset = String(RING_CIRCUMFERENCE);
  }
}

window.addEventListener(
  "scroll",
  () => {
    const doc = document.documentElement;
    const maxScroll = Math.max(0, doc.scrollHeight - window.innerHeight);
    const y = Math.max(0, Math.min(window.scrollY, maxScroll));

    if (document.body.classList.contains("is-reading")) {
      const ratio = maxScroll > 0 ? Math.min(1, y / maxScroll) : 0;
      const pct = maxScroll > 0 ? ratio * 100 : 100;
      updateReadingProgress(pct);

      const now = Date.now();
      if (state.currentArticle && now - lastSaveScrollAt >= 600) {
        lastSaveScrollAt = now;
        saveLastRead(state.currentArticle, state.currentChapterIdx, ratio);
      }

      if (!supportsScrollState) {
        if (y !== lastScrollY && !hasOpenPopover()) {
          topbar.classList.toggle("is-hidden", y > lastScrollY && y > topbar.offsetHeight + 16);
        }
      }
    } else {
      resetReadingProgress();
      topbar.classList.remove("is-hidden");
    }
    lastScrollY = y;
  },
  { passive: true }
);

/* Browser Back / Forward history sync */
window.addEventListener("popstate", () => {
  const params = new URLSearchParams(window.location.search);
  const aid = params.get("article");
  if (aid) {
    const hasChapter = params.has("chapter");
    const ch = parseInt(params.get("chapter") || "0", 10);
    openArticle(parseInt(aid, 10), Number.isFinite(ch) ? ch : 0, false, "none", !hasChapter);
  } else {
    backToLibrary(true);
  }
});

/* Keyboard navigation inside reader */
document.addEventListener("keydown", (e) => {
  if (!document.body.classList.contains("is-reading")) return;
  if (e.target.closest("input, textarea, select, [contenteditable]")) return;
  if (e.key === "ArrowLeft") goChapter(-1);
  if (e.key === "ArrowRight") goChapter(1);
});

function getCurrentChapter() {
  if (!state.currentArticle) return null;
  const chapters = state.currentArticle.chapters || [];
  return chapters[state.currentChapterIdx] || chapters[0] || null;
}

function applyTypography() {
  const themeClass = `theme-${state.theme}`;
  document.documentElement.className = themeClass;
  document.body.classList.remove("theme-paper", "theme-green", "theme-dark");
  document.body.classList.add(themeClass);

  const prose = document.getElementById("readerProse");
  prose.style.fontSize = `${state.fontSize}px`;
  prose.classList.toggle("indented", state.indent);
  prose.classList.toggle("font-sans", state.fontFamily === "sans");

  document.getElementById("fontSizeVal").textContent = `${state.fontSize}px`;
  document.querySelectorAll(".swatch[data-theme]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.theme === state.theme);
  });
  document.querySelectorAll(".seg-btn[data-font]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.font === state.fontFamily);
  });
  const indentBtn = document.getElementById("indentToggleBtn");
  indentBtn.classList.toggle("active", state.indent);
  indentBtn.setAttribute("aria-checked", String(state.indent));
  document.querySelectorAll("#readerComments .seg-btn[data-filter]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.filter === state.commentFilter);
  });
}

function changeFontSize(delta) {
  state.fontSize = Math.min(24, Math.max(14, state.fontSize + delta));
  localStorage.setItem(STORAGE_KEYS.fontSize, String(state.fontSize));
  applyTypography();
}

function changeTheme(theme) {
  state.theme = theme;
  localStorage.setItem(STORAGE_KEYS.theme, theme);
  applyTypography();
}

function changeFontFamily(family) {
  state.fontFamily = family;
  localStorage.setItem(STORAGE_KEYS.fontFamily, family);
  applyTypography();
}

function toggleIndent() {
  state.indent = !state.indent;
  localStorage.setItem(STORAGE_KEYS.indent, String(state.indent));
  applyTypography();
}

function loadGuestProgressMap() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.guestProgress);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveGuestProgressRecord(record) {
  try {
    localStorage.setItem(STORAGE_KEYS.lastRead, JSON.stringify(record));
    const map = loadGuestProgressMap();
    map[String(record.articleId)] = record;
    localStorage.setItem(STORAGE_KEYS.guestProgress, JSON.stringify(map));
  } catch (_) {}
}

function collectGuestProgressItems() {
  const map = loadGuestProgressMap();
  const last = loadLastRead();
  if (last && last.articleId && !map[String(last.articleId)]) {
    map[String(last.articleId)] = last;
  }
  return Object.values(map)
    .filter((r) => r && r.articleId)
    .map((r) => ({
      article_id: Number(r.articleId),
      chapter_idx: Number(r.chapterIdx || 0),
      chapter_title: String(r.chapterTitle || ""),
      scroll_ratio: Number(r.scrollRatio || 0),
      updated_at: Number(r.updatedAt || Date.now()),
    }));
}

function normalizeCloudProgressItem(it) {
  return {
    articleId: Number(it.article_id),
    chapterIdx: Number(it.chapter_idx || 0),
    title: it.title || "",
    chapterTitle: it.chapter_title || "",
    scrollRatio: Math.max(0, Math.min(1, Number(it.scroll_ratio) || 0)),
    updatedAt: Number(it.updated_at || 0),
    authorName: it.author_name || "",
    coverPath: it.cover_path || "",
    chapterCount: Number(it.chapter_count || 0),
  };
}

function setCloudProgressItems(items) {
  state.cloudProgress = new Map();
  (items || []).forEach((raw) => {
    const norm = normalizeCloudProgressItem(raw);
    if (norm.articleId) state.cloudProgress.set(norm.articleId, norm);
  });
}

function getLatestProgress() {
  if (state.readerSession.authenticated && state.cloudProgress.size > 0) {
    let latest = null;
    state.cloudProgress.forEach((item) => {
      if (!latest || (item.updatedAt || 0) > (latest.updatedAt || 0)) {
        latest = item;
      }
    });
    if (latest) return latest;
  }
  return loadLastRead();
}

function getArticleProgress(articleId) {
  const aid = Number(articleId);
  if (state.readerSession.authenticated) {
    return state.cloudProgress.get(aid) || null;
  }
  const map = loadGuestProgressMap();
  if (map[String(aid)]) return map[String(aid)];
  const last = loadLastRead();
  return last && Number(last.articleId) === aid ? last : null;
}

function pushCloudProgressNow(record, useBeacon = false) {
  if (!state.readerSession.authenticated || !record || !record.articleId) return;
  const payload = JSON.stringify({
    chapter_idx: Number(record.chapterIdx || 0),
    chapter_title: String(record.chapterTitle || ""),
    scroll_ratio: Number(record.scrollRatio || 0),
    updated_at: Number(record.updatedAt || Date.now()),
  });
  const url = `/api/reader/progress/${record.articleId}`;
  if (useBeacon && navigator.sendBeacon) {
    const blob = new Blob([payload], { type: "application/json" });
    navigator.sendBeacon(url, blob);
    return;
  }
  fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: payload,
    keepalive: Boolean(useBeacon),
  }).catch(() => {});
}

function saveLastRead(article, chapterIdx, scrollRatio = 0, immediate = false) {
  if (!article) return;
  const chapters = article.chapters || [];
  const ch = chapters[chapterIdx] || chapters[0];
  const record = {
    articleId: article.id,
    chapterIdx,
    title: article.title,
    chapterTitle: chapters.length > 1 && ch ? ch.display_title || ch.title || "" : "",
    scrollRatio: Math.max(0, Math.min(1, Number(scrollRatio) || 0)),
    updatedAt: Date.now(),
  };
  if (state.readerSession.authenticated) {
    const existing = state.cloudProgress.get(Number(article.id));
    state.cloudProgress.set(Number(article.id), {
      ...(existing || {}),
      ...record,
      authorName: article.author_name || existing?.authorName || "",
      coverPath: article.cover_path || existing?.coverPath || "",
      chapterCount: chapters.length || existing?.chapterCount || 0,
    });
    if (immediate) {
      if (state.cloudSyncTimer) {
        clearTimeout(state.cloudSyncTimer);
        state.cloudSyncTimer = null;
      }
      pushCloudProgressNow(record, false);
    } else if (!state.cloudSyncTimer) {
      state.cloudSyncTimer = setTimeout(() => {
        state.cloudSyncTimer = null;
        const latest = state.cloudProgress.get(Number(article.id));
        if (latest) pushCloudProgressNow(latest, false);
      }, 2500);
    }
    return;
  }
  saveGuestProgressRecord(record);
}

function flushCurrentScrollProgress(useBeacon = false) {
  if (!document.body.classList.contains("is-reading") || !state.currentArticle) return;
  const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, window.scrollY / maxScroll)) : 0;
  if (state.readerSession.authenticated && useBeacon) {
    const chapters = state.currentArticle.chapters || [];
    const ch = chapters[state.currentChapterIdx] || chapters[0];
    const record = {
      articleId: state.currentArticle.id,
      chapterIdx: state.currentChapterIdx,
      chapterTitle: chapters.length > 1 && ch ? ch.display_title || ch.title || "" : "",
      scrollRatio: ratio,
      updatedAt: Date.now(),
    };
    if (state.cloudSyncTimer) {
      clearTimeout(state.cloudSyncTimer);
      state.cloudSyncTimer = null;
    }
    pushCloudProgressNow(record, true);
    return;
  }
  saveLastRead(state.currentArticle, state.currentChapterIdx, ratio, true);
}

function loadLastRead() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.lastRead);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.articleId ? parsed : null;
  } catch (_) {
    return null;
  }
}

window.addEventListener("pagehide", () => {
  flushCurrentScrollProgress(true);
});

function dismissContinueBar() {
  state.continueDismissed = true;
  document.getElementById("continueBar").classList.add("hidden");
}

function switchChromeMode(mode) {
  const reading = mode === "reader";
  const inCollection = mode === "collection";
  const inLibrary = mode === "library";
  document.body.classList.toggle("is-reading", reading);
  document.getElementById("navLibraryLeft").classList.toggle("hidden", !inLibrary);
  document.getElementById("navLibraryRight").classList.toggle("hidden", !inLibrary);
  document.getElementById("navReaderLeft").classList.toggle("hidden", inLibrary);
  document.getElementById("navReaderRight").classList.toggle("hidden", !reading);
  document.getElementById("view-library").classList.toggle("active", inLibrary);
  document.getElementById("view-collection").classList.toggle("active", inCollection);
  document.getElementById("view-reader").classList.toggle("active", reading);
  if (inCollection) {
    document.getElementById("tocToggleBtn").classList.add("hidden");
    document.getElementById("collectionOverviewBtn").classList.add("hidden");
  }
  if (!reading) {
    hideSettingsGuide(false);
  }
  topbar.classList.remove("is-hidden");
  closeAllPopovers();
}

function backToLibrary(fromPopState = false) {
  flushCurrentScrollProgress();
  switchChromeMode("library");
  resetReadingProgress();
  if (!fromPopState && window.location.search.includes("article=")) {
    history.pushState(null, "", "/");
  }
  renderArticles();
  window.scrollTo({ top: 0, behavior: "auto" });
}

async function api(url) {
  const res = await fetch(url);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.detail || `请求失败 (${res.status})`);
  return data;
}

async function loadArticles() {
  const data = await api("/api/articles");
  state.articles = data.articles || [];
  renderArticles();
  const params = new URLSearchParams(window.location.search);
  const aid = params.get("article");
  if (aid) {
    const hasChapter = params.has("chapter");
    const ch = parseInt(params.get("chapter") || "0", 10);
    openArticle(parseInt(aid, 10), Number.isFinite(ch) ? ch : 0, false, "replace", !hasChapter);
  }
}

function onSearchInput() {
  const input = document.getElementById("searchInput");
  const hasVal = Boolean((input.value || "").trim());
  document.getElementById("searchBox").classList.toggle("has-value", hasVal);
  document.getElementById("searchClearBtn").classList.toggle("hidden", !hasVal);
  renderArticles();
}

function clearSearch() {
  const input = document.getElementById("searchInput");
  input.value = "";
  onSearchInput();
  input.focus();
}

function formatWordCount(n) {
  if (!n || n <= 0) return "";
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万字`;
  return `${n.toLocaleString("zh-CN")} 字`;
}

function buildCoverInner(article, eager = false) {
  if (article.cover_path) {
    const attrs = eager
      ? 'fetchpriority="high" decoding="async"'
      : 'loading="lazy" decoding="async"';
    return `<img src="${escapeHtml(article.cover_path)}" alt="${escapeHtml(article.title)}" ${attrs} />`;
  }
  return `
    <div class="book-cover-fallback">
      <span class="fallback-mark">简介书</span>
      <span class="fallback-title">${escapeHtml(article.title)}</span>
      <span class="fallback-author">${escapeHtml(article.author_name || "佚名")}</span>
    </div>`;
}

function renderContinueBar() {
  const bar = document.getElementById("continueBar");
  const last = getLatestProgress();
  if (!last || state.continueDismissed) {
    bar.classList.add("hidden");
    return;
  }
  const matched = state.articles.find((a) => a.id === last.articleId);
  if (!matched) {
    bar.classList.add("hidden");
    return;
  }
  const subParts = [];
  if (last.chapterTitle) subParts.push(`第 ${last.chapterIdx + 1} 章 · ${last.chapterTitle}`);
  else if (matched.author_name) subParts.push(matched.author_name);
  if (last.scrollRatio >= 0.05) subParts.push(`已读 ${Math.round(last.scrollRatio * 100)}%`);
  bar.innerHTML = `
    <button class="continue-main" type="button" onclick="openArticle(${matched.id}, ${last.chapterIdx || 0}, true)">
      <svg class="ic ic-sm continue-icon" aria-hidden="true"><use href="#ic-bookmark" /></svg>
      <div class="continue-text">
        <span class="continue-title">${escapeHtml(matched.title)}</span>
        ${subParts.length ? `<span class="continue-sub">${escapeHtml(subParts.join(" · "))}</span>` : ""}
      </div>
      <span class="continue-cta">
        <span>继续阅读</span>
        <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-arrow-right" /></svg>
      </span>
    </button>
    <button class="icon-btn icon-btn-sm" type="button" onclick="dismissContinueBar()" title="关闭" aria-label="关闭继续阅读提示">
      <svg class="ic" aria-hidden="true"><use href="#ic-x" /></svg>
    </button>
  `;
  bar.classList.remove("hidden");
}

function renderHero(article) {
  const hero = document.getElementById("heroSection");
  if (!article) {
    hero.classList.add("hidden");
    hero.innerHTML = "";
    return;
  }
  const eyebrowTag = article.chapter_count > 1 ? `${article.chapter_count} 章合集` : "精选开卷";
  const words = formatWordCount(article.word_count);
  hero.innerHTML = `
    <div class="hero-book" role="button" tabindex="0" onclick="openArticle(${article.id}, 0, false, 'push', true)" onkeydown="onCardKey(event, ${article.id})">
      <div class="book-cover-3d">${buildCoverInner(article, true)}</div>
      <div class="hero-body">
        <div class="hero-eyebrow">
          <span class="eyebrow-tag">${eyebrowTag}</span>
        </div>
        <h1 class="hero-title">${escapeHtml(article.title)}</h1>
        <div class="hero-meta">
          <span>${escapeHtml(article.author_name || "佚名")}</span>
          <span class="meta-item">
            <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-clock" /></svg>
            约 ${article.read_minutes || 1} 分钟
          </span>
          ${words ? `<span>${words}</span>` : ""}
        </div>
        ${article.excerpt ? `<blockquote class="hero-excerpt">${escapeHtml(article.excerpt)}</blockquote>` : ""}
        <span class="hero-cta">
          开卷
          <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-arrow-right" /></svg>
        </span>
      </div>
    </div>
  `;
  hero.classList.remove("hidden");
}

function onCardKey(e, articleId) {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    openArticle(articleId, 0, false, "push", true);
  }
}

function renderArticles() {
  const q = (document.getElementById("searchInput").value || "").trim().toLowerCase();
  const filtered = state.articles.filter(
    (a) =>
      !q ||
      (a.title || "").toLowerCase().includes(q) ||
      (a.author_name || "").toLowerCase().includes(q) ||
      (a.excerpt || "").toLowerCase().includes(q)
  );

  const hero = document.getElementById("heroSection");
  const continueBar = document.getElementById("continueBar");
  const shelfHeader = document.getElementById("shelfHeader");
  const shelfTitle = document.getElementById("shelfTitle");
  const shelfCount = document.getElementById("shelfCount");
  const grid = document.getElementById("articlesGrid");

  if (!q && filtered.length) {
    renderContinueBar();
    renderHero(filtered[0]);
    shelfTitle.textContent = "书架";
    shelfCount.textContent = `${filtered.length} 册`;
    shelfHeader.classList.remove("hidden");
  } else {
    continueBar.classList.add("hidden");
    hero.classList.add("hidden");
    hero.innerHTML = "";
    if (q) {
      shelfTitle.textContent = "检索结果";
      shelfCount.textContent = `${filtered.length} 册`;
      shelfHeader.classList.remove("hidden");
    } else {
      shelfHeader.classList.add("hidden");
    }
  }

  if (!filtered.length) {
    grid.innerHTML = `
      <div class="empty-state">
        <svg class="ic ic-lg" aria-hidden="true"><use href="#ic-book" /></svg>
        <p>${q ? "未找到匹配的书目" : "书架暂时空着"}</p>
        ${q ? `<button class="empty-link" type="button" onclick="clearSearch()">清除检索</button>` : ""}
      </div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((a) => {
      const chapterBadge = a.chapter_count > 1 ? `<span class="cover-badge">${a.chapter_count}章</span>` : "";
      const badgesHtml = chapterBadge ? `<div class="cover-badges">${chapterBadge}</div>` : "";
      const excerptOverlay = a.excerpt
        ? `<div class="cover-excerpt-overlay"><span>${escapeHtml(a.excerpt)}</span></div>`
        : "";
      const metaText = `${a.author_name || "佚名"} · 约 ${a.read_minutes || 1} 分钟`;
      return `
        <article class="book-card" role="button" tabindex="0" onclick="openArticle(${a.id}, 0, false, 'push', true)" onkeydown="onCardKey(event, ${a.id})">
          <div class="book-stage">
            <div class="book-cover-3d">
              ${buildCoverInner(a)}
              ${badgesHtml}
              ${excerptOverlay}
            </div>
            <div class="book-ledge" aria-hidden="true"></div>
          </div>
          <div class="book-info">
            <h3 class="book-title">${escapeHtml(a.title)}</h3>
            <div class="book-meta">${escapeHtml(metaText)}</div>
          </div>
        </article>`;
    })
    .join("");
}

function restoreScrollPosition(targetRatio) {
  const doScroll = () => {
    const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    if (maxScroll <= 0) return;
    window.scrollTo({
      top: Math.round(targetRatio * maxScroll),
      behavior: reducedMotionQuery.matches ? "auto" : "smooth",
    });
  };
  const coverEl = document.getElementById("readerCover");
  if (coverEl && !coverEl.classList.contains("hidden") && !coverEl.complete) {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      requestAnimationFrame(() => requestAnimationFrame(doScroll));
    };
    coverEl.addEventListener("load", finish, { once: true });
    coverEl.addEventListener("error", finish, { once: true });
    setTimeout(finish, 350);
  } else {
    requestAnimationFrame(() => requestAnimationFrame(doScroll));
  }
}

async function loadChapterDetail(articleId, chapterIdx) {
  const key = `${articleId}:${chapterIdx}`;
  if (state.chapterCache.has(key)) {
    return state.chapterCache.get(key);
  }
  if (state.chapterInflight.has(key)) {
    return state.chapterInflight.get(key);
  }
  const promise = api(`/api/articles/${articleId}/chapters/${chapterIdx}`)
    .then((data) => {
      const chap = data.chapter;
      state.chapterCache.set(key, chap);
      if (
        state.currentArticle &&
        state.currentArticle.id === articleId &&
        Array.isArray(state.currentArticle.chapters) &&
        state.currentArticle.chapters[chapterIdx]
      ) {
        state.currentArticle.chapters[chapterIdx] = {
          ...state.currentArticle.chapters[chapterIdx],
          ...chap,
          loaded: true,
        };
      }
      return chap;
    })
    .finally(() => {
      state.chapterInflight.delete(key);
    });
  state.chapterInflight.set(key, promise);
  return promise;
}

function prefetchChapter(articleId, chapterIdx) {
  const total = state.currentArticle?.id === articleId
    ? (state.currentArticle.chapters || []).length
    : 0;
  if (chapterIdx < 0 || (total && chapterIdx >= total)) return;
  const key = `${articleId}:${chapterIdx}`;
  if (state.chapterCache.has(key) || state.chapterInflight.has(key)) return;
  loadChapterDetail(articleId, chapterIdx).catch(() => {});
}

async function renderChapterAsync(targetRatio = 0) {
  const art = state.currentArticle;
  if (!art) return;
  const chapters = art.chapters || [];
  const idx = state.currentChapterIdx;
  const seq = ++state.chapterRenderSeq;
  const current = chapters[idx];
  const key = `${art.id}:${idx}`;

  if (current && !current.loaded && state.chapterCache.has(key)) {
    chapters[idx] = { ...current, ...state.chapterCache.get(key), loaded: true };
  }

  if (chapters[idx]?.loaded) {
    renderReader(targetRatio);
    if (targetRatio > 0) restoreScrollPosition(targetRatio);
    prefetchChapter(art.id, idx + 1);
    return;
  }

  // Render header/nav/sidebar immediately while fetching chapter body
  renderReaderShell(chapters[idx]);
  document.getElementById("readerProse").innerHTML = `<p style="color: var(--muted);">正在加载本章内容…</p>`;
  document.getElementById("readerComments").classList.add("hidden");
  document.getElementById("readerCover").classList.add("hidden");

  try {
    const loaded = await loadChapterDetail(art.id, idx);
    if (seq !== state.chapterRenderSeq) return;
    if (!state.currentArticle || state.currentArticle.id !== art.id) return;
    if (state.currentArticle.chapters[idx]) {
      state.currentArticle.chapters[idx] = {
        ...state.currentArticle.chapters[idx],
        ...loaded,
        loaded: true,
      };
    }
    renderReader(targetRatio);
    if (targetRatio > 0) restoreScrollPosition(targetRatio);
    prefetchChapter(art.id, idx + 1);
  } catch (err) {
    if (seq !== state.chapterRenderSeq) return;
    document.getElementById("readerProse").innerHTML =
      `<p style="color: var(--muted);">加载章节失败：${escapeHtml(err.message || "网络异常")}</p>`;
  }
}

async function openArticle(
  articleId,
  chapterIdx = 0,
  restoreScroll = false,
  historyMode = "push",
  preferOverview = false
) {
  const prevLast = restoreScroll ? getArticleProgress(articleId) : null;
  if (!state.currentArticle || state.currentArticle.id !== articleId) {
    const data = await api(`/api/articles/${articleId}?summary=1`);
    state.currentArticle = data.article;
  }
  const chapters = state.currentArticle.chapters || [];
  if (preferOverview && chapters.length > 1) {
    resetReadingProgress();
    switchChromeMode("collection");
    renderCollection();
    const query = `/?article=${articleId}`;
    if (historyMode === "push") {
      history.pushState({ articleId, view: "collection" }, "", query);
    } else if (historyMode === "replace") {
      history.replaceState({ articleId, view: "collection" }, "", query);
    }
    window.scrollTo({ top: 0, behavior: "auto" });
    const last = getArticleProgress(articleId);
    const resumeIdx =
      last && last.articleId === articleId && last.chapterIdx >= 0 && last.chapterIdx < chapters.length
        ? last.chapterIdx
        : 0;
    setTimeout(() => prefetchChapter(articleId, resumeIdx), 250);
    return;
  }

  state.currentChapterIdx = Math.max(0, Math.min(chapterIdx, Math.max(0, chapters.length - 1)));
  state.tocOpen = chapters.length > 1 && window.innerWidth > 900;
  const targetRatio =
    restoreScroll &&
    prevLast &&
    prevLast.articleId === articleId &&
    (prevLast.chapterIdx || 0) === state.currentChapterIdx &&
    prevLast.scrollRatio > 0.03
      ? prevLast.scrollRatio
      : 0;

  switchChromeMode("reader");
  applyTypography();

  const query =
    chapters.length > 1 || state.currentChapterIdx > 0
      ? `/?article=${articleId}&chapter=${state.currentChapterIdx}`
      : `/?article=${articleId}`;
  if (historyMode === "push") {
    history.pushState({ articleId, chapterIdx: state.currentChapterIdx }, "", query);
  } else if (historyMode === "replace") {
    history.replaceState({ articleId, chapterIdx: state.currentChapterIdx }, "", query);
  }

  if (targetRatio <= 0) {
    resetReadingProgress();
    window.scrollTo({ top: 0, behavior: "auto" });
  }
  await renderChapterAsync(targetRatio);
}

function openCollectionOverview() {
  if (!state.currentArticle) return;
  flushCurrentScrollProgress();
  resetReadingProgress();
  switchChromeMode("collection");
  renderCollection();
  history.pushState({ articleId: state.currentArticle.id, view: "collection" }, "", `/?article=${state.currentArticle.id}`);
  window.scrollTo({ top: 0, behavior: "auto" });
}

function openCollectionChapter(idx, restoreScroll = false) {
  if (!state.currentArticle) return;
  const prevLast = restoreScroll ? getArticleProgress(state.currentArticle.id) : null;
  const chapters = state.currentArticle.chapters || [];
  state.currentChapterIdx = Math.max(0, Math.min(idx, Math.max(0, chapters.length - 1)));
  state.tocOpen = chapters.length > 1 && window.innerWidth > 900;
  const targetRatio =
    restoreScroll &&
    prevLast &&
    prevLast.articleId === state.currentArticle.id &&
    (prevLast.chapterIdx || 0) === state.currentChapterIdx &&
    prevLast.scrollRatio > 0.03
      ? prevLast.scrollRatio
      : 0;

  switchChromeMode("reader");
  applyTypography();
  history.pushState(
    { articleId: state.currentArticle.id, chapterIdx: state.currentChapterIdx },
    "",
    `/?article=${state.currentArticle.id}&chapter=${state.currentChapterIdx}`
  );
  if (targetRatio <= 0) {
    resetReadingProgress();
    window.scrollTo({ top: 0, behavior: "auto" });
  }
  renderChapterAsync(targetRatio);
}

function setCollectionView(view) {
  state.collectionView = view === "list" ? "list" : "grid";
  localStorage.setItem(STORAGE_KEYS.collectionView, state.collectionView);
  renderCollectionChapters();
}

function toggleCollectionSort() {
  state.collectionSort = state.collectionSort === "desc" ? "asc" : "desc";
  localStorage.setItem(STORAGE_KEYS.collectionSort, state.collectionSort);
  renderCollectionChapters();
}

function getChapterWordCount(ch) {
  if (Number.isFinite(ch?.word_count)) return ch.word_count;
  return String(ch?.display_content || "").replace(/\s+/g, "").length;
}

function chapterExcerpt(ch, maxLen = 72) {
  if (ch?.excerpt && !ch?.display_content) return ch.excerpt;
  const flat = String(ch?.display_content || ch?.excerpt || ch?.raw_desc || "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return flat.length > maxLen ? `${flat.slice(0, maxLen).replace(/[，。；：、\s]+$/, "")}…` : flat;
}

function renderCollection() {
  const art = state.currentArticle;
  if (!art) return;
  const chapters = art.chapters || [];
  document.getElementById("readerNavTitle").textContent = art.title;

  const totalWords = Number.isFinite(art.total_words)
    ? art.total_words
    : chapters.reduce((sum, ch) => sum + getChapterWordCount(ch), 0);
  const totalMins = Math.max(1, Math.round(totalWords / 350));
  const last = getArticleProgress(art.id);
  const hasResume = last && last.articleId === art.id && last.chapterIdx >= 0 && last.chapterIdx < chapters.length;
  const resumeIdx = hasResume ? last.chapterIdx : 0;
  const ctaText = hasResume ? `继续第 ${resumeIdx + 1} 章` : "开始阅读";

  document.getElementById("collectionHero").innerHTML = `
    <div class="book-cover-3d">${buildCoverInner(art, true)}</div>
    <div class="collection-hero-body">
      <div class="hero-eyebrow">
        <span class="eyebrow-tag">合集 · 共 ${chapters.length} 章</span>
      </div>
      <h1 class="collection-title">${escapeHtml(art.title)}</h1>
      <div class="hero-meta">
        <span>${escapeHtml(art.author_name || "佚名")}</span>
        <span class="meta-item">
          <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-clock" /></svg>
          约 ${totalMins} 分钟
        </span>
        ${totalWords ? `<span>${formatWordCount(totalWords)}</span>` : ""}
      </div>
      <button class="hero-cta" type="button" style="border:none;cursor:pointer;" onclick="openCollectionChapter(${resumeIdx}, ${hasResume ? "true" : "false"})">
        ${ctaText}
        <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-arrow-right" /></svg>
      </button>
    </div>
  `;

  const searchEl = document.getElementById("chapSearchInput");
  if (searchEl) searchEl.value = "";
  renderCollectionChapters();
}

function renderCollectionChapters() {
  const art = state.currentArticle;
  if (!art) return;
  const chapters = art.chapters || [];
  const q = ((document.getElementById("chapSearchInput")?.value) || "").trim().toLowerCase();
  const last = getArticleProgress(art.id);
  const lastChapIdx = last && last.articleId === art.id ? last.chapterIdx : -1;

  document.querySelectorAll(".seg-btn[data-cview]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.cview === state.collectionView);
  });
  const sortBtn = document.getElementById("chapSortBtn");
  if (sortBtn) {
    sortBtn.classList.toggle("active", state.collectionSort === "desc");
    sortBtn.title = state.collectionSort === "desc" ? "当前倒序（点击切为正序）" : "当前正序（点击切为倒序）";
  }

  let items = chapters.map((ch, idx) => ({ ch, idx }));
  if (q) {
    items = items.filter(
      ({ ch }) =>
        (ch.display_title || ch.title || "").toLowerCase().includes(q) ||
        (ch.excerpt || "").toLowerCase().includes(q) ||
        (ch.display_content || "").toLowerCase().includes(q)
    );
  }
  if (state.collectionSort === "desc") {
    items.reverse();
  }

  const countEl = document.getElementById("collectionResultCount");
  if (countEl) countEl.textContent = q ? `${items.length} / ${chapters.length} 章` : `${chapters.length} 章`;

  const container = document.getElementById("collectionChapters");
  if (!items.length) {
    container.className = "chap-grid";
    container.innerHTML = `<div class="empty-state"><p>未找到匹配章节</p></div>`;
    return;
  }

  if (state.collectionView === "list") {
    container.className = "chap-list";
    container.innerHTML = items
      .map(({ ch, idx }) => {
        const num = String(idx + 1).padStart(String(chapters.length).length < 3 ? 2 : 3, "0");
        const title = ch.display_title || ch.title || `第 ${idx + 1} 章`;
        const words = getChapterWordCount(ch);
        const mins = Math.max(1, Math.round(words / 350));
        const icons = ch.comment_count ? `<span>${ch.comment_count}</span>` : "";
        return `
          <button class="chap-row ${idx === lastChapIdx ? "is-last-read" : ""}" type="button" onclick="openCollectionChapter(${idx})">
            <span class="chap-row-num">${num}</span>
            <span class="chap-row-title">${escapeHtml(title)}</span>
            <span class="chap-row-meta">${icons}<span>${mins}分</span></span>
          </button>`;
      })
      .join("");
  } else {
    container.className = "chap-grid";
    container.innerHTML = items
      .map(({ ch, idx }) => {
        const num = idx + 1;
        const title = ch.display_title || ch.title || `第 ${num} 章`;
        const words = getChapterWordCount(ch);
        const mins = Math.max(1, Math.round(words / 350));
        const exc = ch.excerpt || chapterExcerpt(ch, 68);
        const cmtIcon = ch.comment_count
          ? `<span class="meta-item"><svg class="ic ic-sm" aria-hidden="true"><use href="#ic-message" /></svg>${ch.comment_count}</span>`
          : "";
        const lastBadge = idx === lastChapIdx ? `<span>上次读到</span>` : "";
        return `
          <button class="chap-card ${idx === lastChapIdx ? "is-last-read" : ""}" type="button" onclick="openCollectionChapter(${idx})">
            <div class="chap-card-num"><span>第 ${num} 章</span>${lastBadge}</div>
            <h3 class="chap-card-title">${escapeHtml(title)}</h3>
            ${exc ? `<p class="chap-card-excerpt">${escapeHtml(exc)}</p>` : ""}
            <div class="chap-card-meta">
              <span>约 ${mins} 分钟</span>
              ${words ? `<span>${words} 字</span>` : ""}
              ${cmtIcon}
            </div>
          </button>`;
      })
      .join("");
  }
}

function renderChapterSidebar() {
  const art = state.currentArticle;
  if (!art) return;
  const chapters = art.chapters || [];
  const q = ((document.getElementById("tocSearchInput")?.value) || "").trim().toLowerCase();
  const listEl = document.getElementById("chapterNavList");
  const items = chapters
    .map((c, idx) => ({ c, idx }))
    .filter(({ c }) => !q || (c.display_title || c.title || "").toLowerCase().includes(q));
  listEl.innerHTML = items.length
    ? items
        .map(
          ({ c, idx }) => `
            <button class="chap-nav-item ${idx === state.currentChapterIdx ? "active" : ""}" type="button" onclick="selectChapter(${idx})">
              ${idx + 1}. ${escapeHtml(c.display_title || c.title)}
            </button>`
        )
        .join("")
    : `<div class="muted" style="font-size:0.8rem;padding:8px 10px;">无匹配章节</div>`;
}

function toggleToc(forceState) {
  const chapters = state.currentArticle?.chapters || [];
  if (chapters.length <= 1) return;
  state.tocOpen = typeof forceState === "boolean" ? forceState : !state.tocOpen;
  syncTocVisibility();
}

function syncTocVisibility() {
  const chapters = state.currentArticle?.chapters || [];
  const hasChapters = chapters.length > 1;
  const sidebar = document.getElementById("chapterSidebar");
  const tocBtn = document.getElementById("tocToggleBtn");
  const overviewBtn = document.getElementById("collectionOverviewBtn");
  if (overviewBtn) overviewBtn.classList.toggle("hidden", !hasChapters);
  tocBtn.classList.toggle("hidden", !hasChapters);
  tocBtn.classList.toggle("active", hasChapters && state.tocOpen);
  tocBtn.setAttribute("aria-expanded", String(hasChapters && state.tocOpen));
  sidebar.classList.toggle("hidden", !hasChapters || !state.tocOpen);
}

function renderReaderShell(ch) {
  const art = state.currentArticle;
  if (!art) return;
  const chapters = art.chapters || [];

  document.getElementById("readerTitle").textContent = art.title;
  document.getElementById("readerNavTitle").textContent = art.title;
  document.getElementById("readerMeta").textContent = [
    art.author_name || "",
    art.subtitle || "",
    chapters.length > 1 ? `共 ${chapters.length} 章` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const hasChapters = chapters.length > 1;
  const chapterBar = document.getElementById("chapterBar");
  const readerFoot = document.getElementById("readerFoot");
  const prevBot = document.getElementById("prevChapBotBtn");
  const nextBot = document.getElementById("nextChapBotBtn");
  const endMark = document.getElementById("endMark");

  syncTocVisibility();
  readerFoot.classList.toggle("has-pager", hasChapters);
  endMark.classList.toggle("is-counter", hasChapters);
  if (hasChapters) {
    chapterBar.classList.remove("hidden");
    prevBot.classList.remove("hidden");
    nextBot.classList.remove("hidden");
    endMark.textContent = `${state.currentChapterIdx + 1} / ${chapters.length}`;

    renderChapterSidebar();
    document.getElementById("chapterTitle").textContent = `${state.currentChapterIdx + 1}. ${(ch && (ch.display_title || ch.title)) || ""}`;
    document.getElementById("chapCounterTop").textContent = `${state.currentChapterIdx + 1} / ${chapters.length}`;

    const atFirst = state.currentChapterIdx === 0;
    const atLast = state.currentChapterIdx >= chapters.length - 1;
    document.getElementById("prevChapTopBtn").disabled = atFirst;
    document.getElementById("nextChapTopBtn").disabled = atLast;
    prevBot.disabled = atFirst;
    nextBot.disabled = atLast;
  } else {
    chapterBar.classList.add("hidden");
    prevBot.classList.add("hidden");
    nextBot.classList.add("hidden");
    endMark.textContent = "· 完 ·";
  }
}

function renderReader(initialScrollRatio = 0) {
  const art = state.currentArticle;
  if (!art) return;
  const chapters = art.chapters || [];
  const ch = chapters[state.currentChapterIdx] || chapters[0];
  renderReaderShell(ch);
  if (!ch) return;

  saveLastRead(art, state.currentChapterIdx, initialScrollRatio);

  const sourceLink = document.getElementById("readerSourceLink");
  if (sourceLink) {
    if (/^https?:\/\//i.test(ch.source_url || "")) {
      sourceLink.href = ch.source_url;
      sourceLink.classList.remove("hidden");
    } else {
      sourceLink.removeAttribute("href");
      sourceLink.classList.add("hidden");
    }
  }

  const coverSrc = ch.cover_path || (ch.images && ch.images[0]) || "";
  const coverEl = document.getElementById("readerCover");
  if (coverSrc) {
    coverEl.src = coverSrc;
    coverEl.classList.remove("hidden");
  } else {
    coverEl.classList.add("hidden");
  }

  const body = ch.display_content || "";
  const paragraphs = body
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  document.getElementById("readerProse").innerHTML = paragraphs.length
    ? paragraphs.map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br/>")}</p>`).join("")
    : `<p style="color: var(--muted);">（暂无正文内容）</p>`;

  state.expandedReplyIds.clear();
  renderComments(ch);
  maybeShowSettingsGuide();
}

function formatCommentCount(n) {
  const num = Number(n) || 0;
  if (num >= 10000) return `${(num / 10000).toFixed(1)}万`;
  return num > 0 ? String(num) : "";
}

function formatCommentTime(ts) {
  if (!ts) return "";
  const d = new Date(ts * 1000);
  const now = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() === now.getFullYear() ? `${mm}-${dd}` : `${d.getFullYear()}-${mm}-${dd}`;
}

function setCommentFilter(mode) {
  state.commentFilter = mode === "author" ? "author" : "all";
  localStorage.setItem(STORAGE_KEYS.commentFilter, state.commentFilter);
  document.querySelectorAll("#readerComments .seg-btn[data-filter]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.filter === state.commentFilter);
  });
  const ch = getCurrentChapter();
  if (ch) renderComments(ch);
}

function toggleCommentReplies(cid) {
  if (state.expandedReplyIds.has(cid)) state.expandedReplyIds.delete(cid);
  else state.expandedReplyIds.add(cid);
  const ch = getCurrentChapter();
  if (ch) renderComments(ch);
}

function renderCommentRow(c, isReply = false) {
  const name = c.user_nickname || "读者";
  const initial = escapeHtml(Array.from(name)[0] || "读");
  const badges = [
    c.is_pinned ? `<span class="cmt-badge cmt-badge-pin">置顶</span>` : "",
    c.is_author ? `<span class="cmt-badge cmt-badge-author">作者</span>` : "",
    c.author_digged ? `<span class="cmt-badge cmt-badge-digged">作者赞过</span>` : "",
  ]
    .filter(Boolean)
    .join("");
  const replyPrefix =
    isReply && c.reply_to_nickname
      ? `<span class="cmt-reply-target">回复 @${escapeHtml(c.reply_to_nickname)}：</span>`
      : "";
  const dateStr = formatCommentTime(c.create_time);
  const ipStr = c.ip_label ? `<span>${escapeHtml(c.ip_label)}</span>` : "";
  const likesStr = formatCommentCount(c.digg_count);
  const likesHtml = likesStr
    ? `<span class="cmt-likes"><svg class="ic ic-sm" aria-hidden="true"><use href="#ic-heart" /></svg>${likesStr}</span>`
    : "";
  return `
    <div class="cmt-item">
      <span class="cmt-avatar ${isReply ? "cmt-avatar-sm" : ""} ${c.is_author ? "is-author" : ""}" aria-hidden="true">${initial}</span>
      <div class="cmt-body">
        <div class="cmt-user-row">
          <span class="cmt-user ${c.is_author ? "is-author" : ""}">${escapeHtml(name)}</span>
          ${badges}
        </div>
        <p class="cmt-text">${replyPrefix}${escapeHtml(c.text)}</p>
        <div class="cmt-meta">
          ${dateStr ? `<span>${dateStr}</span>` : ""}
          ${ipStr}
          ${likesHtml}
        </div>
      </div>
    </div>`;
}

function renderComments(chapter) {
  const panel = document.getElementById("readerComments");
  const countEl = document.getElementById("commentsCount");
  const listEl = document.getElementById("commentsList");
  const rawComments = (chapter && chapter.comments) || [];

  if (!rawComments.length) {
    panel.classList.add("hidden");
    listEl.innerHTML = "";
    return;
  }

  panel.classList.remove("hidden");
  const totalCount =
    chapter.comment_count ||
    rawComments.reduce((acc, c) => acc + 1 + ((c.replies && c.replies.length) || 0), 0);
  countEl.textContent = `${totalCount}`;

  const onlyAuthor = state.commentFilter === "author";
  const visibleThreads = onlyAuthor
    ? rawComments.filter((c) => c.is_author || (c.replies || []).some((r) => r.is_author))
    : rawComments;

  if (!visibleThreads.length) {
    listEl.innerHTML = `<div class="comments-empty">作者暂无公开评论或回复</div>`;
    return;
  }

  listEl.innerHTML = visibleThreads
    .map((c) => {
      const allReplies = onlyAuthor
        ? (c.replies || []).filter((r) => r.is_author)
        : [...(c.replies || [])];
      const expanded = state.expandedReplyIds.has(c.cid) || onlyAuthor;
      let shownReplies = allReplies;
      let toggleBtn = "";
      if (!expanded && allReplies.length > 2) {
        const authorOnes = allReplies.filter((r) => r.is_author);
        const others = allReplies.filter((r) => !r.is_author);
        shownReplies = [...authorOnes, ...others].slice(0, 2);
        const hiddenCount = allReplies.length - shownReplies.length;
        toggleBtn = `
          <button class="cmt-expand-btn" type="button" data-cid="${escapeHtml(c.cid)}" onclick="toggleCommentReplies(this.dataset.cid)">
            <span>展开其余 ${hiddenCount} 条回复</span>
            <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-chevron-down" /></svg>
          </button>`;
      } else if (!onlyAuthor && allReplies.length > 2 && expanded) {
        toggleBtn = `
          <button class="cmt-expand-btn expanded" type="button" data-cid="${escapeHtml(c.cid)}" onclick="toggleCommentReplies(this.dataset.cid)">
            <span>收起回复</span>
            <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-chevron-down" /></svg>
          </button>`;
      }

      const repliesHtml = allReplies.length
        ? `<div class="cmt-replies">${shownReplies.map((r) => renderCommentRow(r, true)).join("")}${toggleBtn}</div>`
        : "";
      return `<div class="cmt-thread">${renderCommentRow(c, false)}${repliesHtml}</div>`;
    })
    .join("");
}

function selectChapter(idx) {
  state.currentChapterIdx = idx;
  if (window.innerWidth <= 900) state.tocOpen = false;
  const query = idx > 0 ? `/?article=${state.currentArticle.id}&chapter=${idx}` : `/?article=${state.currentArticle.id}`;
  history.replaceState({ articleId: state.currentArticle.id, chapterIdx: idx }, "", query);
  resetReadingProgress();
  window.scrollTo({ top: 0, behavior: reducedMotionQuery.matches ? "auto" : "smooth" });
  renderChapterAsync(0);
}

function goChapter(delta) {
  if (!state.currentArticle) return;
  const next = state.currentChapterIdx + delta;
  if (next >= 0 && next < state.currentArticle.chapters.length) {
    selectChapter(next);
  }
}

function exportCurrentArticle(format) {
  closeAllPopovers();
  if (!state.currentArticle) return;
  window.open(`/api/articles/${state.currentArticle.id}/export?format=${format}`, "_blank");
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

applyTypography();
initDialogLightDismissFallback();
loadReaderSession();
loadArticles();

/* ---------- Reader Account & Cloud Progress UI ---------- */

function initDialogLightDismissFallback() {
  if ("closedBy" in HTMLDialogElement.prototype) return;
  const isOutside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = isOutside(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && isOutside(e, dialog)) dialog.close();
    });
  });
}

async function readerApi(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.detail || `请求失败 (${res.status})`);
  }
  return data;
}

function updateReaderAuthUI() {
  const authBtn = document.getElementById("readerAuthBtn");
  const accountBtn = document.getElementById("readerAccountBtn");
  const labelEl = document.getElementById("readerAccountLabel");
  const emailEl = document.getElementById("readerMenuEmail");
  const notReadyNote = document.getElementById("readerEmailNotReadyNote");
  const sess = state.readerSession;

  if (!authBtn || !accountBtn) return;

  if (sess.authenticated && sess.user) {
    authBtn.classList.add("hidden");
    accountBtn.classList.remove("hidden");
    const display = sess.user.nickname || (sess.user.email || "").split("@")[0] || "读者";
    if (labelEl) labelEl.textContent = display;
    if (emailEl) emailEl.textContent = sess.user.email || "";
  } else {
    accountBtn.classList.add("hidden");
    authBtn.classList.toggle("hidden", !sess.registration_enabled);
  }

  if (notReadyNote) {
    notReadyNote.classList.toggle("hidden", Boolean(sess.email_configured));
  }
}

async function loadCloudProgressAfterLogin(mergeGuest = false) {
  if (!state.readerSession.authenticated) return;
  try {
    if (mergeGuest) {
      const guestItems = collectGuestProgressItems();
      const data = await readerApi("/api/reader/progress/sync", {
        method: "POST",
        body: JSON.stringify({ items: guestItems }),
      });
      setCloudProgressItems(data.items || []);
    } else {
      const data = await readerApi("/api/reader/progress");
      setCloudProgressItems(data.items || []);
    }
  } catch (_) {}
  renderContinueBar();
  if (document.getElementById("view-collection")?.classList.contains("active")) {
    renderCollection();
  }
}

function ensureTurnstileScript() {
  if (window.turnstile && typeof window.turnstile.render === "function") {
    return Promise.resolve();
  }
  if (state.turnstileScriptPromise) return state.turnstileScriptPromise;
  state.turnstileScriptPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-turnstile-loader="1"]');
    if (existing) {
      existing.addEventListener("load", () => resolve(), { once: true });
      existing.addEventListener("error", () => reject(new Error("Turnstile 加载失败")), { once: true });
      return;
    }
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.dataset.turnstileLoader = "1";
    script.onload = () => resolve();
    script.onerror = () => {
      state.turnstileScriptPromise = null;
      reject(new Error("人机验证组件加载失败"));
    };
    document.head.appendChild(script);
  });
  return state.turnstileScriptPromise;
}

function getTurnstileSlotConfig(slot) {
  if (slot === "register") return { elId: "readerRegTurnstile", action: "send_code" };
  if (slot === "reset") return { elId: "readerResetTurnstile", action: "send_code" };
  return { elId: "readerLoginTurnstile", action: "reader_login" };
}

async function renderReaderTurnstile(slot) {
  const cfg = getTurnstileSlotConfig(slot);
  const el = document.getElementById(cfg.elId);
  if (!el) return;
  const enabled = Boolean(
    state.readerSession.turnstile_enabled && state.readerSession.turnstile_sitekey
  );
  if (!enabled) {
    el.classList.add("hidden");
    return;
  }
  el.classList.remove("hidden");
  const entry = state.turnstileWidgets[slot];
  try {
    await ensureTurnstileScript();
  } catch (err) {
    setReaderAuthMsg(err.message || "人机验证组件加载失败", "error");
    return;
  }
  if (!window.turnstile || typeof window.turnstile.render !== "function") return;
  if (entry.id !== null) {
    if (!entry.token) {
      try { window.turnstile.reset(entry.id); } catch (_) {}
    }
    return;
  }
  entry.id = window.turnstile.render(el, {
    sitekey: state.readerSession.turnstile_sitekey,
    action: cfg.action,
    theme: state.theme === "dark" ? "dark" : "light",
    language: "zh-cn",
    callback: (token) => {
      entry.token = token || "";
    },
    "expired-callback": () => {
      entry.token = "";
    },
    "error-callback": () => {
      entry.token = "";
    },
  });
}

function resetReaderTurnstile(slot) {
  const entry = state.turnstileWidgets[slot];
  if (!entry) return;
  entry.token = "";
  if (entry.id !== null && window.turnstile && typeof window.turnstile.reset === "function") {
    try { window.turnstile.reset(entry.id); } catch (_) {}
  }
}

async function loadReaderSession() {
  try {
    const data = await readerApi("/api/reader/session");
    state.readerSession = {
      authenticated: Boolean(data.authenticated),
      registration_enabled: Boolean(data.registration_enabled),
      email_configured: Boolean(data.email_configured),
      turnstile_enabled: Boolean(data.turnstile_enabled),
      turnstile_sitekey: String(data.turnstile_sitekey || ""),
      user: data.user || null,
    };
    updateReaderAuthUI();
    if (state.readerSession.authenticated) {
      await loadCloudProgressAfterLogin(false);
    }
  } catch (_) {
    // Local mode or offline: keep guest browser behavior silently
  }
}

function setReaderAuthMsg(msg, type = "error") {
  const el = document.getElementById("readerAuthMsg");
  if (!el) return;
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.className = `dialog-msg dialog-msg-${type}`;
  el.classList.remove("hidden");
}

function switchReaderAuthMode(mode) {
  const titles = {
    login: "登录阅读账户",
    register: "注册阅读账户",
    reset: "找回登录密码",
  };
  document.getElementById("readerAuthTitle").textContent = titles[mode] || titles.login;
  document.querySelectorAll(".auth-mode-tabs .seg-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.authMode === mode);
  });
  document.getElementById("readerLoginForm").classList.toggle("hidden", mode !== "login");
  document.getElementById("readerRegisterForm").classList.toggle("hidden", mode !== "register");
  document.getElementById("readerResetForm").classList.toggle("hidden", mode !== "reset");
  setReaderAuthMsg("");
  renderReaderTurnstile(mode === "register" ? "register" : mode === "reset" ? "reset" : "login");
}

function openReaderAuthDialog(mode = "login") {
  closeAllPopovers();
  updateReaderAuthUI();
  const dialog = document.getElementById("readerAuthDialog");
  if (dialog && !dialog.open) dialog.showModal();
  switchReaderAuthMode(mode);
}

function closeReaderAuthDialog() {
  const dialog = document.getElementById("readerAuthDialog");
  if (dialog && dialog.open) dialog.close();
}

function togglePasswordVisibility(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;
  input.type = input.type === "password" ? "text" : "password";
}

function startSendCodeCooldown(purpose, btnId, seconds = 60) {
  const btn = document.getElementById(btnId);
  if (!btn) return;
  if (state.sendCodeTimers[purpose]) {
    clearInterval(state.sendCodeTimers[purpose]);
  }
  let left = seconds;
  btn.disabled = true;
  btn.textContent = `${left}s 后重发`;
  state.sendCodeTimers[purpose] = setInterval(() => {
    left -= 1;
    if (left <= 0) {
      clearInterval(state.sendCodeTimers[purpose]);
      state.sendCodeTimers[purpose] = null;
      btn.disabled = false;
      btn.textContent = "发送验证码";
    } else {
      btn.textContent = `${left}s 后重发`;
    }
  }, 1000);
}

async function sendReaderCode(purpose) {
  const emailInput = document.getElementById(
    purpose === "reset_password" ? "readerResetEmail" : "readerRegEmail"
  );
  const btnId =
    purpose === "reset_password" ? "readerResetSendCodeBtn" : "readerRegSendCodeBtn";
  const slot = purpose === "reset_password" ? "reset" : "register";
  const email = (emailInput?.value || "").trim();
  if (!email) {
    setReaderAuthMsg("请先填写邮箱地址", "error");
    emailInput?.focus();
    return;
  }
  const tsEnabled = Boolean(
    state.readerSession.turnstile_enabled && state.readerSession.turnstile_sitekey
  );
  const tsToken = state.turnstileWidgets[slot]?.token || "";
  if (tsEnabled && !tsToken) {
    setReaderAuthMsg("请先完成人机验证", "error");
    return;
  }
  const btn = document.getElementById(btnId);
  btn.disabled = true;
  btn.textContent = "发送中...";
  setReaderAuthMsg("");
  try {
    const res = await readerApi("/api/reader/send-code", {
      method: "POST",
      body: JSON.stringify({ email, purpose, turnstile_token: tsToken }),
    });
    setReaderAuthMsg(
      res.message || "验证码已发送至邮箱，10 分钟内有效。若未收到，请检查「垃圾箱 / 垃圾邮件」文件夹。",
      "success"
    );
    startSendCodeCooldown(purpose, btnId, 60);
  } catch (err) {
    btn.disabled = false;
    btn.textContent = "发送验证码";
    setReaderAuthMsg(err.message, "error");
  } finally {
    if (tsEnabled) resetReaderTurnstile(slot);
  }
}

async function submitReaderLogin(e) {
  e.preventDefault();
  const tsEnabled = Boolean(
    state.readerSession.turnstile_enabled && state.readerSession.turnstile_sitekey
  );
  const tsToken = state.turnstileWidgets.login?.token || "";
  if (tsEnabled && !tsToken) {
    setReaderAuthMsg("请先完成人机验证", "error");
    return;
  }
  const btn = document.getElementById("readerLoginSubmitBtn");
  btn.disabled = true;
  setReaderAuthMsg("");
  try {
    const data = await readerApi("/api/reader/login", {
      method: "POST",
      body: JSON.stringify({
        email: document.getElementById("readerLoginEmail").value.trim(),
        password: document.getElementById("readerLoginPassword").value,
        turnstile_token: tsToken,
      }),
    });
    state.readerSession.authenticated = true;
    state.readerSession.user = data.user;
    document.getElementById("readerLoginPassword").value = "";
    updateReaderAuthUI();
    closeReaderAuthDialog();
    await loadCloudProgressAfterLogin(true);
  } catch (err) {
    setReaderAuthMsg(err.message, "error");
  } finally {
    btn.disabled = false;
    if (tsEnabled) resetReaderTurnstile("login");
  }
}

async function submitReaderRegister(e) {
  e.preventDefault();
  const btn = document.getElementById("readerRegSubmitBtn");
  btn.disabled = true;
  setReaderAuthMsg("");
  try {
    const data = await readerApi("/api/reader/register", {
      method: "POST",
      body: JSON.stringify({
        email: document.getElementById("readerRegEmail").value.trim(),
        code: document.getElementById("readerRegCode").value.trim(),
        nickname: document.getElementById("readerRegNickname").value.trim(),
        password: document.getElementById("readerRegPassword").value,
      }),
    });
    state.readerSession.authenticated = true;
    state.readerSession.user = data.user;
    document.getElementById("readerRegPassword").value = "";
    document.getElementById("readerRegCode").value = "";
    updateReaderAuthUI();
    closeReaderAuthDialog();
    await loadCloudProgressAfterLogin(true);
  } catch (err) {
    setReaderAuthMsg(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function submitReaderReset(e) {
  e.preventDefault();
  const btn = document.getElementById("readerResetSubmitBtn");
  btn.disabled = true;
  setReaderAuthMsg("");
  try {
    const email = document.getElementById("readerResetEmail").value.trim();
    await readerApi("/api/reader/reset-password", {
      method: "POST",
      body: JSON.stringify({
        email,
        code: document.getElementById("readerResetCode").value.trim(),
        new_password: document.getElementById("readerResetPassword").value,
      }),
    });
    document.getElementById("readerResetPassword").value = "";
    document.getElementById("readerResetCode").value = "";
    document.getElementById("readerLoginEmail").value = email;
    switchReaderAuthMode("login");
    setReaderAuthMsg("密码已重置，请使用新密码登录。", "success");
  } catch (err) {
    setReaderAuthMsg(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function logoutReader() {
  closeAllPopovers();
  try {
    await readerApi("/api/reader/logout", { method: "POST" });
  } catch (_) {}
  state.readerSession.authenticated = false;
  state.readerSession.user = null;
  state.cloudProgress = new Map();
  updateReaderAuthUI();
  renderContinueBar();
  if (document.getElementById("view-collection")?.classList.contains("active")) {
    renderCollection();
  }
}

function formatHistoryTime(ts) {
  if (!ts) return "";
  const d = new Date(Number(ts));
  const diffMin = Math.floor((Date.now() - d.getTime()) / 60000);
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

async function openReaderHistoryDialog() {
  closeAllPopovers();
  if (!state.readerSession.authenticated) {
    openReaderAuthDialog("login");
    return;
  }
  const dialog = document.getElementById("readerHistoryDialog");
  const listEl = document.getElementById("readerHistoryList");
  if (listEl) listEl.innerHTML = `<div class="history-empty">正在加载阅读记录…</div>`;
  if (dialog && !dialog.open) dialog.showModal();
  try {
    const data = await readerApi("/api/reader/progress");
    setCloudProgressItems(data.items || []);
    renderReaderHistoryList();
  } catch (err) {
    if (listEl) listEl.innerHTML = `<div class="history-empty">${escapeHtml(err.message)}</div>`;
  }
}

function closeReaderHistoryDialog() {
  const dialog = document.getElementById("readerHistoryDialog");
  if (dialog && dialog.open) dialog.close();
}

function renderReaderHistoryList() {
  const listEl = document.getElementById("readerHistoryList");
  if (!listEl) return;
  const items = Array.from(state.cloudProgress.values()).sort(
    (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)
  );
  if (!items.length) {
    listEl.innerHTML = `<div class="history-empty">还没有阅读记录，打开任意书目后将自动同步到这里。</div>`;
    return;
  }
  listEl.innerHTML = items
    .map((it) => {
      const thumb = it.coverPath
        ? `<img class="history-thumb" src="${escapeHtml(it.coverPath)}" alt="" loading="lazy" />`
        : `<div class="history-thumb history-thumb-empty">书</div>`;
      const parts = [];
      if (it.authorName) parts.push(it.authorName);
      if (it.chapterCount > 1) {
        parts.push(
          it.chapterTitle
            ? `第 ${it.chapterIdx + 1} 章 · ${it.chapterTitle}`
            : `第 ${it.chapterIdx + 1} / ${it.chapterCount} 章`
        );
      }
      if (it.scrollRatio >= 0.03) parts.push(`已读 ${Math.round(it.scrollRatio * 100)}%`);
      parts.push(formatHistoryTime(it.updatedAt));
      return `
        <div class="history-item">
          <button class="history-main" type="button" onclick="resumeFromHistory(${it.articleId}, ${it.chapterIdx})">
            ${thumb}
            <div class="history-meta">
              <div class="history-title">${escapeHtml(it.title || `书目 #${it.articleId}`)}</div>
              <div class="history-sub">${escapeHtml(parts.filter(Boolean).join(" · "))}</div>
            </div>
          </button>
          <button class="icon-btn icon-btn-sm" type="button" onclick="deleteHistoryItem(${it.articleId})" title="移除此记录" aria-label="移除阅读记录">
            <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-trash" /></svg>
          </button>
        </div>`;
    })
    .join("");
}

function resumeFromHistory(articleId, chapterIdx) {
  closeReaderHistoryDialog();
  openArticle(articleId, chapterIdx || 0, true);
}

async function deleteHistoryItem(articleId) {
  try {
    await readerApi(`/api/reader/progress/${articleId}`, { method: "DELETE" });
    state.cloudProgress.delete(Number(articleId));
    renderReaderHistoryList();
    renderContinueBar();
  } catch (_) {}
}

function setReaderPwdMsg(msg, type = "error") {
  const el = document.getElementById("readerPwdMsg");
  if (!el) return;
  if (!msg) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  el.textContent = msg;
  el.className = `dialog-msg dialog-msg-${type}`;
  el.classList.remove("hidden");
}

function openReaderPasswordDialog() {
  closeAllPopovers();
  if (!state.readerSession.authenticated) {
    openReaderAuthDialog("login");
    return;
  }
  document.getElementById("readerOldPassword").value = "";
  document.getElementById("readerNewPassword").value = "";
  setReaderPwdMsg("");
  const dialog = document.getElementById("readerPasswordDialog");
  if (dialog && !dialog.open) dialog.showModal();
}

function closeReaderPasswordDialog() {
  const dialog = document.getElementById("readerPasswordDialog");
  if (dialog && dialog.open) dialog.close();
}

async function submitReaderChangePassword(e) {
  e.preventDefault();
  const btn = document.getElementById("readerPwdSubmitBtn");
  btn.disabled = true;
  setReaderPwdMsg("");
  try {
    await readerApi("/api/reader/change-password", {
      method: "POST",
      body: JSON.stringify({
        old_password: document.getElementById("readerOldPassword").value,
        new_password: document.getElementById("readerNewPassword").value,
      }),
    });
    document.getElementById("readerOldPassword").value = "";
    document.getElementById("readerNewPassword").value = "";
    setReaderPwdMsg("密码已修改成功！", "success");
    setTimeout(() => {
      closeReaderPasswordDialog();
    }, 900);
  } catch (err) {
    setReaderPwdMsg(err.message, "error");
  } finally {
    btn.disabled = false;
  }
}
