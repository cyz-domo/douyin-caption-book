const state = {
  articles: [],
  works: [],
  selectedWorkIds: new Set(),
  mergeOrderIds: [],
  currentArticle: null,
  currentChapterIdx: 0,
  loggedIn: false,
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
audioEl.addEventListener("play", () => {
  playerToggleBtn.textContent = "⏸";
});
audioEl.addEventListener("pause", () => {
  playerToggleBtn.textContent = "▶";
});

function togglePlayPause() {
  if (!audioEl.src) return;
  if (audioEl.paused) {
    audioEl.play().catch(() => {});
  } else {
    audioEl.pause();
  }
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
  if (audioEl.src !== targetUrl) {
    audioEl.src = chapter.music_path;
  }
  audioEl.play().catch(() => {
    // Browser autoplay policy fallback: stays ready on play button
  });
}

async function api(url, options = {}) {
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

function switchTab(tab) {
  if (tab !== "reader") {
    audioEl.pause();
    audioEl.currentTime = 0;
    miniPlayer.classList.add("hidden");
  }
  document.querySelectorAll(".tab-panel").forEach((el) => el.classList.remove("active"));
  document.getElementById(`tab-${tab}`).classList.add("active");
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === tab);
  });
  if (tab === "articles") loadArticles();
  if (tab === "works") loadWorks();
}

async function refreshAuthStatus() {
  try {
    const data = await api("/api/auth/status");
    state.loggedIn = data.logged_in;
    const badge = document.getElementById("authBadge");
    const btn = document.getElementById("authBtn");
    if (state.loggedIn) {
      badge.textContent = "已保存登录态";
      badge.classList.add("ok");
      btn.textContent = "退出登录";
    } else {
      badge.textContent = "未登录";
      badge.classList.remove("ok");
      btn.textContent = "扫码登录抖音";
    }
  } catch (e) {
    console.error(e);
  }
}

async function handleAuthClick() {
  const btn = document.getElementById("authBtn");
  if (state.loggedIn) {
    await api("/api/auth/logout", { method: "POST" });
    await refreshAuthStatus();
    return;
  }
  btn.disabled = true;
  btn.textContent = "请在弹出窗口扫码...";
  try {
    await api("/api/auth/login", { method: "POST" });
  } finally {
    btn.disabled = false;
    await refreshAuthStatus();
  }
}

function showImportStatus(msg, type = "info") {
  const el = document.getElementById("importStatus");
  el.textContent = msg;
  el.className = `status-banner ${type}`;
  el.classList.remove("hidden");
}

