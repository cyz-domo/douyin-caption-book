const state = {
  works: [],
  articles: [],
  selectedWorkIds: new Set(),
  mergeOrderIds: [],
  editingAwemeId: null,
  commentsAwemeId: null,
  selectedArticleIds: new Set(),
  managingArticle: null,
  selectedChapterIds: new Set(),
  selectedAddWorkIds: new Set(),
  scraperEnabled: true,
  cloudSyncConfigured: false,
  authConfig: { turnstile_enabled: false, turnstile_sitekey: "" },
  turnstileWidgetId: null,
  turnstileToken: "",
  turnstileScriptPromise: null,
  emailConfig: null,
  editingSmtpId: null,
};

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.includes("/api/admin/login")) {
    showLoginGate();
    throw new Error(data.detail || "登录已过期");
  }
  if (!res.ok) {
    throw new Error(data.detail || `请求失败 (${res.status})`);
  }
  return data;
}

function showLoginGate() {
  document.getElementById("loginGate").classList.remove("hidden");
  document.getElementById("adminShell").classList.add("hidden");
  loadAdminAuthConfig();
}

function ensureAdminTurnstileScript() {
  if (window.turnstile && typeof window.turnstile.render === "function") {
    return Promise.resolve();
  }
  if (state.turnstileScriptPromise) return state.turnstileScriptPromise;
  state.turnstileScriptPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => {
      state.turnstileScriptPromise = null;
      reject(new Error("人机验证组件加载失败"));
    };
    document.head.appendChild(script);
  });
  return state.turnstileScriptPromise;
}

async function renderAdminTurnstile() {
  const el = document.getElementById("adminLoginTurnstile");
  if (!el) return;
  const enabled = Boolean(
    state.authConfig.turnstile_enabled && state.authConfig.turnstile_sitekey
  );
  if (!enabled) {
    el.classList.add("hidden");
    return;
  }
  el.classList.remove("hidden");
  try {
    await ensureAdminTurnstileScript();
  } catch (err) {
    const errEl = document.getElementById("loginError");
    if (errEl) {
      errEl.textContent = err.message || "人机验证组件加载失败";
      errEl.classList.remove("hidden");
    }
    return;
  }
  if (!window.turnstile || typeof window.turnstile.render !== "function") return;
  if (state.turnstileWidgetId !== null) {
    if (!state.turnstileToken) {
      try { window.turnstile.reset(state.turnstileWidgetId); } catch (_) {}
    }
    return;
  }
  state.turnstileWidgetId = window.turnstile.render(el, {
    sitekey: state.authConfig.turnstile_sitekey,
    action: "admin_login",
    language: "zh-cn",
    callback: (token) => {
      state.turnstileToken = token || "";
    },
    "expired-callback": () => {
      state.turnstileToken = "";
    },
    "error-callback": () => {
      state.turnstileToken = "";
    },
  });
}

function resetAdminTurnstile() {
  state.turnstileToken = "";
  if (state.turnstileWidgetId !== null && window.turnstile && typeof window.turnstile.reset === "function") {
    try { window.turnstile.reset(state.turnstileWidgetId); } catch (_) {}
  }
}

async function loadAdminAuthConfig() {
  try {
    const res = await fetch("/api/admin/auth-config");
    if (!res.ok) return;
    const data = await res.json().catch(() => ({}));
    state.authConfig = {
      turnstile_enabled: Boolean(data.turnstile_enabled),
      turnstile_sitekey: String(data.turnstile_sitekey || ""),
    };
    await renderAdminTurnstile();
  } catch (_) {}
}

const TAB_TITLES = {
  import: "导入与同步",
  works: "素材库",
  articles: "文章与合集",
  email: "发信与注册",
  readers: "阅读账户",
  security: "账号与安全",
};

function setStatusPill(el, text, variant = "muted") {
  if (!el) return;
  el.textContent = text;
  el.className = `status-pill ${variant}`;
}

function openAdminSidebar() {
  const sidebar = document.getElementById("adminSidebar");
  const backdrop = document.getElementById("sidebarBackdrop");
  const openBtn = document.getElementById("sidebarOpenBtn");
  const main = document.getElementById("adminMain");
  if (!sidebar) return;
  sidebar.classList.add("is-open");
  if (backdrop) backdrop.classList.add("is-open");
  if (openBtn) openBtn.setAttribute("aria-expanded", "true");
  if (main && window.innerWidth <= 900) main.inert = true;
}

function closeAdminSidebar() {
  const sidebar = document.getElementById("adminSidebar");
  const backdrop = document.getElementById("sidebarBackdrop");
  const openBtn = document.getElementById("sidebarOpenBtn");
  const main = document.getElementById("adminMain");
  if (!sidebar) return;
  sidebar.classList.remove("is-open");
  if (backdrop) backdrop.classList.remove("is-open");
  if (openBtn) openBtn.setAttribute("aria-expanded", "false");
  if (main) main.inert = false;
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeAdminSidebar();
});

function applyCapabilities() {
  const localEnabled = state.scraperEnabled !== false;
  const localImportGrid = document.getElementById("localImportGrid");
  const cloudSyncGuide = document.getElementById("cloudSyncGuide");
  const douyinAuthCard = document.getElementById("douyinAuthCard");
  const batchCommentsBtn = document.getElementById("batchCommentsBtn");
  const batchChapCommentsBtn = document.getElementById("batchChapCommentsBtn");
  const commentsScrapeRow = document.getElementById("commentsScrapeRow");
  const cloudSyncCmd = document.getElementById("cloudSyncCmd");
  const topbarCloudPushBtn = document.getElementById("topbarCloudPushBtn");
  const localCloudSyncCard = document.getElementById("localCloudSyncCard");
  const localCloudPushBar = document.getElementById("localCloudPushBar");
  const cloudEmailConfigCard = document.getElementById("cloudEmailConfigCard");
  const cloudSecurityCard = document.getElementById("cloudSecurityCard");
  const cloudReadersCard = document.getElementById("cloudReadersCard");
  const navGroupCloud = document.getElementById("navGroupCloud");

  if (localImportGrid) localImportGrid.classList.toggle("hidden", !localEnabled);
  if (cloudSyncGuide) cloudSyncGuide.classList.toggle("hidden", localEnabled);
  if (douyinAuthCard) douyinAuthCard.classList.toggle("hidden", !localEnabled);
  if (batchCommentsBtn) batchCommentsBtn.classList.toggle("hidden", !localEnabled);
  if (batchChapCommentsBtn) batchChapCommentsBtn.classList.toggle("hidden", !localEnabled);
  if (commentsScrapeRow) commentsScrapeRow.classList.toggle("hidden", !localEnabled);
  if (topbarCloudPushBtn) topbarCloudPushBtn.classList.toggle("hidden", !localEnabled);
  if (localCloudSyncCard) localCloudSyncCard.classList.toggle("hidden", !localEnabled);
  if (localCloudPushBar) localCloudPushBar.classList.toggle("hidden", !localEnabled || !state.cloudSyncConfigured);
  if (cloudEmailConfigCard) cloudEmailConfigCard.classList.toggle("hidden", localEnabled);
  if (cloudSecurityCard) cloudSecurityCard.classList.toggle("hidden", localEnabled);
  if (cloudReadersCard) cloudReadersCard.classList.toggle("hidden", localEnabled);
  if (navGroupCloud) navGroupCloud.classList.toggle("hidden", localEnabled);
  if (!localEnabled && cloudSyncCmd) {
    cloudSyncCmd.textContent = `python cli.py sync --server ${window.location.origin} --token <你的API_TOKEN>`;
  }
}

function showAdminShell() {
  document.getElementById("loginGate").classList.add("hidden");
  document.getElementById("adminShell").classList.remove("hidden");
  applyCapabilities();
  if (state.scraperEnabled) {
    refreshDouyinAuth();
    loadCloudSyncConfig();
  } else {
    loadCloudEmailConfig();
    loadCloudSecurityConfig();
    loadCloudReaders();
    const activeTab = document.querySelector(".tab-panel.active");
    if (activeTab && activeTab.id === "tab-import") {
      switchAdminTab("articles");
    }
  }
  refreshApiTokenStatus();
}

async function checkAdminSession() {
  try {
    const data = await api("/api/admin/session");
    state.scraperEnabled = data.scraper_enabled !== false;
    showAdminShell();
  } catch {
    showLoginGate();
  }
}

async function submitAdminLogin() {
  const username = document.getElementById("loginUsername").value.trim();
  const password = document.getElementById("loginPassword").value;
  const errEl = document.getElementById("loginError");
  const submitBtn = document.getElementById("loginSubmitBtn");
  errEl.classList.add("hidden");
  const tsEnabled = Boolean(
    state.authConfig.turnstile_enabled && state.authConfig.turnstile_sitekey
  );
  if (tsEnabled && !state.turnstileToken) {
    errEl.textContent = "请先完成人机验证";
    errEl.classList.remove("hidden");
    return;
  }
  if (submitBtn) submitBtn.disabled = true;
  try {
    await api("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({
        username,
        password,
        turnstile_token: state.turnstileToken,
      }),
    });
    document.getElementById("loginPassword").value = "";
    const sess = await api("/api/admin/session").catch(() => ({ scraper_enabled: true }));
    state.scraperEnabled = sess.scraper_enabled !== false;
    showAdminShell();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  } finally {
    if (submitBtn) submitBtn.disabled = false;
    if (tsEnabled) resetAdminTurnstile();
  }
}

