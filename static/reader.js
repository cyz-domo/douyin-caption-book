const STORAGE_KEYS = {
  fontSize: "dybook_font_size",
  theme: "dybook_theme",
  indent: "dybook_indent",
  fontFamily: "dybook_font_family",
  autoPlayBgm: "dybook_autoplay_bgm",
  bgmLoop: "dybook_bgm_loop",
  bgmVolume: "dybook_bgm_volume",
  commentFilter: "dybook_comment_filter",
  collectionView: "dybook_collection_view",
  collectionSort: "dybook_collection_sort",
  settingsGuideSeen: "dybook_settings_guide_seen",
  lastRead: "dybook_last_read",
};

const savedVolume = parseFloat(localStorage.getItem(STORAGE_KEYS.bgmVolume) || "0.8");

const state = {
  articles: [],
  currentArticle: null,
  currentChapterIdx: 0,
  fontSize: parseInt(localStorage.getItem(STORAGE_KEYS.fontSize) || "18", 10),
  theme: localStorage.getItem(STORAGE_KEYS.theme) || "paper",
  indent: localStorage.getItem(STORAGE_KEYS.indent) !== "false",
  fontFamily: localStorage.getItem(STORAGE_KEYS.fontFamily) || "serif",
  autoPlayBgm: localStorage.getItem(STORAGE_KEYS.autoPlayBgm) !== "false",
  bgmLoop: localStorage.getItem(STORAGE_KEYS.bgmLoop) !== "false",
  bgmVolume: Number.isFinite(savedVolume) ? Math.min(1, Math.max(0, savedVolume)) : 0.8,
  tocOpen: window.innerWidth > 900,
  continueDismissed: false,
  commentFilter: localStorage.getItem(STORAGE_KEYS.commentFilter) === "author" ? "author" : "all",
  collectionView: localStorage.getItem(STORAGE_KEYS.collectionView) === "list" ? "list" : "grid",
  collectionSort: localStorage.getItem(STORAGE_KEYS.collectionSort) === "desc" ? "desc" : "asc",
  expandedReplyIds: new Set(),
  chapterCache: new Map(),
  chapterInflight: new Map(),
  chapterRenderSeq: 0,
  pendingAudioUrl: "",
};

const RING_CIRCUMFERENCE = 125.66;
const topbar = document.getElementById("topbar");
const mainContent = document.getElementById("mainContent");
const readProgress = document.getElementById("readProgress");
const backToTopBtn = document.getElementById("backToTopBtn");
const backToTopRing = document.getElementById("backToTopRing");
const audioEl = document.getElementById("bgmAudio");
const miniPlayer = document.getElementById("miniPlayer");
const playerToggleIcon = document.getElementById("playerToggleIcon");
const playerTitle = document.getElementById("playerTitle");
const playerLoopBtn = document.getElementById("playerLoopBtn");
const playerVolume = document.getElementById("playerVolume");
const readerBgmPill = document.getElementById("readerBgmPill");
const readerBgmName = document.getElementById("readerBgmName");

audioEl.loop = state.bgmLoop;
audioEl.volume = state.bgmVolume;
playerVolume.value = String(state.bgmVolume);
playerLoopBtn.classList.toggle("active", state.bgmLoop);
playerLoopBtn.setAttribute("aria-pressed", String(state.bgmLoop));

document.getElementById("playerToggleBtn").addEventListener("click", togglePlayPause);
playerLoopBtn.addEventListener("click", () => {
  state.bgmLoop = !state.bgmLoop;
  audioEl.loop = state.bgmLoop;
  localStorage.setItem(STORAGE_KEYS.bgmLoop, String(state.bgmLoop));
  playerLoopBtn.classList.toggle("active", state.bgmLoop);
  playerLoopBtn.setAttribute("aria-pressed", String(state.bgmLoop));
});
playerVolume.addEventListener("input", () => {
  const v = Math.min(1, Math.max(0, parseFloat(playerVolume.value)));
  if (!Number.isFinite(v)) return;
  state.bgmVolume = v;
  audioEl.volume = v;
  localStorage.setItem(STORAGE_KEYS.bgmVolume, String(v));
});
audioEl.addEventListener("play", syncAudioUI);
audioEl.addEventListener("pause", syncAudioUI);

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

function syncAudioUI() {
  const playing = !audioEl.paused && Boolean(audioEl.src);
  playerToggleIcon.setAttribute("href", playing ? "#ic-pause" : "#ic-play");
  miniPlayer.classList.toggle("is-playing", playing);

  const ch = getCurrentChapter();
  const hasMusic = Boolean(ch && (ch.music_path || ch.has_music));
  if (hasMusic && !playing) {
    readerBgmName.textContent = ch.music_title || "原声音乐";
    readerBgmPill.classList.remove("hidden");
  } else {
    readerBgmPill.classList.add("hidden");
  }
}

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
  const autoPlayBtn = document.getElementById("autoPlayToggleBtn");
  if (autoPlayBtn) {
    autoPlayBtn.classList.toggle("active", state.autoPlayBgm);
    autoPlayBtn.setAttribute("aria-checked", String(state.autoPlayBgm));
  }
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

function toggleAutoPlayBgm() {
  state.autoPlayBgm = !state.autoPlayBgm;
  localStorage.setItem(STORAGE_KEYS.autoPlayBgm, String(state.autoPlayBgm));
  applyTypography();
  if (document.body.classList.contains("is-reading")) {
    const ch = getCurrentChapter();
    if (ch && ch.music_path) {
      if (state.autoPlayBgm && audioEl.paused) {
        if (!audioEl.src && state.pendingAudioUrl) {
          audioEl.src = state.pendingAudioUrl;
        }
        audioEl.play().catch(() => {});
      } else if (!state.autoPlayBgm && !audioEl.paused) {
        audioEl.pause();
      }
      syncAudioUI();
    }
  }
}

