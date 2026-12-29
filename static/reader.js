const state = {
  articles: [],
  currentArticle: null,
  currentChapterIdx: 0,
  fontSize: parseInt(localStorage.getItem("dybook_font_size") || "17", 10),
  theme: localStorage.getItem("dybook_theme") || "paper",
  indent: localStorage.getItem("dybook_indent") === "true",
};

const audioEl = document.getElementById("bgmAudio");
const miniPlayer = document.getElementById("miniPlayer");
const playerToggleBtn = document.getElementById("playerToggleBtn");
const playerTitle = document.getElementById("playerTitle");
const playerSub = document.getElementById("playerSub");
const playerLoopBtn = document.getElementById("playerLoopBtn");
const playerVolume = document.getElementById("playerVolume");

audioEl.loop = true;
audioEl.volume = parseFloat(playerVolume.value);
playerToggleBtn.addEventListener("click", togglePlayPause);
playerLoopBtn.addEventListener("click", () => {
  audioEl.loop = !audioEl.loop;
  playerLoopBtn.classList.toggle("active", audioEl.loop);
});
playerVolume.addEventListener("input", () => {
  audioEl.volume = parseFloat(playerVolume.value);
});
audioEl.addEventListener("play", () => (playerToggleBtn.textContent = "⏸"));
audioEl.addEventListener("pause", () => (playerToggleBtn.textContent = "▶"));

function applyTypography() {
  document.body.className = `theme-${state.theme}`;
  document.getElementById("themeSelect").value = state.theme;
  const prose = document.getElementById("readerProse");
  prose.style.fontSize = `${state.fontSize}px`;
  prose.classList.toggle("indented", state.indent);
  document.getElementById("indentToggle").checked = state.indent;
}

function changeFontSize(delta) {
  state.fontSize = Math.min(24, Math.max(14, state.fontSize + delta));
  localStorage.setItem("dybook_font_size", String(state.fontSize));
  applyTypography();
}

function changeTheme(theme) {
  state.theme = theme;
  localStorage.setItem("dybook_theme", theme);
  applyTypography();
}

function toggleIndent() {
  state.indent = document.getElementById("indentToggle").checked;
  localStorage.setItem("dybook_indent", String(state.indent));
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
    return;
  }
  miniPlayer.classList.remove("hidden");
  playerTitle.textContent = chapter.music_title || "原声背景音乐";
  playerSub.textContent = chapter.music_author || chapter.author_name || "抖音原声";
  const targetUrl = new URL(chapter.music_path, window.location.origin).href;
  if (audioEl.src !== targetUrl) audioEl.src = chapter.music_path;
  audioEl.play().catch(() => {});
}

function stopMusic() {
  audioEl.pause();
  audioEl.currentTime = 0;
  miniPlayer.classList.add("hidden");
}

function backToLibrary() {
  stopMusic();
  document.getElementById("view-reader").classList.remove("active");
  document.getElementById("view-library").classList.add("active");
  history.replaceState(null, "", "/");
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
  if (aid) openArticle(parseInt(aid, 10));
}

function renderArticles() {
  const q = (document.getElementById("searchInput").value || "").trim().toLowerCase();
  const filtered = state.articles.filter(
    (a) =>
      !q ||
      (a.title || "").toLowerCase().includes(q) ||
      (a.author_name || "").toLowerCase().includes(q)
  );
  const grid = document.getElementById("articlesGrid");
  if (!filtered.length) {
    grid.innerHTML = `<div class="panel-card"><p class="muted">暂无匹配文章，请前往 <a href="/admin">管理后台</a> 导入作品。</p></div>`;
    return;
  }
  grid.innerHTML = filtered
    .map((a) => {
      const cover = a.cover_path
        ? `<img class="card-cover" src="${a.cover_path}" alt="封面" />`
        : `<div class="card-cover"></div>`;
      const badge =
        a.chapter_count > 1
          ? `<span class="pill">${a.chapter_count} 章节合集</span>`
          : `<span class="pill">单篇</span>`;
      return `
        <div class="article-card" onclick="openArticle(${a.id})">
          ${cover}
          <div class="card-body">
            <div class="card-title">${escapeHtml(a.title)}</div>
            <div class="card-meta">
              <span>${escapeHtml(a.author_name || "未知作者")}</span>
              ${badge}
            </div>
          </div>
        </div>`;
    })
    .join("");
}

async function openArticle(articleId, chapterIdx = 0) {
  const data = await api(`/api/articles/${articleId}`);
  state.currentArticle = data.article;
  state.currentChapterIdx = chapterIdx;
  if (state.currentArticle.paragraph_indent !== undefined && localStorage.getItem("dybook_indent") === null) {
    state.indent = Boolean(state.currentArticle.paragraph_indent);
  }
  document.getElementById("view-library").classList.remove("active");
  document.getElementById("view-reader").classList.add("active");
  applyTypography();
  renderReader();
  history.replaceState(null, "", `/?article=${articleId}`);
}

function renderReader() {
  const art = state.currentArticle;
  if (!art) return;
  const chapters = art.chapters || [];
  const ch = chapters[state.currentChapterIdx] || chapters[0];

  document.getElementById("readerTitle").textContent = art.title;
  document.getElementById("readerMeta").textContent = [
    art.author_name ? `作者：${art.author_name}` : "",
    art.subtitle || "",
    chapters.length > 1 ? `共 ${chapters.length} 章` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const sidebar = document.getElementById("chapterSidebar");
  const chapHeader = document.getElementById("chapterHeader");
  if (chapters.length > 1) {
    sidebar.classList.remove("hidden");
    chapHeader.classList.remove("hidden");
    document.getElementById("chapterNavList").innerHTML = chapters
      .map(
        (c, idx) => `
      <button class="chap-nav-item ${idx === state.currentChapterIdx ? "active" : ""}" onclick="selectChapter(${idx})">
        ${idx + 1}. ${escapeHtml(c.display_title || c.title)}
      </button>`
      )
      .join("");
    document.getElementById("chapterTitle").textContent = `${state.currentChapterIdx + 1}. ${ch.display_title || ch.title}`;
    document.getElementById("prevChapBtn").disabled = state.currentChapterIdx === 0;
    document.getElementById("nextChapBtn").disabled = state.currentChapterIdx >= chapters.length - 1;
  } else {
    sidebar.classList.add("hidden");
    chapHeader.classList.add("hidden");
  }

  if (!ch) return;

  const musicBanner = document.getElementById("chapterMusicBanner");
  if (ch.music_path) {
    musicBanner.classList.remove("hidden");
    document.getElementById("chapterMusicName").textContent = ch.music_title || "抖音原声音乐";
  } else {
    musicBanner.classList.add("hidden");
  }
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
    : `<p class="muted">（该作品暂无正文简介）</p>`;
}

function selectChapter(idx) {
  state.currentChapterIdx = idx;
  renderReader();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function goChapter(delta) {
  const next = state.currentChapterIdx + delta;
  if (state.currentArticle && next >= 0 && next < state.currentArticle.chapters.length) {
    selectChapter(next);
  }
}

function exportCurrentArticle(format) {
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
