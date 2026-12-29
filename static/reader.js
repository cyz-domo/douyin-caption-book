const STORAGE_KEYS = {
  fontSize: "dybook_font_size",
  theme: "dybook_theme",
  indent: "dybook_indent",
  fontFamily: "dybook_font_family",
  lastRead: "dybook_last_read",
};

const state = {
  articles: [],
  currentArticle: null,
  currentChapterIdx: 0,
  fontSize: parseInt(localStorage.getItem(STORAGE_KEYS.fontSize) || "18", 10),
  theme: localStorage.getItem(STORAGE_KEYS.theme) || "paper",
  indent: localStorage.getItem(STORAGE_KEYS.indent) === "true",
  fontFamily: localStorage.getItem(STORAGE_KEYS.fontFamily) || "serif",
  tocOpen: window.innerWidth > 900,
  continueDismissed: false,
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

audioEl.loop = true;
audioEl.volume = parseFloat(playerVolume.value);

document.getElementById("playerToggleBtn").addEventListener("click", togglePlayPause);
playerLoopBtn.addEventListener("click", () => {
  audioEl.loop = !audioEl.loop;
  playerLoopBtn.classList.toggle("active", audioEl.loop);
  playerLoopBtn.setAttribute("aria-pressed", String(audioEl.loop));
});
playerVolume.addEventListener("input", () => {
  audioEl.volume = parseFloat(playerVolume.value);
});
audioEl.addEventListener("play", syncAudioUI);
audioEl.addEventListener("pause", syncAudioUI);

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
    const ch = parseInt(params.get("chapter") || "0", 10);
    openArticle(parseInt(aid, 10), Number.isFinite(ch) ? ch : 0, false, "none");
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
  if (ch && ch.music_path && !playing) {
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
  indentBtn.setAttribute("aria-pressed", String(state.indent));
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

function togglePlayPause() {
  if (!audioEl.src) return;
  if (audioEl.paused) audioEl.play().catch(() => {});
  else audioEl.pause();
}

function playChapterMusic(chapter) {
  if (!chapter || !chapter.music_path) {
    audioEl.pause();
    audioEl.removeAttribute("src");
    miniPlayer.classList.add("hidden");
    readerBgmPill.classList.add("hidden");
    return;
  }
  miniPlayer.classList.remove("hidden");
  const title = chapter.music_title || "原声音乐";
  playerTitle.textContent = title;
  playerTitle.title = title;
  const targetUrl = new URL(chapter.music_path, window.location.origin).href;
  if (audioEl.src !== targetUrl) audioEl.src = chapter.music_path;
  audioEl.play().catch(() => {});
  syncAudioUI();
}

function stopMusic() {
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
  document.body.classList.toggle("is-reading", reading);
  document.getElementById("navLibraryLeft").classList.toggle("hidden", reading);
  document.getElementById("navLibraryRight").classList.toggle("hidden", reading);
  document.getElementById("navReaderLeft").classList.toggle("hidden", !reading);
  document.getElementById("navReaderRight").classList.toggle("hidden", !reading);
  document.getElementById("view-library").classList.toggle("active", !reading);
  document.getElementById("view-reader").classList.toggle("active", reading);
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
    const ch = parseInt(params.get("chapter") || "0", 10);
    openArticle(parseInt(aid, 10), Number.isFinite(ch) ? ch : 0, false, "replace");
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

function buildCoverInner(article) {
  if (article.cover_path) {
    return `<img src="${escapeHtml(article.cover_path)}" alt="${escapeHtml(article.title)}" loading="lazy" />`;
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
    <div class="hero-book" role="button" tabindex="0" onclick="openArticle(${article.id})" onkeydown="onCardKey(event, ${article.id})">
      <div class="book-cover-3d">${buildCoverInner(article)}</div>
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
    openArticle(articleId);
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
        <article class="book-card" role="button" tabindex="0" onclick="openArticle(${a.id})" onkeydown="onCardKey(event, ${a.id})">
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

async function openArticle(articleId, chapterIdx = 0, restoreScroll = false, historyMode = "push") {
  const prevLast = restoreScroll ? loadLastRead() : null;
  const data = await api(`/api/articles/${articleId}`);
  state.currentArticle = data.article;
  const chapters = state.currentArticle.chapters || [];
  state.currentChapterIdx = Math.max(0, Math.min(chapterIdx, Math.max(0, chapters.length - 1)));
  if (
    state.currentArticle.paragraph_indent !== undefined &&
    localStorage.getItem(STORAGE_KEYS.indent) === null
  ) {
    state.indent = Boolean(state.currentArticle.paragraph_indent);
  }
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
  renderReader(targetRatio);

  const query = state.currentChapterIdx > 0 ? `/?article=${articleId}&chapter=${state.currentChapterIdx}` : `/?article=${articleId}`;
  if (historyMode === "push") {
    history.pushState({ articleId, chapterIdx: state.currentChapterIdx }, "", query);
  } else if (historyMode === "replace") {
    history.replaceState({ articleId, chapterIdx: state.currentChapterIdx }, "", query);
  }

  if (targetRatio > 0) {
    restoreScrollPosition(targetRatio);
  } else {
    resetReadingProgress();
    window.scrollTo({ top: 0, behavior: "auto" });
  }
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
  tocBtn.classList.toggle("hidden", !hasChapters);
  tocBtn.classList.toggle("active", hasChapters && state.tocOpen);
  tocBtn.setAttribute("aria-expanded", String(hasChapters && state.tocOpen));
  sidebar.classList.toggle("hidden", !hasChapters || !state.tocOpen);
}

function renderReader(initialScrollRatio = 0) {
  const art = state.currentArticle;
  if (!art) return;
  const chapters = art.chapters || [];
  const ch = chapters[state.currentChapterIdx] || chapters[0];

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

    document.getElementById("chapterNavList").innerHTML = chapters
      .map(
        (c, idx) => `
          <button class="chap-nav-item ${idx === state.currentChapterIdx ? "active" : ""}" type="button" onclick="selectChapter(${idx})">
            ${idx + 1}. ${escapeHtml(c.display_title || c.title)}
          </button>`
      )
      .join("");
    document.getElementById("chapterTitle").textContent = `${state.currentChapterIdx + 1}. ${ch.display_title || ch.title}`;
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

  if (!ch) return;

  saveLastRead(art, state.currentChapterIdx, initialScrollRatio);
  playChapterMusic(ch);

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
}

function selectChapter(idx) {
  state.currentChapterIdx = idx;
  if (window.innerWidth <= 900) state.tocOpen = false;
  renderReader(0);
  const query = idx > 0 ? `/?article=${state.currentArticle.id}&chapter=${idx}` : `/?article=${state.currentArticle.id}`;
  history.replaceState({ articleId: state.currentArticle.id, chapterIdx: idx }, "", query);
  resetReadingProgress();
  window.scrollTo({ top: 0, behavior: reducedMotionQuery.matches ? "auto" : "smooth" });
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
