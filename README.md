# MusicHub

> 基于 Navidrome 的音乐曲库管理 + 多平台音乐下载工具。
> 搜索/试听/下载全网音乐，自动刮削整理入库 Navidrome，生成 AI 歌单。

---

## 特性

- **多平台搜索**：网易云 / QQ音乐 / 酷狗 / 酷我 / 咪咕，聚合搜索 + 各平台热榜
- **试听 + 下载**：在线试听 128k，下载支持 Hi-Res/无损/320k/128k 多音质选择
- **批量下载**：热榜歌曲和热榜歌单详情支持独立勾选、全选未收录，统一选择音质加入下载队列；自动跳过已收录歌曲，提交失败保留勾选，不影响创建歌单。
- **曲库匹配**：搜索结果自动匹配 Navidrome 已有曲库，标记"已在曲库/未收录"
- **自动刮削**：下载完成自动整理到 `艺术家/专辑/` 目录，嵌入元数据/歌词/封面，触发 Navidrome 扫描入库
- **AI 歌单**：勾选已匹配歌曲一键创建 Navidrome 歌单
- **热榜歌单**：各平台歌单广场浏览 + URL 解析导入
- **音源管理**：lx-music 音源脚本热重载，跨平台换源兜底
- **亮色/暗色主题**：一键切换
- **音视频播放**：现有列表中可播放的视频流自动在右侧面板显示画面，共用播放队列、暂停、进度和循环控制；支持内联和原生全屏。音频仍显示封面。推荐 MP4（H.264/AAC）或 WebM，具体容器/编码兼容性以浏览器为准，不提供转码。Navidrome 必须已经能够收录并返回视频流，本功能不扩展其扫描格式。

---

## 快速开始

### Docker Compose（推荐）

```bash
mkdir -p config data
# 可从 config.example.yaml 复制到 config/config.yaml，或使用内置默认值。
export LOGIN_PASSWORD='请换成自己的登录密码'
docker compose up -d
```

访问 `http://服务器IP:4733`，用 `LOGIN_PASSWORD`（或配置文件中的密码）登录，然后在网页设置 Navidrome 和所需目录。Compose 只挂载 `config` 和 `data` 两个整目录；可通过 `MUSIC_HUB_CONFIG_DIR` 和 `MUSIC_HUB_DATA_DIR` 指定其他宿主机目录。

### Docker

```bash
docker run -d --name music-hub \
  -p 4733:23330 \
  -e NAVIDROME_URL="http://your-navidrome:4533/" \
  -e NAVIDROME_USER="your-username" \
  -e NAVIDROME_PASS="your-password" \
  -e LOGIN_PASSWORD="your-login-password" \
  -e RO_CONFIG_DIR=/app/config \
  -e RO_DATA_DIR=/app/data \
  -v "$PWD/config:/app/config" \
  -v "$PWD/data:/app/data" \
  ghcr.io/stone-yu/music-hub:latest
```

---

## 配置

可以用网页设置、配置文件和环境变量。Navidrome 已保存的非空字段优先，环境变量只补充未配置的字段；登录密码仍以 `LOGIN_PASSWORD` 为准。

### 环境变量

| 变量 | 说明 |
|------|------|
| `NAVIDROME_URL` | Navidrome 地址 |
| `NAVIDROME_USER` | Navidrome 用户名 |
| `NAVIDROME_PASS` | Navidrome 密码 |
| `LOGIN_PASSWORD` | Web 登录密码 |
| `RO_CONFIG_DIR` | 容器内配置目录，默认 `/app/config`；应挂载整个目录，配置保存会原子替换 `config.yaml` |
| `RO_DATA_DIR` | 容器内数据根目录，默认 `/app/data`；应挂载整个目录 |
| `TZ` | 时区（默认 Asia/Shanghai） |

### config.yaml

默认读取 `RO_CONFIG_DIR/config.yaml`。Docker 首次启动时若没有此文件，必须提供 `LOGIN_PASSWORD` 才能使用内置模板启动；首次保存设置会生成该文件。不要移除仍在使用的 `LOGIN_PASSWORD`，它不会被写入 YAML。也可以在挂载的配置中自行设置 `auth.webLogin.password`。旧部署可继续使用 `CONFIG_PATH` 或 `RO_CONFIG` 指定配置文件，但仍需要挂载它的父目录才能在网页保存。