document.getElementById("loginPassword").addEventListener("keydown", (e) => {
  if (e.key === "Enter") submitAdminLogin();
});

async function adminLogout() {
  await api("/api/admin/logout", { method: "POST" });
  showLoginGate();
}

function switchAdminTab(tab) {
  const panel = document.getElementById(`tab-${tab}`);
  if (!panel) return;
  document.querySelectorAll(".tab-panel").forEach((el) => el.classList.remove("active"));
  panel.classList.add("active");
  document.querySelectorAll(".nav-btn").forEach((btn) => {
    const isActive = btn.dataset.tab === tab;
    btn.classList.toggle("active", isActive);
    if (isActive) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const mobileTitle = document.getElementById("mobilePageTitle");
  if (mobileTitle) mobileTitle.textContent = TAB_TITLES[tab] || "管理后台";
  closeAdminSidebar();

  if (tab === "works") loadWorks();
  if (tab === "articles") loadAdminArticles();
  if (tab === "email" && !state.scraperEnabled) loadCloudEmailConfig();
  if (tab === "readers" && !state.scraperEnabled) loadCloudReaders();
  if (tab === "security") {
    if (state.scraperEnabled) {
      refreshDouyinAuth();
      loadCloudSyncConfig();
    } else {
      loadCloudSecurityConfig();
    }
    refreshApiTokenStatus();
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
  btn.textContent = "采集中...";
  showImportStatus("正在解析作品与封面图，请稍候...", "info");
  try {
    const res = await api("/api/scrape/work", {
      method: "POST",
      body: JSON.stringify({
        input,
        auto_create_article: true,
        clean_tags: document.getElementById("optCleanTags").checked,
        auto_paragraph: document.getElementById("optAutoParagraph").checked,
        paragraph_indent: document.getElementById("optIndent").checked,
        fetch_comments: document.getElementById("optFetchComments").checked,
      }),
    });
    document.getElementById("workInput").value = "";
    const cmtMsg = res.comment_count ? `（已采集 ${res.comment_count} 条评论）` : "";
    showImportStatus(`采集并发布成功：《${res.work.title}》${cmtMsg}`, "success");
  } catch (err) {
    showImportStatus(`采集失败：${err.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "采集并发布文章";
  }
}

async function scrapeAuthorWorks() {
  const input = document.getElementById("authorInput").value.trim();
  if (!input) return alert("请输入作者主页链接或 sec_user_id");
  const maxItems = parseInt(document.getElementById("authorMaxItems").value, 10);
  const minDescLen = parseInt(document.getElementById("authorMinDescLen").value, 10);
  const btn = document.getElementById("scrapeAuthorBtn");
  btn.disabled = true;
  btn.textContent = "批量采集中...";
  showImportStatus("正在抓取作者主页作品列表，请耐心等待...", "info");
  try {
    const res = await api("/api/scrape/author", {
      method: "POST",
      body: JSON.stringify({ input, max_items: maxItems, min_desc_len: minDescLen }),
    });
    const skipMsg = res.skipped ? `（已跳过 ${res.skipped} 个无简介/过短作品）` : "";
    showImportStatus(`成功采集 ${res.count} 个作品到素材库${skipMsg}！`, "success");
    switchAdminTab("works");
  } catch (err) {
    showImportStatus(`采集失败：${err.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "批量采集到素材库";
  }
}

/* 素材库管理 */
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
  const q = (document.getElementById("worksSearch").value || "").trim().toLowerCase();
  const authorId = document.getElementById("authorFilter").value;
  const pubFilter = document.getElementById("publishFilter")?.value || "all";
  const sort = document.getElementById("worksSort").value;
  const list = state.works.filter((w) => {
    const isPub = Number(w.published_count || 0) > 0;
    if (pubFilter === "published" && !isPub) return false;
    if (pubFilter === "unpublished" && isPub) return false;
    return (
      (!authorId || w.author_id === authorId) &&
      (!q || (w.title || "").toLowerCase().includes(q) || (w.raw_desc || "").toLowerCase().includes(q))
    );
  });
  list.sort((a, b) => (sort === "time_asc" ? a.create_time - b.create_time : b.create_time - a.create_time));
  return list;
}

function renderWorks() {
  const list = getFilteredSortedWorks();
  const container = document.getElementById("worksList");
  if (!list.length) {
    container.innerHTML = `<div class="panel-card"><p class="muted">暂无匹配的素材。</p></div>`;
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
      const isPublished = Number(w.published_count || 0) > 0;
      const pubBadge = isPublished
        ? `<span class="pill pill-published">已发布</span>`
        : `<span class="pill pill-unpublished">未发布</span>`;
      return `
        <div class="work-row">
          <input type="checkbox" ${checked} data-aid="${escapeHtml(w.aweme_id)}" onchange="toggleWorkSelect(this.dataset.aid, this.checked)" />
          ${thumb}
          <div class="work-info">
            <div class="work-title">${pubBadge} ${escapeHtml(w.title)}</div>
            <div class="work-snippet">${escapeHtml(w.raw_desc || "")}</div>
            <div class="work-sub">${escapeHtml(w.author_name || "未知作者")} · ${dateStr} · ${(w.raw_desc || "").trim().length} 字 · ${w.comment_count || 0} 条评论</div>
          </div>
          <div class="row-actions">
            ${/^https?:\/\//i.test(w.source_url || "") ? `<a class="btn btn-outline btn-sm" href="${escapeHtml(w.source_url)}" target="_blank" rel="noopener noreferrer">原作品 ↗</a>` : ""}
            <button class="btn btn-outline btn-sm" data-aid="${escapeHtml(w.aweme_id)}" onclick="openCommentsModal(this.dataset.aid)">评论</button>
            <button class="btn btn-outline btn-sm" data-aid="${escapeHtml(w.aweme_id)}" onclick="openEditWorkModal(this.dataset.aid)">编辑</button>
            <button class="btn btn-outline btn-sm" data-aid="${escapeHtml(w.aweme_id)}" onclick="createSingleFromWork(this.dataset.aid)">发布单篇</button>
            <button class="btn btn-danger btn-sm" data-aid="${escapeHtml(w.aweme_id)}" onclick="deleteWorkItem(this.dataset.aid)">删除</button>
          </div>
        </div>`;
    })
    .join("");
  updateSelectedCount();
}

function toggleWorkSelect(id, checked) {
  if (checked) state.selectedWorkIds.add(id);
  else state.selectedWorkIds.delete(id);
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
  const c = state.selectedWorkIds.size;
  document.getElementById("selectedCount").textContent = c;
  document.getElementById("mergeBtn").disabled = c === 0;
  const cmtCountEl = document.getElementById("selectedCmtCount");
  const cmtBtn = document.getElementById("batchCommentsBtn");
  if (cmtCountEl) cmtCountEl.textContent = c;
  if (cmtBtn) cmtBtn.disabled = c === 0;
}

function showWorksStatus(msg, type = "info") {
  const el = document.getElementById("worksStatus");
  if (!el) return;
  el.textContent = msg;
  el.className = `status-banner ${type}`;
  el.classList.remove("hidden");
}

async function batchScrapeSelectedComments() {
  const aweme_ids = Array.from(state.selectedWorkIds);
  if (!aweme_ids.length) return;
  const btn = document.getElementById("batchCommentsBtn");
  btn.disabled = true;
  btn.textContent = "批量采评论中...";
  showWorksStatus(`正在依次采集 ${aweme_ids.length} 个作品的评论（复用单浏览器防风控），请耐心等待...`, "info");
  try {
    const res = await api("/api/works/comments/batch-scrape", {
      method: "POST",
      body: JSON.stringify({ aweme_ids, max_comments: 30, include_replies: true }),
    });
    showWorksStatus(
      `批量采集完成：成功处理 ${res.succeeded} / ${res.total_works} 个作品，共获取 ${res.total_comments} 条评论。`,
      res.succeeded > 0 ? "success" : "info"
    );
    await loadWorks();
  } catch (err) {
    showWorksStatus(`批量采集失败：${err.message}`, "error");
  } finally {
    const c = state.selectedWorkIds.size;
    btn.disabled = c === 0;
    btn.innerHTML = `批量采评论 (<span id="selectedCmtCount">${c}</span>)`;
  }
}

function openEditWorkModal(awemeId) {
  const w = state.works.find((x) => x.aweme_id === awemeId);
  if (!w) return;
  state.editingAwemeId = awemeId;
  document.getElementById("editWorkTitle").value = w.title || "";
  document.getElementById("editWorkAuthor").value = w.author_name || "";
  document.getElementById("editWorkDesc").value = w.raw_desc || "";
  document.getElementById("editWorkModal").classList.remove("hidden");
}

function closeEditWorkModal() {
  state.editingAwemeId = null;
  document.getElementById("editWorkModal").classList.add("hidden");
}

async function saveEditWork() {
  if (!state.editingAwemeId) return;
  await api(`/api/works/${state.editingAwemeId}`, {
    method: "PATCH",
    body: JSON.stringify({
      title: document.getElementById("editWorkTitle").value.trim(),
      author_name: document.getElementById("editWorkAuthor").value.trim(),
      raw_desc: document.getElementById("editWorkDesc").value,
    }),
  });
  closeEditWorkModal();
  await loadWorks();
}

async function deleteWorkItem(awemeId) {
  if (!confirm("确定删除该素材吗？（若已被文章引用也会同步移除）")) return;
  await api(`/api/works/${awemeId}`, { method: "DELETE" });
  state.selectedWorkIds.delete(awemeId);
  await loadWorks();
}

/* 评论管理弹窗 */
async function openCommentsModal(awemeId) {
  const w = state.works.find((x) => x.aweme_id === awemeId);
  state.commentsAwemeId = awemeId;
  document.getElementById("commentsModalSubtitle").textContent = w ? `《${w.title}》` : awemeId;
  document.getElementById("commentsModalStatus").classList.add("hidden");
  document.getElementById("adminCommentsList").innerHTML = `<p class="muted">加载中...</p>`;
  document.getElementById("commentsModal").classList.remove("hidden");
  await loadAdminComments();
}

function closeCommentsModal() {
  state.commentsAwemeId = null;
  document.getElementById("commentsModal").classList.add("hidden");
}

function showCommentsStatus(msg, type = "info") {
  const el = document.getElementById("commentsModalStatus");
  el.textContent = msg;
  el.className = `status-banner ${type}`;
  el.classList.remove("hidden");
}

async function loadAdminComments() {
  if (!state.commentsAwemeId) return;
  const data = await api(`/api/works/${state.commentsAwemeId}/comments`);
  renderAdminComments(data.comments || []);
}

function renderAdminCommentItem(c) {
  const tags = [
    c.is_pinned ? `<span class="admin-cmt-badge">置顶</span>` : "",
    c.is_author ? `<span class="admin-cmt-badge author">作者</span>` : "",
    c.author_digged ? `<span class="admin-cmt-badge">作者赞过</span>` : "",
  ].join("");
  const replyTo = c.reply_to_nickname ? `<span class="muted">回复 @${escapeHtml(c.reply_to_nickname)}：</span>` : "";
  return `
    <div class="admin-cmt-item">
      <div class="admin-cmt-body">
        <div class="admin-cmt-meta"><strong>${escapeHtml(c.user_nickname)}</strong>${tags}<span>赞 ${c.digg_count || 0}</span></div>
        <div class="admin-cmt-text">${replyTo}${escapeHtml(c.text)}</div>
      </div>
      <button class="btn btn-danger btn-sm" data-cid="${escapeHtml(c.cid)}" onclick="deleteAdminComment(this.dataset.cid)">删除</button>
    </div>`;
}

function renderAdminComments(comments) {
  const container = document.getElementById("adminCommentsList");
  if (!comments.length) {
    container.innerHTML = `<p class="muted" style="margin-top:12px;">暂无已采集的评论，点击上方「采集 / 刷新评论」获取。</p>`;
    return;
  }
  container.innerHTML = comments
    .map((c) => {
      const replies = (c.replies || []).length
        ? `<div class="admin-cmt-replies">${c.replies.map(renderAdminCommentItem).join("")}</div>`
        : "";
      return `<div class="admin-cmt-thread">${renderAdminCommentItem(c)}${replies}</div>`;
    })
    .join("");
}

async function scrapeWorkCommentsNow() {
  if (!state.commentsAwemeId) return;
  const btn = document.getElementById("scrapeCommentsBtn");
  const maxComments = parseInt(document.getElementById("scrapeCommentsMax").value, 10);
  btn.disabled = true;
  btn.textContent = "采集中...";
  showCommentsStatus("正在打开抖音页面并抓取评论与二级回复，请稍候...", "info");
  try {
    const res = await api(`/api/works/${state.commentsAwemeId}/comments/scrape`, {
      method: "POST",
      body: JSON.stringify({ max_comments: maxComments, include_replies: true }),
    });
    renderAdminComments(res.comments || []);
    if (res.count > 0) {
      showCommentsStatus(`采集完成：共 ${res.count} 条评论（含 ${res.top_count} 条主评）`, "success");
    } else {
      showCommentsStatus("未获取到评论，如作品确有评论请确认抖音登录态有效。", "info");
    }
    await loadWorks();
  } catch (err) {
    showCommentsStatus(`采集失败：${err.message}`, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = "采集 / 刷新评论";
  }
}

async function deleteAdminComment(cid) {
  if (!confirm("确定删除该条评论吗？（若为主评论会同步删除子回复）")) return;
  await api(`/api/comments/${cid}`, { method: "DELETE" });
  await loadAdminComments();
  await loadWorks();
}

async function createSingleFromWork(awemeId) {
  const w = state.works.find((x) => x.aweme_id === awemeId);
  if (!w) return;
  await api("/api/articles", {
    method: "POST",
    body: JSON.stringify({
      title: w.title,
      author_name: w.author_name || "",
      aweme_ids: [awemeId],
    }),
  });
  alert(`已发布到前台：《${w.title}》`);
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
  const firstWork = state.works.find((w) => w.aweme_id === state.mergeOrderIds[0]);
  await api("/api/articles", {
    method: "POST",
    body: JSON.stringify({
      title,
      subtitle: document.getElementById("mergeSubtitle").value.trim(),
      author_name: firstWork?.author_name || "",
      aweme_ids: state.mergeOrderIds,
      clean_tags: document.getElementById("mergeCleanTags").checked,
      auto_paragraph: document.getElementById("mergeAutoParagraph").checked,
      paragraph_indent: document.getElementById("mergeIndent").checked,
    }),
  });
  closeMergeModal();
  state.selectedWorkIds.clear();
  await loadWorks();
  switchAdminTab("articles");
}

/* 文章管理 */
async function loadAdminArticles() {
  const data = await api("/api/articles");
  state.articles = data.articles || [];
  const validIds = new Set(state.articles.map((a) => a.id));
  state.selectedArticleIds.forEach((id) => {
    if (!validIds.has(id)) state.selectedArticleIds.delete(id);
  });
  renderAdminArticles();
}

function getFilteredArticles() {
  const q = ((document.getElementById("articlesSearch")?.value) || "").trim().toLowerCase();
  return state.articles.filter(
    (a) =>
      !q ||
      (a.title || "").toLowerCase().includes(q) ||
      (a.author_name || "").toLowerCase().includes(q)
  );
}

function renderAdminArticles() {
  const list = getFilteredArticles();
  const container = document.getElementById("adminArticlesList");
  if (!list.length) {
    container.innerHTML = `<div class="panel-card"><p class="muted">暂无匹配的已发布文章。</p></div>`;
    updateSelectedArticlesCount();
    return;
  }
  container.innerHTML = list
    .map(
      (a) => `
    <div class="work-row">
      <input type="checkbox" ${state.selectedArticleIds.has(a.id) ? "checked" : ""} onchange="toggleArticleSelect(${a.id}, this.checked)" />
      <div class="work-info">
        <div class="work-title">${escapeHtml(a.title)}</div>
        <div class="work-sub">${escapeHtml(a.author_name || "未知作者")} · ${a.chapter_count} 章 · ${a.word_count ? a.word_count.toLocaleString("zh-CN") + " 字" : "0 字"}</div>
      </div>
      <div class="row-actions">
        <label class="checkbox-label"><input type="checkbox" ${a.clean_tags ? "checked" : ""} onchange="toggleArticleOpt(${a.id}, 'clean_tags', this.checked)" /> 去标签</label>
        <label class="checkbox-label"><input type="checkbox" ${a.auto_paragraph !== 0 ? "checked" : ""} onchange="toggleArticleOpt(${a.id}, 'auto_paragraph', this.checked)" /> 智能分段</label>
        <button class="btn btn-outline btn-sm" onclick="openManageChaptersModal(${a.id})">管理章节</button>
        <a class="btn btn-outline btn-sm" href="/?article=${a.id}" target="_blank">预览</a>
        <button class="btn btn-danger btn-sm" onclick="deleteAdminArticle(${a.id})">删除</button>
      </div>
    </div>`
    )
    .join("");
  updateSelectedArticlesCount();
}

function toggleArticleSelect(id, checked) {
  if (checked) state.selectedArticleIds.add(id);
  else state.selectedArticleIds.delete(id);
  updateSelectedArticlesCount();
}

function toggleSelectAllArticles() {
  const visible = getFilteredArticles();
  const allSelected = visible.length && visible.every((a) => state.selectedArticleIds.has(a.id));
  visible.forEach((a) => {
    if (allSelected) state.selectedArticleIds.delete(a.id);
    else state.selectedArticleIds.add(a.id);
  });
  renderAdminArticles();
}

function updateSelectedArticlesCount() {
  const c = state.selectedArticleIds.size;
  const cntEl = document.getElementById("selectedArticlesCount");
  const btn = document.getElementById("batchDeleteArticlesBtn");
  if (cntEl) cntEl.textContent = c;
  if (btn) btn.disabled = c === 0;
}

async function batchDeleteSelectedArticles() {
  const article_ids = Array.from(state.selectedArticleIds);
  if (!article_ids.length) return;
  if (!confirm(`确定批量删除选中的 ${article_ids.length} 篇文章/合集吗？（不会删除素材库原文）`)) return;
  await api("/api/articles/batch-delete", {
    method: "POST",
    body: JSON.stringify({ article_ids }),
  });
  state.selectedArticleIds.clear();
  await loadAdminArticles();
}

async function toggleArticleOpt(id, key, val) {
  await api(`/api/articles/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ [key]: val }),
  });
}

async function deleteAdminArticle(id) {
  if (!confirm("确定删除该文章吗？")) return;
  await api(`/api/articles/${id}`, { method: "DELETE" });
  state.selectedArticleIds.delete(id);
  await loadAdminArticles();
}

/* 合集章节批量管理弹窗 */
function showChaptersStatus(msg, type = "info") {
  const el = document.getElementById("chaptersModalStatus");
  if (!el) return;
  el.textContent = msg;
  el.className = `status-banner ${type}`;
  el.classList.remove("hidden");
}

async function openManageChaptersModal(articleId) {
  state.selectedChapterIds.clear();
  state.selectedAddWorkIds.clear();
  document.getElementById("addWorksPanel").classList.add("hidden");
  document.getElementById("chaptersModalStatus").classList.add("hidden");
  document.getElementById("modalChapSearch").value = "";
  document.getElementById("modalChaptersList").innerHTML = `<p class="muted">加载中...</p>`;
  document.getElementById("manageChaptersModal").classList.remove("hidden");

  const data = await api(`/api/articles/${articleId}`);
  state.managingArticle = data.article;
  document.getElementById("editArtTitle").value = state.managingArticle.title || "";
  document.getElementById("editArtSubtitle").value = state.managingArticle.subtitle || "";
  renderModalChapters();
}

function closeManageChaptersModal() {
  state.managingArticle = null;
  state.selectedChapterIds.clear();
  state.selectedAddWorkIds.clear();
  document.getElementById("manageChaptersModal").classList.add("hidden");
  loadAdminArticles();
}

async function saveArticleMeta() {
  if (!state.managingArticle) return;
  const title = document.getElementById("editArtTitle").value.trim();
  if (!title) return alert("标题不能为空");
  const subtitle = document.getElementById("editArtSubtitle").value.trim();
  const data = await api(`/api/articles/${state.managingArticle.id}`, {
    method: "PATCH",
    body: JSON.stringify({ title, subtitle }),
  });
  state.managingArticle = data.article;
  showChaptersStatus("已保存标题与副标题。", "success");
}

function getVisibleModalChapters() {
  if (!state.managingArticle) return [];
  const q = (document.getElementById("modalChapSearch").value || "").trim().toLowerCase();
  const chapters = state.managingArticle.chapters || [];
  return chapters.filter(
    (ch) =>
      !q ||
      (ch.display_title || ch.title || "").toLowerCase().includes(q) ||
      (ch.raw_desc || "").toLowerCase().includes(q)
  );
}

function renderModalChapters() {
  const list = getVisibleModalChapters();
  const container = document.getElementById("modalChaptersList");
  if (!list.length) {
    container.innerHTML = `<p class="muted" style="padding:10px 0;">暂无匹配章节。</p>`;
    updateSelectedChapCount();
    return;
  }
  container.innerHTML = list
    .map((ch) => {
      const checked = state.selectedChapterIds.has(ch.chapter_id) ? "checked" : "";
      const dateStr = ch.create_time ? new Date(ch.create_time * 1000).toLocaleDateString("zh-CN") : "";
      const descLen = (ch.raw_desc || "").trim().length;
      const lenTag = descLen === 0 ? `<span class="admin-cmt-badge danger">0 字</span>` : `<span>${descLen} 字</span>`;
      return `
        <div class="admin-chap-row">
          <input type="checkbox" ${checked} onchange="toggleChapterSelect(${ch.chapter_id}, this.checked)" />
          <span class="admin-chap-num">${ch.chapter_order + 1}</span>
          <div class="admin-chap-info">
            <div class="admin-chap-title">${escapeHtml(ch.display_title || ch.title)}</div>
            <div class="admin-chap-sub">${dateStr} · ${lenTag} · ${ch.comment_count || 0} 条评论</div>
          </div>
          <div class="row-actions">
            <button class="btn btn-outline btn-sm" data-aid="${escapeHtml(ch.aweme_id)}" onclick="openCommentsModal(this.dataset.aid)">评论</button>
            <button class="btn btn-danger btn-sm" onclick="removeSingleChapter(${ch.chapter_id})">移出</button>
          </div>
        </div>`;
    })
    .join("");
  updateSelectedChapCount();
}

function toggleChapterSelect(chapId, checked) {
  if (checked) state.selectedChapterIds.add(chapId);
  else state.selectedChapterIds.delete(chapId);
  updateSelectedChapCount();
}

function toggleSelectAllChapters() {
  const visible = getVisibleModalChapters();
  const allSelected = visible.length && visible.every((ch) => state.selectedChapterIds.has(ch.chapter_id));
  visible.forEach((ch) => {
    if (allSelected) state.selectedChapterIds.delete(ch.chapter_id);
    else state.selectedChapterIds.add(ch.chapter_id);
  });
  renderModalChapters();
}

function selectShortChapters(threshold = 200) {
  if (!state.managingArticle) return;
  let picked = 0;
  (state.managingArticle.chapters || []).forEach((ch) => {
    if ((ch.raw_desc || "").trim().length < threshold) {
      state.selectedChapterIds.add(ch.chapter_id);
      picked += 1;
    }
  });
  renderModalChapters();
  showChaptersStatus(
    picked ? `已勾选 ${picked} 个不足 ${threshold} 字的短章节（含空简介）。` : `当前合集中没有不足 ${threshold} 字的短章节。`,
    "info"
  );
}

function updateSelectedChapCount() {
  const c = state.selectedChapterIds.size;
  document.getElementById("selectedChapCount").textContent = c;
  document.getElementById("batchRemoveChapBtn").disabled = c === 0;
  document.getElementById("batchChapCommentsBtn").disabled = c === 0;
}

async function removeSingleChapter(chapId) {
  if (!state.managingArticle) return;
  if (!confirm("确定将该章节移出合集吗？（不会删除素材库原文）")) return;
  const data = await api(`/api/articles/${state.managingArticle.id}/chapters/remove`, {
    method: "POST",
    body: JSON.stringify({ chapter_ids: [chapId] }),
  });
  state.managingArticle = data.article;
  state.selectedChapterIds.delete(chapId);
  document.getElementById("editArtSubtitle").value = state.managingArticle.subtitle || "";
  renderModalChapters();
  showChaptersStatus("已移出章节并重排顺序。", "success");
}

async function batchRemoveSelectedChapters() {
  if (!state.managingArticle) return;
  const chapter_ids = Array.from(state.selectedChapterIds);
  if (!chapter_ids.length) return;
  if (!confirm(`确定移出选中的 ${chapter_ids.length} 个章节吗？（不会删除素材库原文）`)) return;
  const data = await api(`/api/articles/${state.managingArticle.id}/chapters/remove`, {
    method: "POST",
    body: JSON.stringify({ chapter_ids }),
  });
  state.managingArticle = data.article;
  state.selectedChapterIds.clear();
  document.getElementById("editArtSubtitle").value = state.managingArticle.subtitle || "";
  renderModalChapters();
  showChaptersStatus(`已批量移出 ${chapter_ids.length} 个章节。`, "success");
}

async function sortModalChapters(mode) {
  if (!state.managingArticle) return;
  const data = await api(`/api/articles/${state.managingArticle.id}/chapters/sort`, {
    method: "POST",
    body: JSON.stringify({ mode }),
  });
  state.managingArticle = data.article;
  renderModalChapters();
  showChaptersStatus(mode === "time_desc" ? "已按发布时间倒序重排。" : "已按发布时间正序重排。", "success");
}

async function batchScrapeChapterComments() {
  if (!state.managingArticle) return;
  const aweme_ids = (state.managingArticle.chapters || [])
    .filter((ch) => state.selectedChapterIds.has(ch.chapter_id))
    .map((ch) => ch.aweme_id);
  if (!aweme_ids.length) return;
  const btn = document.getElementById("batchChapCommentsBtn");
  btn.disabled = true;
  btn.textContent = "采集中...";
  showChaptersStatus(`正在依次采集 ${aweme_ids.length} 个章节的评论，请稍候...`, "info");
  try {
    const res = await api("/api/works/comments/batch-scrape", {
      method: "POST",
      body: JSON.stringify({ aweme_ids, max_comments: 30, include_replies: true }),
    });
    const refreshed = await api(`/api/articles/${state.managingArticle.id}`);
    state.managingArticle = refreshed.article;
    renderModalChapters();
    showChaptersStatus(`评论采集完成：成功 ${res.succeeded} / ${res.total_works} 章，共 ${res.total_comments} 条评论。`, "success");
  } catch (err) {
    showChaptersStatus(`批量采集失败：${err.message}`, "error");
  } finally {
    btn.textContent = "批量采评论";
    updateSelectedChapCount();
  }
}

async function toggleAddWorksPanel() {
  const panel = document.getElementById("addWorksPanel");
  const opening = panel.classList.contains("hidden");
  panel.classList.toggle("hidden", !opening);
  if (opening) {
    if (!state.works.length) await loadWorks();
    const sel = document.getElementById("addWorksAuthorFilter");
    const authors = new Map();
    state.works.forEach((w) => {
      if (w.author_id) authors.set(w.author_id, w.author_name || w.author_id);
    });
    sel.innerHTML = `<option value="">全部作者</option>`;
    authors.forEach((name, id) => {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = name;
      sel.appendChild(opt);
    });
    renderAddWorksList();
  }
}

function getAvailableWorksToAdd() {
  if (!state.managingArticle) return [];
  const existing = new Set((state.managingArticle.chapters || []).map((c) => c.aweme_id));
  const authorId = document.getElementById("addWorksAuthorFilter").value;
  const q = (document.getElementById("addWorksSearch").value || "").trim().toLowerCase();
  return state.works.filter(
    (w) =>
      !existing.has(w.aweme_id) &&
      (!authorId || w.author_id === authorId) &&
      (!q || (w.title || "").toLowerCase().includes(q))
  );
}

function renderAddWorksList() {
  const list = getAvailableWorksToAdd();
  const container = document.getElementById("addWorksList");
  if (!list.length) {
    container.innerHTML = `<p class="muted" style="padding:8px;">暂无可追加的素材。</p>`;
    updateAddWorksCount();
    return;
  }
  container.innerHTML = list
    .map((w) => {
      const checked = state.selectedAddWorkIds.has(w.aweme_id) ? "checked" : "";
      const dateStr = w.create_time ? new Date(w.create_time * 1000).toLocaleDateString("zh-CN") : "";
      return `
        <div class="admin-chap-row">
          <input type="checkbox" ${checked} data-aid="${escapeHtml(w.aweme_id)}" onchange="toggleAddWorkSelect(this.dataset.aid, this.checked)" />
          <div class="admin-chap-info">
            <div class="admin-chap-title">${escapeHtml(w.title)}</div>
            <div class="admin-chap-sub">${escapeHtml(w.author_name || "")} · ${dateStr} · ${(w.raw_desc || "").trim().length} 字</div>
          </div>
        </div>`;
    })
    .join("");
  updateAddWorksCount();
}

function toggleAddWorkSelect(awemeId, checked) {
  if (checked) state.selectedAddWorkIds.add(awemeId);
  else state.selectedAddWorkIds.delete(awemeId);
  updateAddWorksCount();
}

function toggleSelectAllAddWorks() {
  const visible = getAvailableWorksToAdd();
  const allSelected = visible.length && visible.every((w) => state.selectedAddWorkIds.has(w.aweme_id));
  visible.forEach((w) => {
    if (allSelected) state.selectedAddWorkIds.delete(w.aweme_id);
    else state.selectedAddWorkIds.add(w.aweme_id);
  });
  renderAddWorksList();
}

function updateAddWorksCount() {
  const c = state.selectedAddWorkIds.size;
  document.getElementById("selectedAddWorksCount").textContent = c;
  document.getElementById("confirmAddWorksBtn").disabled = c === 0;
}

async function confirmAddWorksToArticle() {
  if (!state.managingArticle) return;
  const aweme_ids = Array.from(state.selectedAddWorkIds);
  if (!aweme_ids.length) return;
  const data = await api(`/api/articles/${state.managingArticle.id}/chapters/add`, {
    method: "POST",
    body: JSON.stringify({ aweme_ids }),
  });
  state.managingArticle = data.article;
  state.selectedAddWorkIds.clear();
  document.getElementById("editArtSubtitle").value = state.managingArticle.subtitle || "";
  renderModalChapters();
  renderAddWorksList();
  showChaptersStatus(`已追加 ${aweme_ids.length} 篇素材到合集。`, "success");
}

/* 安全与抖音登录 */
async function refreshDouyinAuth() {
  try {
    const data = await api("/api/auth/status");
    const badge = document.getElementById("douyinAuthBadge");
    setStatusPill(badge, data.logged_in ? "已登录" : "未登录", data.logged_in ? "ok" : "muted");
  } catch {}
}

async function douyinQrLogin() {
  const btn = document.getElementById("douyinLoginBtn");
  btn.disabled = true;
  btn.textContent = "请在弹出窗口扫码...";
  try {
    await api("/api/auth/login", { method: "POST" });
    await refreshDouyinAuth();
  } finally {
    btn.disabled = false;
    btn.textContent = "本地扫码登录抖音";
  }
}

async function douyinLogout() {
  await api("/api/auth/logout", { method: "POST" });
  await refreshDouyinAuth();
}

function exportDouyinState() {
  window.open("/api/auth/export", "_blank");
}

async function importDouyinStateFile() {
  const fileInput = document.getElementById("authStateFile");
  const statusEl = document.getElementById("douyinAuthStatus");
  const btn = document.getElementById("importStateBtn");
  if (!fileInput.files || !fileInput.files.length) {
    statusEl.textContent = "请先点击「选择文件」选中导出的 douyin_auth_state.json";
    statusEl.className = "status-banner error";
    statusEl.classList.remove("hidden");
    return;
  }
  btn.disabled = true;
  btn.textContent = "导入中...";
  statusEl.textContent = "正在写入登录态到服务器持久化目录，请稍候...";
  statusEl.className = "status-banner";
  statusEl.classList.remove("hidden");
  const form = new FormData();
  form.append("file", fileInput.files[0]);
  try {
    const res = await fetch("/api/auth/import", { method: "POST", body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.detail || `导入失败 (${res.status})`);
    fileInput.value = "";
    statusEl.textContent = "登录态文件导入成功，已写入服务器持久化浏览器目录！";
    statusEl.className = "status-banner success";
    await refreshDouyinAuth();
  } catch (err) {
    statusEl.textContent = err.message;
    statusEl.className = "status-banner error";
  } finally {
    btn.disabled = false;
    btn.textContent = "导入登录态文件";
  }
}

async function refreshApiTokenStatus() {
  try {
    const data = await api("/api/admin/token");
    const badge = document.getElementById("apiTokenBadge");
    setStatusPill(badge, data.configured ? "已启用" : "未配置", data.configured ? "ok" : "muted");
  } catch {}
}

async function generateApiToken() {
  const data = await api("/api/admin/token", { method: "POST" });
  const box = document.getElementById("apiTokenDisplay");
  box.innerHTML = `<strong>请立即复制保存（仅显示一次）：</strong><br/><code>${escapeHtml(data.token)}</code>`;
  box.classList.remove("hidden");
  await refreshApiTokenStatus();
}

async function revokeApiToken() {
  if (!confirm("确定吊销当前 API Token 吗？")) return;
  await api("/api/admin/token", { method: "DELETE" });
  document.getElementById("apiTokenDisplay").classList.add("hidden");
  await refreshApiTokenStatus();
}

async function importDouyinCookie() {
  const cookie = document.getElementById("cookieInput").value.trim();
  const statusEl = document.getElementById("secStatus");
  try {
    await api("/api/auth/cookie", {
      method: "POST",
      body: JSON.stringify({ cookie }),
    });
    document.getElementById("cookieInput").value = "";
    statusEl.textContent = "Cookie 导入成功，已写入持久化环境。";
    statusEl.className = "status-banner success";
    statusEl.classList.remove("hidden");
    await refreshDouyinAuth();
  } catch (err) {
    statusEl.textContent = err.message;
    statusEl.className = "status-banner error";
    statusEl.classList.remove("hidden");
  }
}

async function changeAdminPassword() {
  const old_password = document.getElementById("oldPwd").value;
  const new_password = document.getElementById("newPwd").value;
  const statusEl = document.getElementById("secStatus");
  try {
    await api("/api/admin/password", {
      method: "POST",
      body: JSON.stringify({ old_password, new_password }),
    });
    document.getElementById("oldPwd").value = "";
    document.getElementById("newPwd").value = "";
    statusEl.textContent = "管理员密码已更新，其他设备会话已失效！";
    statusEl.className = "status-banner success";
    statusEl.classList.remove("hidden");
  } catch (err) {
    statusEl.textContent = err.message;
    statusEl.className = "status-banner error";
    statusEl.classList.remove("hidden");
  }
}

function escapeHtml(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

checkAdminSession();

/* ---------- 本地模式：Cloudflare Worker 一键推送同步 ---------- */
function showCloudSyncStatus(msg, type = "info") {
  const el = document.getElementById("cloudSyncStatus");
  if (!el) return;
  el.textContent = msg;
  el.className = `status-banner ${type}`;
  el.classList.remove("hidden");
}

function applyCloudSyncConfigUI(cfg) {
  state.cloudSyncConfigured = Boolean(cfg?.configured);
  const badge = document.getElementById("cloudSyncBadge");
  const urlInput = document.getElementById("cloudServerUrl");
  const tokHint = document.getElementById("cloudTokenSavedHint");
  const pushBar = document.getElementById("localCloudPushBar");
  const pushHint = document.getElementById("localCloudPushHint");
  if (urlInput && cfg?.server_url !== undefined) urlInput.value = cfg.server_url || "";
  if (tokHint) {
    tokHint.textContent = cfg?.has_token ? `（已保存：${cfg.token_preview}）` : "";
  }
  if (badge) {
    if (cfg?.configured) {
      const lastStr = cfg.last_sync_at ? ` · ${cfg.last_sync_at.replace("T", " ")}` : "";
      setStatusPill(badge, `已配置${lastStr}`, "ok");
    } else {
      setStatusPill(badge, "未配置", "muted");
    }
  }
  if (pushBar) {
    pushBar.classList.toggle("hidden", !state.scraperEnabled || !state.cloudSyncConfigured);
  }
  if (pushHint && cfg?.configured) {
    const last = cfg.last_sync_at ? `（上次同步：${cfg.last_sync_at.replace("T", " ")}）` : "";
    pushHint.textContent = `已绑定云端：${cfg.server_url}${last}`;
  }
}

async function loadCloudSyncConfig() {
  if (!state.scraperEnabled) return;
  try {
    const cfg = await api("/api/cloud-sync/config");
    applyCloudSyncConfigUI(cfg);
  } catch {}
}

async function saveCloudSyncConfig() {
  const server_url = (document.getElementById("cloudServerUrl")?.value || "").trim();
  const api_token = (document.getElementById("cloudApiToken")?.value || "").trim();
  try {
    const payload = { server_url };
    if (api_token) payload.api_token = api_token;
    const cfg = await api("/api/cloud-sync/config", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const tokInput = document.getElementById("cloudApiToken");
    if (tokInput) tokInput.value = "";
    applyCloudSyncConfigUI(cfg);
    showCloudSyncStatus("云端推送配置已保存到本地 data/auth/cloud_sync.json。", "success");
  } catch (err) {
    showCloudSyncStatus(`保存失败：${err.message}`, "error");
  }
}

async function testCloudSyncConfig() {
  const server_url = (document.getElementById("cloudServerUrl")?.value || "").trim();
  const api_token = (document.getElementById("cloudApiToken")?.value || "").trim();
  showCloudSyncStatus("正在测试连接 Cloudflare Worker...", "info");
  try {
    const payload = {};
    if (server_url) payload.server_url = server_url;
    if (api_token) payload.api_token = api_token;
    const res = await api("/api/cloud-sync/test", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    showCloudSyncStatus(`连接成功！目标站点：${res.server_url}（鉴权身份：${res.username}）`, "success");
  } catch (err) {
    showCloudSyncStatus(`连接失败：${err.message}`, "error");
  }
}

async function triggerCloudPush(force = false) {
  if (!state.cloudSyncConfigured) {
    switchAdminTab("security");
    showCloudSyncStatus("请先填写并保存 Cloudflare Worker 网站地址与 API Token。", "error");
    return;
  }
  if (force && !confirm("确定强制全量覆盖推送所有封面、作品、合集与评论到云端吗？")) return;
  const btns = [
    document.getElementById("topbarCloudPushBtn"),
    document.getElementById("cloudPushBtn"),
    document.getElementById("cloudForcePushBtn"),
  ].filter(Boolean);
  btns.forEach((b) => { b.disabled = true; });
  const topBtn = document.getElementById("topbarCloudPushBtn");
  const origTopText = topBtn ? topBtn.textContent : "";
  if (topBtn) topBtn.textContent = "推送同步中...";
  showCloudSyncStatus(force ? "正在全量推送到 Cloudflare Worker..." : "正在增量推送到 Cloudflare Worker...", "info");
  showImportStatus("正在同步本地数据与 WebP 封面到 Cloudflare Worker，请稍候...", "info");
  try {
    const res = await api("/api/cloud-sync/push", {
      method: "POST",
      body: JSON.stringify({ force: Boolean(force), workers: 4 }),
    });
    const r = res.result || {};
    const summary = `同步成功！封面上传 ${r.covers_uploaded || 0}（跳过 ${r.covers_skipped || 0}），作品 ${r.works_synced || 0}，文章/合集 ${r.articles_synced || 0}，评论 ${r.comments_synced || 0}。`;
    applyCloudSyncConfigUI(res.config);
    showCloudSyncStatus(summary, "success");
    showImportStatus(summary, "success");
  } catch (err) {
    showCloudSyncStatus(`同步失败：${err.message}`, "error");
    showImportStatus(`同步失败：${err.message}`, "error");
  } finally {
    btns.forEach((b) => { b.disabled = false; });
    if (topBtn) topBtn.textContent = origTopText || "一键推送云端";
  }
}

/* ---------- 云端模式：读者自注册邮箱配置 & 读者列表 ---------- */
function toggleEmailProviderFields() {
  const provider = document.getElementById("emailProvider")?.value || "none";
  const whGroup = document.getElementById("emailWebhookGroup");
  const apiKeyGroup = document.getElementById("emailApiKeyGroup");
  const smtpGroup = document.getElementById("emailSmtpGroup");
  const hintEl = document.getElementById("emailProviderHint");
  if (whGroup) whGroup.classList.toggle("hidden", provider !== "webhook");
  if (apiKeyGroup) apiKeyGroup.classList.toggle("hidden", provider === "none" || provider === "smtp");
  if (smtpGroup) smtpGroup.classList.toggle("hidden", provider !== "smtp");
  if (hintEl) {
    if (provider === "brevo") {
      hintEl.textContent = "在 Brevo 后台 SMTP & API → API Keys 创建（通常以 xkeysib- 开头），免费额度 300 封/天。";
      hintEl.classList.remove("hidden");
    } else if (provider === "resend") {
      hintEl.textContent = "在 Resend 后台 API Keys 创建（通常以 re_ 开头），免费额度 3000 封/月。";
      hintEl.classList.remove("hidden");
    } else if (provider === "smtp") {
      hintEl.textContent = "可添加多个阿里云 / Brevo / QQ 等 SMTP 通道，启用后按顺序轮询并自动容灾切换。";
      hintEl.classList.remove("hidden");
    } else {
      hintEl.textContent = "";
      hintEl.classList.add("hidden");
    }
  }
}

function applySmtpPreset(preset) {
  const hostEl = document.getElementById("emailSmtpHost");
  if (hostEl) {
    // legacy noop guard
  }
  const editHost = document.getElementById("smtpEditHost");
  const editPort = document.getElementById("smtpEditPort");
  const editSec = document.getElementById("smtpEditSecurity");
  const editLimit = document.getElementById("smtpEditDailyLimit");
  const editLabel = document.getElementById("smtpEditLabel");
  if (preset === "aliyun") {
    if (editHost) editHost.value = "smtpdm.aliyun.com";
    if (editPort) editPort.value = "465";
    if (editSec) editSec.value = "tls";
    if (editLimit) editLimit.value = "200";
    if (editLabel && !editLabel.value.trim()) editLabel.value = "阿里云邮件推送";
  } else if (preset === "brevo") {
    if (editHost) editHost.value = "smtp-relay.brevo.com";
    if (editPort) editPort.value = "587";
    if (editSec) editSec.value = "starttls";
    if (editLimit) editLimit.value = "300";
    if (editLabel && !editLabel.value.trim()) editLabel.value = "Brevo SMTP";
  } else if (preset === "qq") {
    if (editHost) editHost.value = "smtp.qq.com";
    if (editPort) editPort.value = "465";
    if (editSec) editSec.value = "tls";
    if (editLimit) editLimit.value = "100";
    if (editLabel && !editLabel.value.trim()) editLabel.value = "QQ 邮箱 SMTP";
  }
}

function onSmtpSecurityChange() {
  const secEl = document.getElementById("smtpEditSecurity");
  const portEl = document.getElementById("smtpEditPort");
  if (!secEl || !portEl) return;
  const cur = String(portEl.value || "").trim();
  if (secEl.value === "tls" && (!cur || cur === "587")) {
    portEl.value = "465";
  } else if (secEl.value === "starttls" && (!cur || cur === "465")) {
    portEl.value = "587";
  }
}

function serializeSmtpAccountsWithoutPass(accounts) {
  return (accounts || []).map((a) => ({
    id: a.id,
    label: a.label,
    enabled: Boolean(a.enabled),
    host: a.host,
    port: Number(a.port || 587),
    security: a.security === "tls" ? "tls" : "starttls",
    user: a.user,
    from_email: a.from_email || "",
    from_name: a.from_name || "",
    daily_limit: Number(a.daily_limit || 0),
  }));
}

function renderSmtpAccountsList() {
  const cfg = state.emailConfig || {};
  const list = Array.isArray(cfg.smtp_accounts) ? cfg.smtp_accounts : [];
  const summaryEl = document.getElementById("smtpPoolSummary");
  const container = document.getElementById("smtpAccountsList");
  const enabledReady = list.filter((a) => a.enabled && a.ready).length;
  const totalSent = list.reduce((s, a) => s + Number(a.sent_today || 0), 0);
  if (summaryEl) {
    summaryEl.textContent = list.length
      ? `共 ${list.length} 个通道，已启用且可用 ${enabledReady} 个 · 今日累计发出 ${totalSent} 封`
      : "暂无 SMTP 通道，点击右侧「+ 新增 SMTP 通道」添加。";
  }
  if (!container) return;
  if (!list.length) {
    container.innerHTML = `<p class="muted" style="font-size:0.84rem;margin:0;">尚未添加任何 SMTP 发信通道。</p>`;
    return;
  }
  container.innerHTML = list
    .map((a) => {
      const checked = a.enabled ? "checked" : "";
      const limitStr = a.daily_limit > 0 ? `${a.sent_today || 0}/${a.daily_limit}` : `${a.sent_today || 0}/不限`;
      const statusTag = !a.ready
        ? `<span class="admin-cmt-badge danger">配置未完整</span>`
        : a.enabled
          ? `<span class="admin-cmt-badge ok">轮询中</span>`
          : `<span class="admin-cmt-badge">已停用</span>`;
      const errHtml = a.last_error
        ? `<div class="work-sub" style="color:var(--danger);margin-top:2px;">最近错误：${escapeHtml(a.last_error)}</div>`
        : "";
      const senderStr = a.from_email || cfg.from_email || "未设发件邮箱";
      return `
        <div class="work-row" style="padding:10px 12px;gap:10px;">
          <input type="checkbox" ${checked} data-smtp-id="${escapeHtml(a.id)}" onchange="toggleSingleSmtpEnabled(this.dataset.smtpId, this.checked)" title="启用或停用此通道" />
          <div class="work-info">
            <div class="work-title" style="font-size:0.9rem;">${escapeHtml(a.label || a.host)} ${statusTag}</div>
            <div class="work-sub">${escapeHtml(a.host)}:${a.port} (${escapeHtml(a.security === "tls" ? "SSL/TLS" : "STARTTLS")}) · ${escapeHtml(senderStr)} · 今日 ${limitStr}</div>
            ${errHtml}
          </div>
          <div class="row-actions">
            <button type="button" class="btn btn-outline btn-sm" data-smtp-id="${escapeHtml(a.id)}" onclick="testSingleSmtpAccount(this.dataset.smtpId)">测试</button>
            <button type="button" class="btn btn-outline btn-sm" data-smtp-id="${escapeHtml(a.id)}" onclick="openSmtpEditor(this.dataset.smtpId)">编辑</button>
            <button type="button" class="btn btn-danger btn-sm" data-smtp-id="${escapeHtml(a.id)}" onclick="deleteSmtpAccount(this.dataset.smtpId)">删除</button>
          </div>
        </div>`;
    })
    .join("");
}

function openSmtpEditor(id) {
  const editor = document.getElementById("smtpAccountEditor");
  const titleEl = document.getElementById("smtpEditorTitle");
  const list = Array.isArray(state.emailConfig?.smtp_accounts) ? state.emailConfig.smtp_accounts : [];
  const existing = id ? list.find((a) => a.id === id) : null;
  state.editingSmtpId = existing ? existing.id : null;
  if (titleEl) titleEl.textContent = existing ? `编辑通道：${existing.label}` : "新增 SMTP 通道";
  document.getElementById("smtpEditEnabled").checked = existing ? Boolean(existing.enabled) : true;
  document.getElementById("smtpEditLabel").value = existing?.label || "";
  document.getElementById("smtpEditDailyLimit").value = String(existing?.daily_limit ?? 0);
  document.getElementById("smtpEditHost").value = existing?.host || "";
  document.getElementById("smtpEditPort").value = String(existing?.port || 465);
  document.getElementById("smtpEditSecurity").value = existing?.security === "starttls" ? "starttls" : "tls";
  document.getElementById("smtpEditUser").value = existing?.user || "";
  document.getElementById("smtpEditPass").value = "";
  const hint = document.getElementById("smtpEditPassHint");
  if (hint) hint.textContent = existing?.has_pass ? `（已保存：${existing.pass_preview}）` : "";
  document.getElementById("smtpEditFromEmail").value = existing?.from_email || "";
  document.getElementById("smtpEditFromName").value = existing?.from_name || "";
  if (editor) editor.classList.remove("hidden");
}

function closeSmtpEditor() {
  state.editingSmtpId = null;
  const editor = document.getElementById("smtpAccountEditor");
  if (editor) editor.classList.add("hidden");
}

async function persistSmtpAccounts(nextAccounts, successMsg) {
  try {
    const cfg = await api("/api/admin/email-config", {
      method: "POST",
      body: JSON.stringify({
        provider: document.getElementById("emailProvider")?.value || state.emailConfig?.provider || "smtp",
        smtp_accounts: nextAccounts,
      }),
    });
    applyEmailConfigUI(cfg);
    if (successMsg) showEmailConfigStatus(successMsg, "success");
  } catch (err) {
    showEmailConfigStatus(`操作失败：${err.message}`, "error");
    renderSmtpAccountsList();
  }
}

async function saveSmtpEditorItem() {
  const list = Array.isArray(state.emailConfig?.smtp_accounts) ? state.emailConfig.smtp_accounts : [];
  const host = (document.getElementById("smtpEditHost")?.value || "").trim();
  const user = (document.getElementById("smtpEditUser")?.value || "").trim();
  const port = parseInt(document.getElementById("smtpEditPort")?.value || "465", 10);
  const pass = (document.getElementById("smtpEditPass")?.value || "").trim();
  if (!host || !user) {
    showEmailConfigStatus("请填写 SMTP 服务器地址和登录用户名。", "error");
    return;
  }
  const item = {
    id: state.editingSmtpId || undefined,
    label: (document.getElementById("smtpEditLabel")?.value || "").trim() || host,
    enabled: Boolean(document.getElementById("smtpEditEnabled")?.checked),
    host,
    port,
    security: document.getElementById("smtpEditSecurity")?.value === "starttls" ? "starttls" : "tls",
    user,
    from_email: (document.getElementById("smtpEditFromEmail")?.value || "").trim(),
    from_name: (document.getElementById("smtpEditFromName")?.value || "").trim(),
    daily_limit: Math.max(0, parseInt(document.getElementById("smtpEditDailyLimit")?.value || "0", 10) || 0),
  };
  if (pass) item.pass = pass;

  const serialized = serializeSmtpAccountsWithoutPass(list);
  let next;
  if (state.editingSmtpId) {
    next = serialized.map((a) => (a.id === state.editingSmtpId ? item : a));
  } else {
    next = [...serialized, item];
  }
  await persistSmtpAccounts(next, state.editingSmtpId ? "SMTP 通道已更新。" : "已新增 SMTP 通道。");
  closeSmtpEditor();
}

async function toggleSingleSmtpEnabled(id, enabled) {
  const list = Array.isArray(state.emailConfig?.smtp_accounts) ? state.emailConfig.smtp_accounts : [];
  const next = serializeSmtpAccountsWithoutPass(list).map((a) =>
    a.id === id ? { ...a, enabled: Boolean(enabled) } : a
  );
  await persistSmtpAccounts(next, enabled ? "已启用该 SMTP 通道。" : "已停用该 SMTP 通道。");
}

async function batchToggleSmtpAccounts(enabled) {
  const list = Array.isArray(state.emailConfig?.smtp_accounts) ? state.emailConfig.smtp_accounts : [];
  if (!list.length) return;
  const next = serializeSmtpAccountsWithoutPass(list).map((a) => ({
    ...a,
    enabled: Boolean(enabled),
  }));
  await persistSmtpAccounts(next, enabled ? "已批量启用全部 SMTP 通道。" : "已批量停用全部 SMTP 通道。");
}

async function deleteSmtpAccount(id) {
  const list = Array.isArray(state.emailConfig?.smtp_accounts) ? state.emailConfig.smtp_accounts : [];
  const target = list.find((a) => a.id === id);
  if (!confirm(`确定删除 SMTP 通道「${target?.label || id}」吗？`)) return;
  const next = serializeSmtpAccountsWithoutPass(list.filter((a) => a.id !== id));
  await persistSmtpAccounts(next, "已删除 SMTP 通道。");
}

async function testSingleSmtpAccount(id) {
  const to = (document.getElementById("emailTestRecipient")?.value || "").trim();
  if (!to) {
    document.getElementById("emailTestRecipient")?.focus();
    showEmailConfigStatus("请先在下方「输入你的邮箱发送测试邮件」中填写收件邮箱。", "error");
    return;
  }
  showEmailConfigStatus("正在通过指定通道发送测试邮件...", "info");
  try {
    const res = await api("/api/admin/email-config/test", {
      method: "POST",
      body: JSON.stringify({ to, smtp_account_id: id }),
    });
    showEmailConfigStatus(`测试邮件已通过「${res.via || id}」发送至 ${to}，请查收（如未收到请检查垃圾箱）！`, "success");
    await loadCloudEmailConfig();
  } catch (err) {
    showEmailConfigStatus(`测试发送失败：${err.message}`, "error");
    await loadCloudEmailConfig();
  }
}

function showEmailConfigStatus(msg, type = "info") {
  const el = document.getElementById("emailConfigStatus");
  if (!el) return;
  el.textContent = msg;
  el.className = `status-banner ${type}`;
  el.classList.remove("hidden");
}

function applyEmailConfigUI(cfg) {
  state.emailConfig = cfg;
  const badge = document.getElementById("emailConfigBadge");
  const regEl = document.getElementById("emailRegEnabled");
  const provEl = document.getElementById("emailProvider");
  const keyHint = document.getElementById("emailApiKeyHint");
  const fromEmailEl = document.getElementById("emailFromEmail");
  const fromNameEl = document.getElementById("emailFromName");
  const whEl = document.getElementById("emailWebhookUrl");
  if (regEl) regEl.checked = cfg.registration_enabled !== false;
  if (provEl) provEl.value = cfg.provider || "none";
  if (keyHint) keyHint.textContent = cfg.has_api_key ? `（已保存：${cfg.api_key_preview}）` : "";
  if (fromEmailEl) fromEmailEl.value = cfg.from_email || "";
  if (fromNameEl) fromNameEl.value = cfg.from_name || "";
  if (whEl) whEl.value = cfg.webhook_url || "";
  if (badge) {
    if (cfg.configured) {
      const detail =
        cfg.provider === "smtp"
          ? `SMTP 轮询 · ${cfg.smtp_enabled_count || 0}/${cfg.smtp_total_count || 0} 个启用`
          : cfg.provider;
      setStatusPill(badge, `已配置（${detail}）`, "ok");
    } else {
      setStatusPill(badge, "未配置", "muted");
    }
  }
  renderSmtpAccountsList();
  toggleEmailProviderFields();
}

async function loadCloudEmailConfig() {
  if (state.scraperEnabled) return;
  try {
    const cfg = await api("/api/admin/email-config");
    applyEmailConfigUI(cfg);
  } catch {}
}

async function saveEmailConfig() {
  const provider = document.getElementById("emailProvider")?.value || "none";
  const api_key = (document.getElementById("emailApiKey")?.value || "").trim();
  const payload = {
    provider,
    from_email: (document.getElementById("emailFromEmail")?.value || "").trim(),
    from_name: (document.getElementById("emailFromName")?.value || "").trim(),
    webhook_url: (document.getElementById("emailWebhookUrl")?.value || "").trim(),
    registration_enabled: Boolean(document.getElementById("emailRegEnabled")?.checked),
  };
  if (api_key) payload.api_key = api_key;
  if (Array.isArray(state.emailConfig?.smtp_accounts)) {
    payload.smtp_accounts = serializeSmtpAccountsWithoutPass(state.emailConfig.smtp_accounts);
  }
  try {
    const cfg = await api("/api/admin/email-config", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    const keyEl = document.getElementById("emailApiKey");
    if (keyEl) keyEl.value = "";
    applyEmailConfigUI(cfg);
    showEmailConfigStatus("发信配置已保存。", "success");
  } catch (err) {
    showEmailConfigStatus(`保存失败：${err.message}`, "error");
  }
}

async function sendTestEmailConfig() {
  const to = (document.getElementById("emailTestRecipient")?.value || "").trim();
  if (!to) return alert("请输入收件邮箱");
  const btn = document.getElementById("emailTestBtn");
  btn.disabled = true;
  btn.textContent = "发送中...";
  try {
    const res = await api("/api/admin/email-config/test", {
      method: "POST",
      body: JSON.stringify({ to }),
    });
    const viaLabel = res.via ? `（通道：${res.via}）` : "";
    showEmailConfigStatus(`测试邮件已发送至 ${to}${viaLabel}，请查收（如未收到请检查垃圾箱）！`, "success");
    await loadCloudEmailConfig();
  } catch (err) {
    showEmailConfigStatus(`发送失败：${err.message}`, "error");
    await loadCloudEmailConfig();
  } finally {
    btn.disabled = false;
    btn.textContent = "发送测试邮件";
  }
}

async function loadCloudReaders() {
  if (state.scraperEnabled) return;
  const container = document.getElementById("cloudReadersList");
  if (!container) return;
  try {
    const data = await api("/api/admin/readers");
    const readers = data.readers || [];
    if (!readers.length) {
      container.innerHTML = `<p class="muted">暂无已注册的阅读账户。</p>`;
      return;
    }
    container.innerHTML = readers
      .map(
        (u) => `
      <div class="work-row">
        <div class="work-info">
          <div class="work-title">${escapeHtml(u.nickname || u.email)}</div>
          <div class="work-sub">${escapeHtml(u.email)} · 已读 ${u.article_count || 0} 册 · 注册于 ${escapeHtml((u.created_at || "").slice(0, 10))}</div>
        </div>
        <div class="row-actions">
          <button class="btn btn-danger btn-sm" onclick="deleteCloudReader(${u.id})">删除</button>
        </div>
      </div>`
      )
      .join("");
  } catch (err) {
    container.innerHTML = `<p class="muted">加载失败：${escapeHtml(err.message)}</p>`;
  }
}

async function deleteCloudReader(userId) {
  if (!confirm("确定删除该阅读账户及其云端阅读记录吗？")) return;
  await api(`/api/admin/readers/${userId}`, { method: "DELETE" });
  await loadCloudReaders();
}

/* ---------- 云端模式：人机验证与防刷策略 ---------- */
function showCloudSecStatus(msg, type = "info") {
  const el = document.getElementById("cloudSecStatus");
  if (!el) return;
  el.textContent = msg;
  el.className = `status-banner ${type}`;
  el.classList.remove("hidden");
}

function applyCloudSecurityConfigUI(cfg) {
  const badge = document.getElementById("secTurnstileBadge");
  const enabledEl = document.getElementById("secTurnstileEnabled");
  const perEmailEl = document.getElementById("secEmailDailyPerEmail");
  const globalEl = document.getElementById("secEmailDailyGlobal");
  if (enabledEl) enabledEl.checked = cfg.turnstile_enabled !== false;
  if (perEmailEl) perEmailEl.value = String(cfg.email_daily_limit_per_email ?? 5);
  if (globalEl) globalEl.value = String(cfg.email_daily_limit_global ?? 80);
  if (badge) {
    const active = Boolean(cfg.turnstile_enabled && cfg.turnstile_sitekey && cfg.turnstile_secret_configured);
    if (active) {
      setStatusPill(badge, "已启用", "ok");
    } else if (!cfg.turnstile_enabled) {
      setStatusPill(badge, "已关闭", "muted");
    } else {
      setStatusPill(badge, "未就绪", "error");
    }
  }
}

async function loadCloudSecurityConfig() {
  if (state.scraperEnabled) return;
  try {
    const cfg = await api("/api/admin/security-config");
    applyCloudSecurityConfigUI(cfg);
  } catch {}
}

async function saveCloudSecurityConfig() {
  const payload = {
    turnstile_enabled: Boolean(document.getElementById("secTurnstileEnabled")?.checked),
    email_daily_limit_per_email: parseInt(document.getElementById("secEmailDailyPerEmail")?.value || "5", 10),
    email_daily_limit_global: parseInt(document.getElementById("secEmailDailyGlobal")?.value || "80", 10),
  };
  try {
    const cfg = await api("/api/admin/security-config", {
      method: "POST",
      body: JSON.stringify(payload),
    });
    applyCloudSecurityConfigUI(cfg);
    showCloudSecStatus("安全策略已保存并立即生效。", "success");
  } catch (err) {
    showCloudSecStatus(`保存失败：${err.message}`, "error");
  }
}
