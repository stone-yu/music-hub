# MusicHub

> 基于 Navidrome 的音乐曲库管理 + 多平台音乐下载工具。
> 搜索/试听/下载全网音乐，自动刮削整理入库 Navidrome，生成 AI 歌单。

---

## 特性

- **[首页联合搜索与小爱音箱](docs/xiaoai.md)**：同时查看个人曲库和网络曲库，选择具体版本在网页播放或推送给音箱，可暂停、继续、停止和调节音量。无需安装 TrackFerry。
- **多平台搜索**：网易云 / QQ音乐 / 酷狗 / 酷我 / 咪咕，聚合搜索 + 各平台热榜
- **试听 + 下载**：在线试听 128k，下载支持 Hi-Res/无损/320k/128k 多音质选择
- **批量下载**：热榜歌曲和热榜歌单详情支持独立勾选、全选未收录，统一选择音质加入下载队列；自动跳过已收录歌曲，提交失败保留勾选，不影响创建歌单。
- **曲库匹配**：搜索结果自动匹配 Navidrome 已有曲库，标记"已在曲库/未收录"
- **自动刮削**：下载完成自动整理到 `艺术家/专辑/` 目录，嵌入元数据/歌词/封面，触发 Navidrome 扫描入库
- **音乐刮削**：左侧「音乐刮削」可按曲库目录或选择单个/多个音频文件，自动匹配候选并批量写入歌曲图片、歌词、标题、专辑、艺人、流派与其他标签
- **AI 歌单**：勾选已匹配歌曲一键创建 Navidrome 歌单
- **热榜歌单**：各平台歌单广场浏览 + URL 解析导入
- **音源管理**：lx-music 音源脚本热重载，跨平台换源兜底
- **亮色/暗色主题**：一键切换
- **音视频播放**：现有列表中可播放的视频流自动在右侧面板显示画面，共用播放队列、暂停、进度和循环控制；支持内联和原生全屏。音频仍显示封面。推荐 MP4（H.264/AAC）或 WebM，具体容器/编码兼容性以浏览器为准，不提供转码。Navidrome 必须已经能够收录并返回视频流，本功能不扩展其扫描格式。

---

## 快速开始

### Docker Compose（推荐）

```bash
mkdir -p data/config music
# 可复制 config.example.yaml 到 data/config/config.yaml，或使用内置默认值。
export LOGIN_PASSWORD='请换成自己的登录密码'
docker compose up -d
```

访问 `http://服务器IP:4733`，登录后在「我的 → 系统设置 → 曲库」填写 Navidrome 地址、用户名和密码。Navidrome 不再读取环境变量。

| 宿主机目录（默认） | 容器挂载 | 用途 |
| --- | --- | --- |
| `./data`（`MUSIC_HUB_DATA_DIR`） | `/app/data` | `config/config.yaml`、`db/ro.db`、`sources/` 和曲库缓存。不需要再单独挂载子目录。 |
| `./music`（`MUSIC_HUB_MUSIC_DIR`） | `/app/music` | 下载、下载后刮削整理，以及曲库刮削映射使用的实际音乐文件。 |

### Docker

```bash
mkdir -p data/config music
docker run -d --name music-hub \
  -p 4733:23330 \
  -e LOGIN_PASSWORD='请换成自己的登录密码' \
  -v "$PWD/data:/app/data" \
  -v "$PWD/music:/app/music" \
  ghcr.io/stone-yu/music-hub:latest
```

---

### 本地启动（不用 Docker）

安装 Node.js 20+ 和 FFmpeg 后，在项目根目录执行：

```bash
cp volumes.example.yaml volumes.yaml
# 编辑 volumes.yaml，设置 dataDir 和 musicDir。
npm --prefix server ci
npm --prefix server run dev
```

[目录配置示例](volumes.example.yaml)中，`dataDir` 是配置、SQLite 和音源目录的根；`musicDir` 是下载、整理和曲库刮削的本地音乐根。两项都支持绝对路径，或相对于该 YAML 所在位置的路径。也可通过 `RO_VOLUMES_FILE` 指定其他配置文件。

启用该文件后，应用配置默认读取所选数据目录下的 `config/config.yaml`。已有本地配置请先复制到新位置；也可用 `CONFIG_PATH` 保留原配置位置。新安装请复制模板并设置登录密码，或通过 `LOGIN_PASSWORD` 提供密码。修改目录后需重启，应用不会搬动文件。不建该文件时，保留旧本地布局（项目下的配置目录与数据目录，音乐也在数据目录下）。Docker 的挂载配置不受本地文件影响。

## 配置

Docker 默认读取 `/app/data/config/config.yaml`。首次启动若没有配置文件，需提供 `LOGIN_PASSWORD`；首次保存设置会自动生成配置文件。`LOGIN_PASSWORD` 不会保存到 YAML；也可在配置文件中设置 `auth.webLogin.password`。`CONFIG_PATH` 或 `RO_CONFIG` 可指定已有配置文件。

- **系统设置 → 下载**：填写容器所见的完整路径，例如 `/app/music/downloads`、`/app/music/scraped/chinese`。下载目录留空则停用下载。可配置多个整理目录和默认项。
- **系统设置 → 刮削**：将 Navidrome 返回的路径前缀（例如 `/music`；相对路径可用 `.`）映射到 MusicHub 所见的目录（例如 `/app/music/library`）。两端须挂载同一批音乐文件；MusicHub 写入标签需要写权限。多条匹配时取最具体的前缀，文件未找到时不尝试其他映射。
- 三类目录都必须是 `/app/music` 的真实子目录；不能填写宿主机绝对路径、音乐根目录本身或符号链接。

### 从旧 Docker 布局升级

1. 停止旧容器，备份配置和数据。SQLite 备份需保留数据库以及存在的 `ro.db-wal`、`ro.db-shm`，不要只复制运行中的主库文件。
2. 将旧 `/app/config/config.yaml` 对应的宿主机文件复制到新数据卷的 `config/config.yaml`。保留旧 `db/`、`sources/` 和 `library_cache.json`；若原数据库在数据卷根目录，仍可兼容读取。若根目录和 `db/` 各有一份数据库，先备份并确认使用哪一份，勿覆盖。
3. 将旧数据卷中的 `downloads/`、`scraped/` 和本地曲库（或它们原先分别挂载的宿主机目录）放在新音乐卷对应的子目录下。已保存的旧 `data/...`、`/app/data/...` 音乐路径按同名子目录在 `/app/music` 下解析；若布置不同，在网页重新设置目录。**服务不会自动搬动或删除文件**。历史任务记录中的旧绝对路径不会改写，建议升级前等正在执行的任务完成。
4. 仅通过环境变量配置过 Navidrome 的部署，升级后请在网页重新保存连接。最后使用新布局启动，核对三个音乐目录与写权限。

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