async function scrapeSingleWork() {
  const input = document.getElementById("workInput").value.trim();
  if (!input) return alert("请先粘贴抖音作品链接或分享口令");
  const btn = document.getElementById("scrapeWorkBtn");
  btn.disabled = true;
  btn.textContent = "正在解析并下载封面与音乐...";
  showImportStatus("正在打开页面并提取完整简介、封面图和背景音乐，请稍候...", "info");
  try {
    const res = await api("/api/scrape/work", {
      method: "POST",
      body: JSON.stringify({
        input,
        auto_create_article: true,
        clean_tags: document.getElementById("optCleanTags").checked,
        include_images: false,
      }),
    });
    showImportStatus(`采集成功：《${res.work.title}》`, "success");
    document.getElementById("workInput").value = "";
    if (res.article) {
      await openArticle(res.article.id);
    }
  } catch (err) {
    showImportStatus(`采集失败：${err.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "采集并生成文章";
  }
}

async function scrapeAuthorWorks() {
  const input = document.getElementById("authorInput").value.trim();
  if (!input) return alert("请输入作者主页链接或 sec_user_id");
  const maxItems = parseInt(document.getElementById("authorMaxItems").value, 10);
  const btn = document.getElementById("scrapeAuthorBtn");
  btn.disabled = true;
  btn.textContent = "正在批量采集中...";
  showImportStatus("正在抓取作者主页作品列表及媒体资源，可能需要几十秒，请耐心等待...", "info");
  try {
    const res = await api("/api/scrape/author", {
      method: "POST",
      body: JSON.stringify({ input, max_items: maxItems }),
    });
    showImportStatus(`成功采集 ${res.count} 个作品！正在跳转到素材库...`, "success");
    setTimeout(() => switchTab("works"), 700);
  } catch (err) {
    showImportStatus(`采集失败：${err.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "批量采集作者作品";
  }
}

async function loadArticles() {
  const data = await api("/api/articles");
  state.articles = data.articles || [];
  const grid = document.getElementById("articlesGrid");
  if (!state.articles.length) {
    grid.innerHTML = `<div class="panel-card"><p class="muted">文库暂无文章，点击右上角「导入新作品」开始吧。</p></div>`;
    return;
  }
  grid.innerHTML = state.articles
    .map((a) => {
      const cover = a.cover_path
        ? `<img class="card-cover" src="${a.cover_path}" alt="封面" />`
        : `<div class="card-cover"></div>`;
      const badge = a.chapter_count > 1 ? `<span class="pill">${a.chapter_count} 章节合集</span>` : `<span class="pill">单篇</span>`;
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
  switchTab("reader");
  renderReader();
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

  document.getElementById("readerCleanTags").checked = Boolean(art.clean_tags);

  // Chapter sidebar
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

  // Music banner & auto-play
  const musicBanner = document.getElementById("chapterMusicBanner");
  if (ch.music_path) {
    musicBanner.classList.remove("hidden");
    document.getElementById("chapterMusicName").textContent = ch.music_title || "抖音原声音乐";
  } else {
    musicBanner.classList.add("hidden");
  }
  playChapterMusic(ch);

  // Cover (fallback to first note image if cover_path is absent)
  const coverSrc = ch.cover_path || (ch.images && ch.images[0]) || "";
  const coverEl = document.getElementById("readerCover");
  if (coverSrc) {
    coverEl.src = coverSrc;
    coverEl.classList.remove("hidden");
  } else {
    coverEl.classList.add("hidden");
  }

  // Prose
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

async function updateReaderOptions() {
  if (!state.currentArticle) return;
  const clean_tags = document.getElementById("readerCleanTags").checked;
  const data = await api(`/api/articles/${state.currentArticle.id}`, {
    method: "PATCH",
    body: JSON.stringify({ clean_tags }),
  });
  state.currentArticle = data.article;
  renderReader();
}

async function saveReaderTitle() {
  if (!state.currentArticle) return;
  const newTitle = document.getElementById("readerTitle").textContent.trim();
  if (!newTitle || newTitle === state.currentArticle.title) return;
  const data = await api(`/api/articles/${state.currentArticle.id}`, {
    method: "PATCH",
    body: JSON.stringify({ title: newTitle }),
  });
  state.currentArticle = data.article;
}

function exportCurrentArticle(format) {
  if (!state.currentArticle) return;
  window.open(`/api/articles/${state.currentArticle.id}/export?format=${format}`, "_blank");
}

async function deleteCurrentArticle() {
  if (!state.currentArticle) return;
  if (!confirm(`确定删除《${state.currentArticle.title}》吗？`)) return;
  await api(`/api/articles/${state.currentArticle.id}`, { method: "DELETE" });
  state.currentArticle = null;
  switchTab("articles");
}

/* Works & Merge */
async function loadWorks() {
  const data = await api("/api/works");
  state.works = data.works || [];

  const authorSelect = document.getElementById("authorFilter");
  const prev = authorSelect.value;
  const authors = new Map();
  state.works.forEach((w) => {
    if (w.author_id) authors.set(w.author_id, w.author_name || w.author_id);
  });
  authorSelect.innerHTML = `<option value="">全部作者</option>`;
  authors.forEach((name, id) => {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = name;
    authorSelect.appendChild(opt);
  });
  authorSelect.value = prev;
  renderWorks();
}

function getFilteredSortedWorks() {
  const authorId = document.getElementById("authorFilter").value;
  const sort = document.getElementById("worksSort").value;
  let list = state.works.filter((w) => !authorId || w.author_id === authorId);
  list.sort((a, b) =>
    sort === "time_asc" ? a.create_time - b.create_time : b.create_time - a.create_time
  );
  return list;
}

function renderWorks() {
  const list = getFilteredSortedWorks();
  const container = document.getElementById("worksList");
  if (!list.length) {
    container.innerHTML = `<div class="panel-card"><p class="muted">暂无已采集的作品，请先到「导入采集」抓取。</p></div>`;
    updateSelectedCount();
    return;
  }
  container.innerHTML = list
    .map((w) => {
      const checked = state.selectedWorkIds.has(w.aweme_id) ? "checked" : "";
      const thumb = w.cover_path
        ? `<img class="work-thumb" src="${w.cover_path}" alt="封面" />`
        : `<div class="work-thumb"></div>`;
      const dateStr = w.create_time ? new Date(w.create_time * 1000).toLocaleDateString("zh-CN") : "";
      return `
        <div class="work-row">
          <input type="checkbox" ${checked} onchange="toggleWorkSelect('${w.aweme_id}', this.checked)" />
          ${thumb}
          <div class="work-info">
            <div class="work-title">${escapeHtml(w.title)}</div>
            <div class="work-snippet">${escapeHtml(w.raw_desc || "")}</div>
            <div class="work-sub">${escapeHtml(w.author_name || "未知作者")} · ${dateStr} · ${w.music_title ? "🎵 " + escapeHtml(w.music_title) : "无音乐"}</div>
          </div>
          <button class="btn btn-outline btn-sm" onclick="createSingleFromWork('${w.aweme_id}')">单篇成文</button>
        </div>`;
    })
    .join("");
  updateSelectedCount();
}

function toggleWorkSelect(awemeId, checked) {
  if (checked) state.selectedWorkIds.add(awemeId);
  else state.selectedWorkIds.delete(awemeId);
  updateSelectedCount();
}

function toggleSelectAllWorks() {
  const visible = getFilteredSortedWorks();
  const allSelected = visible.length && visible.every((w) => state.selectedWorkIds.has(w.aweme_id));
  visible.forEach((w) => {
    if (allSelected) state.selectedWorkIds.delete(w.aweme_id);
    else state.selectedWorkIds.add(w.aweme_id);
  });
  renderWorks();
}

function updateSelectedCount() {
  const count = state.selectedWorkIds.size;
  document.getElementById("selectedCount").textContent = count;
  document.getElementById("mergeBtn").disabled = count === 0;
}

async function createSingleFromWork(awemeId) {
  const w = state.works.find((item) => item.aweme_id === awemeId);
  if (!w) return;
  const res = await api("/api/articles", {
    method: "POST",
    body: JSON.stringify({
      title: w.title,
      author_name: w.author_name || "",
      aweme_ids: [awemeId],
    }),
  });
  await openArticle(res.article.id);
}

function openMergeModal() {
  const visible = getFilteredSortedWorks();
  const selected = visible.filter((w) => state.selectedWorkIds.has(w.aweme_id));
  state.mergeOrderIds = selected.map((w) => w.aweme_id);
  const firstAuthor = selected[0]?.author_name || "";
  document.getElementById("mergeTitle").value = firstAuthor ? `${firstAuthor} · 作品合集` : "抖音作品合集";
  document.getElementById("mergeSubtitle").value = `共 ${selected.length} 篇`;
  renderMergeOrderList();
  document.getElementById("mergeModal").classList.remove("hidden");
}

function closeMergeModal() {
  document.getElementById("mergeModal").classList.add("hidden");
}

function renderMergeOrderList() {
  const map = new Map(state.works.map((w) => [w.aweme_id, w]));
  document.getElementById("mergeOrderList").innerHTML = state.mergeOrderIds
    .map((id, idx) => {
      const w = map.get(id);
      return `
        <div class="merge-order-item">
          <span>${idx + 1}. ${escapeHtml(w ? w.title : id)}</span>
          <div>
            <button class="btn btn-outline btn-sm" onclick="moveMergeItem(${idx}, -1)" ${idx === 0 ? "disabled" : ""}>↑</button>
            <button class="btn btn-outline btn-sm" onclick="moveMergeItem(${idx}, 1)" ${idx === state.mergeOrderIds.length - 1 ? "disabled" : ""}>↓</button>
          </div>
        </div>`;
    })
    .join("");
}

function moveMergeItem(idx, delta) {
  const target = idx + delta;
  if (target < 0 || target >= state.mergeOrderIds.length) return;
  const arr = state.mergeOrderIds;
  [arr[idx], arr[target]] = [arr[target], arr[idx]];
  renderMergeOrderList();
}

async function confirmMergeArticle() {
  const title = document.getElementById("mergeTitle").value.trim();
  if (!title) return alert("请输入合集标题");
  const subtitle = document.getElementById("mergeSubtitle").value.trim();
  const clean_tags = document.getElementById("mergeCleanTags").checked;
  const firstWork = state.works.find((w) => w.aweme_id === state.mergeOrderIds[0]);

  const res = await api("/api/articles", {
    method: "POST",
    body: JSON.stringify({
      title,
      subtitle,
      author_name: firstWork?.author_name || "",
      aweme_ids: state.mergeOrderIds,
      clean_tags,
      include_images: false,
    }),
  });
  closeMergeModal();
  state.selectedWorkIds.clear();
  await openArticle(res.article.id);
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

refreshAuthStatus();
loadArticles();
