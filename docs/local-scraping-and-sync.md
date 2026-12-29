# 本地采集与云端同步教程

本项目的 Cloudflare Workers 版（D1 + R2 + Static Assets）仅负责公开阅读站托管与线上轻后台管理，不直接在云端运行 Chromium 抓取抖音。日常更新采用 **「本地采集整理 + 一键增量同步到云端」** 的工作流：

- **本地端**：保留 Python + Playwright + SQLite（`data/douyin_book.db`），采集作品简介、评论并将封面图自动压缩为 WebP（不再抓取或保存音频）。
- **云端（Cloudflare Workers）**：通过 `python cli.py sync` 仅上传新增或有变更的封面图（R2）、作品、合集/章节与评论（D1）。

> 返回项目主页：[README](../README.md)

---

## 准备工作

1. 安装本地 Python 依赖与 Playwright Chromium：
   ```powershell
   pip install -r requirements.txt
   playwright install chromium
   ```
2. 在云端管理后台（`https://你的域名/admin`）→「登录与安全」→ 生成并复制 **API Token**（仅显示一次）。

---

## 方式一：命令行 CLI（推荐，最快）

### 1. 抖音扫码登录（首次或登录态过期时）

采集单个作品通常无需登录；批量采集作者主页或抓取评论建议先完成登录。

```powershell
# 查看当前登录态
python cli.py auth status

# 弹出本地浏览器窗口扫码登录（登录态会自动持久化至 data/auth/chrome_profile）
python cli.py auth login
```

### 2. 采集作品、作者与评论

```powershell
# 采集单个作品（支持手机分享口令或网页链接），直接发布并顺带采集评论
python cli.py scrape work "https://v.douyin.com/xxxx/" --publish --comments

# 批量采集作者主页作品到素材库（默认跳过无简介作品）
python cli.py scrape author "https://www.douyin.com/user/MS4wLjAB..." --max 30

# 批量采集作者主页并按发布时间正序合并为一部合集
python cli.py scrape author "https://www.douyin.com/user/MS4wLjAB..." --max 50 --merge-title "作者名 · 作品合集"

# 批量采集作者主页并将每个作品分别发布为独立文章
python cli.py scrape author "https://www.douyin.com/user/MS4wLjAB..." --max 10 --publish-each

# 给素材库中还没有评论的作品批量补采评论
python cli.py works comments --scrape --only-missing

# 若有历史非 WebP 封面图，可批量压缩转换并更新数据库引用
python cli.py media optimize-covers
```

### 3. 一键增量同步到 Cloudflare Worker

```powershell
python cli.py sync --server https://你的域名 --token <你的API_TOKEN>
```

#### 可选参数

- `--force`：忽略时间戳与已存在文件，强制全量覆盖同步。
- `--workers 6`：封面图并发上传线程数（默认 `6`；代理不稳定时可调小如 `--workers 4`）。

#### 配置环境变量免重复输入

**PowerShell：**

```powershell
$env:DYBOOK_SERVER = "https://你的域名"
$env:DYBOOK_TOKEN = "<你的API_TOKEN>"
python cli.py sync
```

**Bash / macOS / Linux：**

```bash
export DYBOOK_SERVER="https://你的域名"
export DYBOOK_TOKEN="<你的API_TOKEN>"
python cli.py sync
```

---

## 方式二：本地可视化后台（适合挑章节与精编）

当你想在网页界面上筛选短章节、修改标题/正文、调整章节顺序或预览排版效果时，可使用本地后台：

1. 启动本地服务：
   ```powershell
   python run.py
   ```
2. 浏览器访问 `http://127.0.0.1:8000/admin`（默认账号 `admin`，默认密码 `admin123456`，仅监听本机 `127.0.0.1`）。
3. 在「登录与安全」点击「本地扫码登录抖音」。
4. 在「导入采集」粘贴作品分享链接或作者主页链接抓取内容。
5. 在「素材库管理 / 文章管理」里编辑文案、合并合集、批量管理章节或采评论。
6. 整理完成后，在终端执行：
   ```powershell
   python cli.py sync --server https://你的域名 --token <你的API_TOKEN>
   ```
   线上站点即可增量更新。

---

## 注意事项与常见问题

1. **单向增量同步语义**：
   - `cli.py sync` 是 **本地 → 云端** 单向增量同步：
     - 封面图：按文件名比对 R2 清单，已存在则跳过。
     - 作品 / 合集：按 `collected_at` / `cover_path` / `updated_at` 判定是否推送覆盖。
     - 评论：按每作品的评论总数比对是否重新同步。
   - 若同时在云端 `/admin` 直接修改过某篇文章，下次本地修改同一篇文章后再执行 `sync` 会以本地版本覆盖云端。

2. **不要把敏感信息提交到 Git**：
   - 不要将管理员密码、API Token、`data/` 目录或 `worker/.secrets.json` 写入文档或提交到仓库。

3. **Token 轮换**：
   - 如果在云端 `/admin`「登录与安全」中重新生成或吊销了 API Token，请同步更新本地命令或环境变量 `DYBOOK_TOKEN`。

4. **国内访问 `*.workers.dev` 慢或打不开**：
   - 可以在 Cloudflare Dashboard → Workers → 对应 Worker → **Settings → Domains & Routes** 绑定自定义域名，或在 `worker/cloudflare.config.ts` 中配置 `domains: ["你的域名"]` 后重新执行 `cf deploy`。
   - 绑定后将同步命令中的 `--server` 换成自定义域名即可。

5. **同步时偶发 TLS / 网络超时**：
   - `cli.py sync` 已内置 4 次指数退避重试，且具备断点续传（已上传的封面会自动跳过）；若仍中断，直接重新运行同一条命令或加上 `--workers 4` 即可。