网页设置中，下载目录、下载后整理目录和本地曲库映射目录填写 MusicHub 所见的完整路径，例如 Docker 中的 `/app/data/downloads`、`/app/data/scraped/chinese`、`/app/data/music`。这些目录仍必须在数据根目录下；不要填写容器之外的宿主机路径、数据根目录本身或符号链接。下载目录留空时不能下载。

- **设置 → 下载**：可添加多条整理目录并设默认项。提交下载时可以另选目录，也可以选择不整理。没有整理目录就只下载。
- **设置 → 刮削**：每条映射把 Navidrome 返回的路径前缀（例如 `/music`，相对路径的根填 `.`）对应到 MusicHub 数据卷中的完整路径（例如 `/app/data/music`）。多条匹配时取最具体的前缀；匹配后的文件不存在时不会改用其他目录。两端必须挂载同一批文件，MusicHub 写回还需要写权限。可在「歌曲信息 → 曲库路径」查看实际的 Navidrome 路径，未配置映射也可以查看。

### 从旧 Docker 布局升级

1. 停止旧容器，备份配置目录和原有数据目录。备份 SQLite 时保留同目录的 `ro.db` 与存在的 `ro.db-wal`、`ro.db-shm`，不要只复制运行中的主库文件。
2. 原 Compose 若使用 `./data/downloads`、`./data/scraped`、`./data/sources`、`./data/db`，直接替换为整个 `./data:/app/data`，无需移动文件。若原来分别从不同宿主机位置挂载，先把相应的内容复制到新数据根目录的对应子目录（或由宿主机直接挂载为真实子目录），核对文件、任务数据库和权限之后再切换。旧示例单文件配置位于 `./config.yaml` 的，复制到新配置目录的 `config.yaml`；已使用 `./config/config.yaml` 则保留原位。
3. 数据卷会保留 `db/ro.db`；旧的本地安装若已有根目录 `ro.db`，也可继续使用。两处同时存在时服务拒绝猜测，请备份后设 `RO_DB_DIR` 指向正确的数据库目录。曲库缓存位于数据根目录的 `library_cache.json`：从前只挂载子目录时，这份缓存可能在旧容器内；可在移除旧容器前备份到新数据根目录，也可以让 MusicHub 重建它。
4. 尽量保留容器内原来的 `/app/data`，以兼容旧任务记录保存的绝对文件位置。配置中旧的 `data/downloads`、`data/scraped` 或 `/app/data/...` 会按新数据根目录解释；不能安全映射到数据根目录的旧绝对路径会停用相应目录，请在网页重新选择。迁移不会自动搬动或删除音乐文件。

---

## 目录结构

```
music-hub/
├── server/                # Node.js + Fastify 后端
│   └── src/
│       ├── core/          # 核心逻辑（搜索/下载/刮削/曲库/音源引擎）
│       └── routes/        # REST API 路由
├── web/                   # 前端（原生 HTML/CSS/JS）
├── data/                  # 运行数据
│   ├── downloads/         # 下载的音乐文件
│   ├── scraped/           # 刮削整理后的音乐（映射到 Navidrome 音乐目录）
│   ├── sources/           # lx-music 音源脚本(.js)
│   ├── db/                # SQLite 数据库
│   └── library_cache.json # 可重建的曲库缓存
├── config/config.yaml     # 配置文件
├── docker-compose.yml     # Docker Compose 编排
└── Dockerfile             # 多阶段构建
```

---

## 歌单链接解析

在「热榜歌单」搜索框粘贴完整歌单链接或含链接的分享文案，点击「搜索 / 解析」或按回车，即可自动识别平台并打开歌单详情。普通关键词仍按当前平台搜索。

支持网易云、QQ音乐、酷狗、酷我、咪咕的常见歌单直链；同时支持网易云 `163cn.tv` 分享短链接自动展开。其他短链接请先在浏览器打开并复制完整歌单地址。歌曲链接不能作为歌单导入。

## 音源脚本

下载/试听需要导入 lx-music 音源脚本（`.js`）。在「音源管理」页面上传或粘贴 URL 导入。

音源脚本从 lx-music 社区获取，支持热重载，失效后更换即可。

---

## 技术栈

- **后端**：Node.js + Fastify + TypeScript + SQLite
- **前端**：原生 HTML/CSS/JS（无框架，轻量）
- **音源引擎**：lx-music 音源脚本沙箱执行器
- **元数据**：node-id3 (MP3) / flac-tagger (FLAC) / sharp (封面)

---

## 免责声明

下载的音乐资源请于 24 小时内删除，不得用于任何商业用途。因使用本项目产生的任何法律后果由使用者自行承担，作者不承担任何责任。
