# 抖音简介书 (Douyin Caption Book)

将抖音作者在简介（`desc`）中连载的长文、故事或图文作品完整采集到本地，自动下载封面图与背景音乐（BGM），形成可沉浸阅读、点击文章自动播放对应原声音乐的前后台分离 Web 应用，同时提供结构化 JSON 输出的 CLI 工具，方便人工或 AI Agent 自动化操作。

---

## 核心特性

- **完整信息采集**：支持手机分享短链（`v.douyin.com`）、网页 `/note/` 与 `/video/` 链接，以及作者主页/`sec_user_id` 批量抓取，完整提取标题、简介全文、封面图与背景音乐直链并本地持久化托管。
- **前后台分离架构**：
  - **公开前台（`/`）**：纯阅读界面，支持文章搜索、章节目录切换、阅读排版调节（字号、暖纸/护眼绿/夜间主题、首行缩进）、点击文章自动播放 BGM（离开阅读页自动停播）及导出 Markdown / 独立 HTML。
  - **受保护后台（`/admin`）**：集成管理员登录门禁与防爆破锁定（5 次失败锁定 15 分钟），支持单作品/作者批量采集、素材库编辑、多作品排序合并成书、排版预设及抖音登录态管理。
- **持久化登录态 & 跨环境迁移**：基于 Playwright `launch_persistent_context` 保存完整的浏览器上下文，支持后台一键导出/导入 `douyin_auth_state.json` 或粘贴 `Cookie`，方便本地扫码后迁移到无桌面 Linux 服务器。
- **AI 友好的 CLI 工具（`cli.py`）**：全命令输出标准 JSON，支持 AI Agent 直接调用完成采集、查询、编辑与发布。

---

## 快速启动

### 1. 安装依赖

```powershell
pip install -r requirements.txt
playwright install chromium
```

### 2. 启动服务

```powershell
python run.py
```

- 前台阅读页：`http://127.0.0.1:8000/`
- 后台管理页：`http://127.0.0.1:8000/admin`（默认账号 `admin`，默认密码 `admin123456`，首次登录后请及时在「登录与安全」中修改）

---

## CLI 工具使用教程（`cli.py`）

`cli.py` 直接操作本地数据库与 Playwright 采集器，所有命令均输出 UTF-8 格式的 JSON，非常适合脚本或 AI Agent 解析。

### 1. 抖音登录态管理（`auth`）

单作品链接无需登录即可解析；批量采集作者主页作品列表建议先完成登录。

```powershell
# 查看当前抖音登录态
python cli.py auth status

# 本地弹出浏览器窗口扫码登录抖音（自动保存至 data/auth/chrome_profile）
python cli.py auth login

# 导出登录态文件（用于迁移到远程服务器）
python cli.py auth export-state douyin_auth_state.json

# 导入登录态文件
python cli.py auth import-state douyin_auth_state.json
```

### 2. 采集作品与作者（`scrape`）

```powershell
# 采集单个作品（支持手机分享口令或网页链接）
python cli.py scrape work "https://v.douyin.com/vG9XX2KnhsI/"

# 采集单个作品并直接发布到前台文库
python cli.py scrape work "https://www.douyin.com/note/7724363778683080378" --publish

# 采集并自定义排版选项（保留 #标签、关闭智能分段、开启首行缩进）
python cli.py scrape work "https://v.douyin.com/vG9XX2KnhsI/" --publish --no-clean-tags --no-auto-paragraph --indent

# 批量采集作者主页作品（仅存入素材库）
python cli.py scrape author "https://www.douyin.com/user/MS4wLjABAAAA2JV2IPtw8Pr2LI83gpWHmBQUfj80IYx7gGXlj-W2oe4" --max 30

# 批量采集作者主页并将每个作品分别发布为独立文章
python cli.py scrape author "https://www.douyin.com/user/MS4wLjABAAAA2JV2IPtw8Pr2LI83gpWHmBQUfj80IYx7gGXlj-W2oe4" --max 5 --publish-each

# 批量采集作者主页并按发布时间正序合并为一部多章节合集
python cli.py scrape author "MS4wLjABAAAA2JV2IPtw8Pr2LI83gpWHmBQUfj80IYx7gGXlj-W2oe4" --max 20 --merge-title "江南好作品集"
```

### 3. 素材库管理（`works`）

```powershell
# 列出全部已采集素材（返回 aweme_id、author_id、author_name、source_url、desc_len 等）
python cli.py works list

# 按作者 sec_user_id 筛选素材
python cli.py works list --author-id MS4wLjABAAAA2JV2IPtw8Pr2LI83gpWHmBQUfj80IYx7gGXlj-W2oe4

# 编辑指定素材的标题、作者或正文简介
python cli.py works edit 7533461245724069178 --title "新标题" --author "江南好"

# 删除指定素材
python cli.py works delete 7533461245724069178
```

### 4. 文章发布与管理（`articles`）

```powershell
# 列出前台已发布的全部文章
python cli.py articles list

# 从素材库挑选多个 aweme_id 按顺序合并发布为合集
python cli.py articles publish \
  --title "江南好精选集" \
  --subtitle "精选 2 篇" \
  --author-name "江南好" \
  --aweme-ids 7361765387085647104 7443389843108891945 \
  --indent

# 删除指定文章
python cli.py articles delete 3
```

---

## 服务器 Docker 部署

1. 复制环境变量模板并修改管理员密码：
   ```bash
   cp .env.example .env
   # 编辑 .env，修改 ADMIN_PASSWORD 为强密码；若配置 HTTPS 请设置 COOKIE_SECURE=true
   ```
2. 启动容器：
   ```bash
   docker compose up -d --build
   ```
3. 登录 `https://你的域名/admin`，在「登录与安全」中上传本地导出的 `douyin_auth_state.json` 即可开始批量采集。