function togglePlayPause() {
  if (!audioEl.src && state.pendingAudioUrl) {
    audioEl.src = state.pendingAudioUrl;
  }
  if (!audioEl.src) return;
  if (audioEl.paused) audioEl.play().catch(() => {});
  else audioEl.pause();
}

function playChapterMusic(chapter) {
  if (!chapter || !chapter.music_path) {
    state.pendingAudioUrl = "";
    audioEl.pause();
    audioEl.removeAttribute("src");
    miniPlayer.classList.add("hidden");
    readerBgmPill.classList.add("hidden");
    return;
  }
  state.pendingAudioUrl = chapter.music_path;
  miniPlayer.classList.remove("hidden");
  const title = chapter.music_title || "原声音乐";
  playerTitle.textContent = title;
  playerTitle.title = title;
  const targetUrl = new URL(chapter.music_path, window.location.origin).href;
  if (state.autoPlayBgm) {
    if (audioEl.src !== targetUrl) audioEl.src = chapter.music_path;
    audioEl.play().catch(() => {});
  } else {
    audioEl.pause();
    if (audioEl.src && audioEl.src !== targetUrl) {
      audioEl.removeAttribute("src");
    }
  }
  syncAudioUI();
}

function stopMusic() {
  state.pendingAudioUrl = "";
  audioEl.pause();
  audioEl.currentTime = 0;
  miniPlayer.classList.add("hidden");
  readerBgmPill.classList.add("hidden");
}

function saveLastRead(article, chapterIdx, scrollRatio = 0) {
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
  try {
    localStorage.setItem(STORAGE_KEYS.lastRead, JSON.stringify(record));
  } catch (_) {}
}

function flushCurrentScrollProgress() {
  if (!document.body.classList.contains("is-reading") || !state.currentArticle) return;
  const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, window.scrollY / maxScroll)) : 0;
  saveLastRead(state.currentArticle, state.currentChapterIdx, ratio);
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
  stopMusic();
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
  const last = loadLastRead();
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
  const bgmBadge = article.has_music
    ? `<span class="eyebrow-bgm" title="${escapeHtml(article.music_title || "原声音乐")}">
         <svg class="ic ic-sm" aria-hidden="true"><use href="#ic-music" /></svg>
         ${escapeHtml(article.music_title || "原声音乐")}
       </span>`
    : "";
  const words = formatWordCount(article.word_count);
  hero.innerHTML = `
    <div class="hero-book" role="button" tabindex="0" onclick="openArticle(${article.id}, 0, false, 'push', true)" onkeydown="onCardKey(event, ${article.id})">
      <div class="book-cover-3d">${buildCoverInner(article, true)}</div>
      <div class="hero-body">
        <div class="hero-eyebrow">
          <span class="eyebrow-tag">${eyebrowTag}</span>
          ${bgmBadge}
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
        ${
          q
            ? `<button class="empty-link" type="button" onclick="clearSearch()">清除检索</button>`
            : `<a class="empty-link" href="/admin"><svg class="ic ic-sm" aria-hidden="true"><use href="#ic-settings" /></svg><span>前往后台导入</span></a>`
        }
      </div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((a) => {
      const musicBadge = a.has_music
        ? `<span class="cover-badge" title="${escapeHtml(a.music_title || "含背景音乐")}"><svg class="ic ic-sm" aria-hidden="true"><use href="#ic-music" /></svg></span>`
        : "";
      const chapterBadge = a.chapter_count > 1 ? `<span class="cover-badge">${a.chapter_count}章</span>` : "";
      const badgesHtml = musicBadge || chapterBadge ? `<div class="cover-badges">${chapterBadge}${musicBadge}</div>` : "";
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
  const prevLast = restoreScroll ? loadLastRead() : null;
  if (!state.currentArticle || state.currentArticle.id !== articleId) {
    const data = await api(`/api/articles/${articleId}?summary=1`);
    state.currentArticle = data.article;
  }
  const chapters = state.currentArticle.chapters || [];
  if (preferOverview && chapters.length > 1) {
    stopMusic();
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
    const last = loadLastRead();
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
  stopMusic();
  resetReadingProgress();
  switchChromeMode("collection");
  renderCollection();
  history.pushState({ articleId: state.currentArticle.id, view: "collection" }, "", `/?article=${state.currentArticle.id}`);
  window.scrollTo({ top: 0, behavior: "auto" });
}

function openCollectionChapter(idx, restoreScroll = false) {
  if (!state.currentArticle) return;
  const prevLast = restoreScroll ? loadLastRead() : null;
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
  const last = loadLastRead();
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
  const last = loadLastRead();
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
        const icons = [
          ch.has_music || ch.music_path ? `<svg class="ic ic-sm" aria-hidden="true"><use href="#ic-music" /></svg>` : "",
          ch.comment_count ? `<span>${ch.comment_count}</span>` : "",
        ].join("");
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
        const musicIcon = ch.has_music || ch.music_path
          ? `<span class="meta-item"><svg class="ic ic-sm" aria-hidden="true"><use href="#ic-music" /></svg></span>`
          : "";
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
              ${musicIcon}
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
  const prevBot = document.getElementById("prevChapBotBtn");
  const nextBot = document.getElementById("nextChapBotBtn");
  const endMark = document.getElementById("endMark");

  syncTocVisibility();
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
  playChapterMusic(ch);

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
loadArticles();
