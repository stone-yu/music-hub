# Ro API 文档

Ro 的完整 HTTP API 参考。所有接口以 `/api/v1` 为前缀，返回 `application/json`（SSE 除外）。

- **Base URL**：`http://<服务器IP>:23330`
- **数据格式**：请求体 `application/json`（文件上传为 `multipart/form-data`）
- **平台代号**：`kw`(酷我) `kg`(酷狗) `tx`(QQ音乐) `wy`(网易云) `mg`(咪咕)
- **音质代号**：`flac24bit` > `flac` > `320k` > `128k`

---

## 目录

- [鉴权](#鉴权)
- [客户端接入（APPKEY）](#客户端接入appkey)
- [1. 认证 Auth](#1-认证-auth)
- [2. 搜索 Search](#2-搜索-search)
- [3. 下载与任务 Download / Tasks](#3-下载与任务-download--tasks)
- [4. 音源管理 Sources](#4-音源管理-sources)
- [5. 设置 Settings](#5-设置-settings)
- [6. 实时事件 SSE](#6-实时事件-sse)
- [7. 状态 Status](#7-状态-status)
- [错误约定](#错误约定)
- [完整调用示例：搜索→下载→追踪](#完整调用示例搜索下载追踪)

---

## 鉴权

当 `config.yaml` 里 `auth.enabled: true` 时，除白名单外所有接口都需要鉴权。支持**两种方式**（任选其一）：

### 方式 A：Web 会话 Cookie（浏览器/前端）

先调 `POST /api/v1/auth/login`，响应会 `Set-Cookie: ro_sess=...`（HttpOnly，7 天）。后续请求带上该 Cookie 即可。

### 方式 B：API Key（脚本/程序调用，推荐）

在 Web 左侧「系统API → APPKEY」生成 API Key（或调 `POST /api/v1/settings/apikey/generate`），然后在请求头带上，二选一：

```
X-API-Key: ro_xxxxxxxxxxxxxxxx
```
或
```
Authorization: Bearer ro_xxxxxxxxxxxxxxxx
```

**免鉴权白名单**（`auth.enabled=true` 时也放行）：`/login.html`、`/login.js`、`/style.css`、`/favicon.ico`、`POST /api/v1/auth/login`、`GET /api/v1/auth/status`。

**未授权行为**：`/api/*` 返回 `401 JSON`；其它路径 `302` 跳转 `/login.html`。

Web「系统API」下可查看接口目录和调用记录。`GET /api/v1/api-console/endpoints` 返回常用接口；`GET /api/v1/api-console/calls` 在启用鉴权时仅接受网页会话，最多返回 200 条使用有效 API Key 鉴权且已结束的调用。记录仅在内存中保留，包含时间、方法、路由模板、状态码和耗时，不含密钥、实际路由参数、查询字符串或正文。

> `auth.enabled: false` 会关闭通用鉴权，但 `/api/v1/client/*` 仍要求有效的 APPKEY。

---

## 客户端接入（APPKEY）

客户端配置 **MusicHub 服务地址**（不是 Navidrome 地址）和 APPKEY。每次调用下表接口，在请求头传 `X-API-Key`；也支持 `Authorization: Bearer`。不使用 Web 登录 Cookie，且不要把密钥放在查询参数中。

| 方法 | 接口 | 用途 |
| --- | --- | --- |
| GET | `/api/v1/client/connection` | 检查地址与 APPKEY，成功返回 `{ "ok": true, "service": "music-hub", "apiVersion": 1 }`，密钥缺失或错误返回 `401`。这不是 Navidrome 健康检查。 |
| GET | `/api/v1/client/download-options` | 获取下载目录、默认音质、自动刮削开关、默认整理目录和可选目录。 |
| GET | `/api/v1/client/sources` | 返回 `{sources:[...]}`，含音源 ID、名称、版本、作者、启用状态、运行状态、平台及可用音质；不下发音源脚本。 |
| GET | `/api/v1/client/metadata/capabilities` | 返回 `{formats:{mp3,flac,other}}`，每种格式列出可读取、可写入的字段和封面限制。 |
| POST | `/api/v1/client/metadata/read` | JSON `{ "path": "歌手/专辑/歌曲.flac" }`。按 Navidrome 的原始路径读取映射文件的元数据和当前文件的 `capabilities`。 |
| POST | `/api/v1/client/metadata/cover/read` | 同样传 `{path}`。返回 JPEG/PNG 内嵌封面预览（安全范围内可缩放或转换），不修改歌曲；无可安全预览的封面返回 `404 cover_unavailable`。 |
| PATCH | `/api/v1/client/metadata` | JSON `{ "path": "歌手/专辑/歌曲.flac", "fingerprint": "读取返回的值", "tags": { "title": "新标题" } }`。也可单独或同时发送 `cover: {mimeType,base64}`；未提交的字段不修改。 |
| POST | `/api/v1/client/download` | JSON `{platform,musicInfo}`，`musicInfo` 用完整的搜索结果对象。直接入队，返回 `201` 与 `{id,status:"pending"}`。 |
| POST | `/api/v1/client/download/batch` | JSON `{items:[{platform,musicInfo}],quality?,scrapeTargetId?}`，最多 200 项。`201` 返回 `accepted`（含 `index` 与 `id`）和 `rejected`（含 `index` 与 `error`）；不能把整批视为已成功。 |

**下载选项：** `download` 包含 `configured`、`path`（未配置为 `null`）、`defaultQuality`；`scrape` 包含 `enabled`、`autoOnDownload`、`targets`、`defaultTarget` 和只读 `libraryMappings`。映射项 `{remoteDir,localDir}` 分别是 Navidrome 路径前缀和相对 MusicHub 音乐根目录的目录。目录项为 `{id,name,path}`，其中 `path` 相对于服务端音乐根目录，不是客户端可访问的路径。旧版默认目录可能 `id:null`，无需传 ID。若无默认目录，`defaultTarget` 为 `null`。

**元数据：** 请求传 Navidrome `getSong` 返回的原始 `path`（绝对或相对均可，按原值传），不是客户端路径，也不是服务端本地文件路径。服务端按最具体的已配置映射查找文件；不会遍历曲库或验证 Navidrome 索引成员关系。响应的 `path` 是匹配目录内的相对路径，`localDisplayPath` 相对于音乐根目录，客户端应保留原始路径供保存调用。先读后写；文件或映射变化后需重新读取（`409`）。映射缺失、文件未命中或不安全时不写入。格式支持与 Web 相同：仅通过安全校验的 MP3/FLAC 可修改。写入成功后服务端请求刷新曲库。

- `capabilities.readableFields` 列出可读取的字段；某文件没有的标签会返回 `null`。`capabilities.writableFields` 仅列出该文件可写标签；`fileName`、大小、格式、时长、码率、采样率、声道和位深只读。格式级能力不是对单个文件可写性的保证。
- 可写标签包括标题、歌手、专辑、专辑歌手、流派、发行日期、曲目／碟片编号与总数、作曲、作词、备注、歌词、语言、ISRC、版权、发行方、BPM、合辑标记。发送稀疏 `tags`；留空或 `null` 可清除该标签。合辑标记用 `0` / `1`，编号、总数和 BPM 用正整数。
- `lyrics` 仅指音频内嵌标签（包括常见 MP3 ID3 USLT 和 FLAC 歌词别名），不读取同目录 `.lrc` 或自动合并 Navidrome 的播放歌词。探测失败可能返回固定的 `diagnostic`，如 `probe_timeout`、`invalid_media`、`descriptor_unavailable`、`probe_output_too_large`，不回传工具原始输出。
- 服务端在正常曲库刷新后，按最近添加、播放与播放次数预热最多 512 首具备已映射原始路径的歌曲。后台单路、首轮等待约 2 秒、每首间隔至少 500 ms，前台忙时延后。两端共用 SQLite 元数据摘要；文件变化时重新读取。设 `RO_METADATA_WARMING=0` 可关闭预热，不影响按需缓存。
- `hasArtwork` 表示存在内嵌图片。`capabilities.cover` 列出 `read`、`write`、`mimeTypes`、`maxBytes`、`maxDimension`；可写封面为 JPEG/PNG，最大 5 MiB、边长最大 4096 像素。读取返回 `Content-Type` 与图片字节，不是 JSON。

**下载：** 可选 `quality`、`primarySourceId`、`sourceIds`、`scrapeTargetId`。省略 `quality` 用服务端默认值；省略 `scrapeTargetId` 由服务端自动整理设置决定是否刮削。传目录 ID 显式选择，传 `""` 仅下载。客户端不用传本地路径或下载直链。用 `GET /api/v1/tasks/:id` 追踪任务执行，`201` 不代表已经下载完成。

---

## 1. 认证 Auth

### POST /api/v1/auth/login

登录并获取会话 Cookie。

**请求体**：
```json
{ "username": "admin", "password": "admin" }
```

**响应 200**：`{ "ok": true }`（并 `Set-Cookie: ro_sess=...`）

**错误**：
- `400` `{ "error": "尚未设置登录密码..." }`（config 里未设密码）
- `401` `{ "error": "用户名或密码错误" }`

```bash
curl -c cookie.txt -X POST http://127.0.0.1:23330/api/v1/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"admin","password":"admin"}'
```

### POST /api/v1/auth/logout

登出，清除会话 Cookie。响应 `{ "ok": true }`。

### GET /api/v1/auth/status

查询鉴权状态（**免鉴权**，用于前端判断是否需登录）。

**响应 200**：
```json
{ "enabled": true, "authenticated": false, "passwordConfigured": true }
```

---

## 2. 搜索 Search

> 所有搜索结果里的单曲对象（含 `songmid` / `name` / `singer` / `source` 等字段）可**原样**作为下载接口的 `musicInfo` 传入。

### GET /api/v1/search

单平台歌曲搜索。

**Query 参数**：

| 参数 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `keyword` | 是 | — | 搜索关键词 |
| `platform` | 否 | `kw` | 平台代号 |
| `page` | 否 | `1` | 页码 |
| `limit` | 否 | 音源默认 | 每页条数 |

**错误**：`400` keyword 缺失 / platform 非法（返回 `valid` 平台列表）。

```bash
curl -b cookie.txt 'http://127.0.0.1:23330/api/v1/search?keyword=月亮之上&platform=kw&limit=5'
```

### GET /api/v1/search/aggregate

聚合搜索（多平台并发）。

**Query 参数**：`keyword`(必填)、`page`(默认1)、`limit`、`platforms`（逗号分隔，如 `kw,wy,mg`；省略=全平台）。

**响应**（结构示例）：
```json
{
  "keyword": "月亮之上",
  "page": 1,
  "results": [
    { "platform": "kw", "ok": true, "total": 30, "list": [ { "name": "月亮之上", "singer": "凤凰传奇", "source": "kw", "songmid": 107811, "albumName": "月亮之上", "interval": "4:31", "img": "...", "lrc": null } ] },
    { "platform": "kg", "ok": true, "total": 13, "list": [ ... ] }
  ]
}
```

```bash
curl -b cookie.txt 'http://127.0.0.1:23330/api/v1/search/aggregate?keyword=月亮之上&platforms=kw,wy,mg&limit=3'
```

### 歌曲刮削候选

- `GET /api/v1/search/candidates?keyword=...` 使用聚合搜索的分组结构，每平台返回最多 4 首。原有字段 `name`、`singer`、`albumName`、`img` 保持不变；有效的 `date`、`trackNumber`、`discNumber` 仍在顶层按字符串返回。
- 每首候选的 `tags` 是稀疏对象，字段名与本地标签编辑 API 相同。文本键可包含 `title`、`artist`、`album`、`albumArtist`、`genre`、`date`、`composer`、`comment`、`isrc`、`lyricist`、`language`、`copyright`、`publisher`；`trackNumber`、`discNumber`、`trackTotal`、`discTotal`、`bpm` 为 1–9999 的整数；`compilation` 为 `0`/`1`（明确的否也保留）。`date` 保留有据的 `YYYY-MM-DD` 或 `YYYY`。例如：`{"title":"歌曲名","artist":"歌手","date":"2024-02-29","trackNumber":7}`。
- `tags` 仅包含平台明确提供且有效的值；缺失、空白、无效值不返回，也不根据歌手、专辑等字段推测缺失的标签。流派只接受平台提供的可读名称，不返回、不翻译不透明分类编码。歌词或图片仍通过下方各自的标识按需获取。
- `POST /api/v1/search/candidates/lyrics` 请求体仅包含 `{ "candidateId": "<候选返回的标识>" }`。该标识短时有效，用于按需获取所选歌曲的歌词；有歌词时返回 `{lyrics}`，缺失或无法读取时返回 `{}`。
- 客户端搜索结果中若有 `coverCandidateId`，可用 APPKEY 调用 `POST /api/v1/search/candidates/cover`，请求体仅包含 `{ "candidateId": "<coverCandidateId>" }`，不接受图片地址。标识短时有效且仅可使用一次；成功返回 JPEG 字节，标识不存在或已失效时返回 `204`，图片读取或处理失败时返回 `422`。旧版没有 `coverCandidateId` 时仅支持图片预览。

### GET /api/v1/search/songlist

单平台**歌单**搜索。参数同 `/search`（`keyword` 必填、`platform`、`page`、`limit`）。

### GET /api/v1/search/songlist/aggregate

聚合歌单搜索。参数同 `/search/aggregate`。

### GET /api/v1/search/songlist/detail

获取歌单详情（含歌曲列表，可逐首或整单下载）。

**Query 参数**：`platform`(默认kw)、`id`(必填，歌单 ID)、`page`(默认1)。

```bash
curl -b cookie.txt 'http://127.0.0.1:23330/api/v1/search/songlist/detail?platform=kw&id=123456&page=1'
```

---

## 3. 下载与任务 Download / Tasks

### POST /api/v1/download

提交单首下载任务。

**请求体**：

| 字段 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `platform` | 是 | — | 平台代号 |
| `musicInfo` | 是 | — | 搜索结果里的单曲对象，**必须含 `songmid` 和 `name`** |
| `quality` | 否 | `flac` | 目标音质（`flac24bit`/`flac`/`320k`/`128k`）|
| `primarySourceId` | 否 | — | 指定优先使用的音源 ID |
| `sourceIds` | 否 | — | 限定候选音源 ID 列表 |

**响应 201**：`{ "id": "<taskId>", "status": "pending" }`

**错误 400**：platform 非法 / musicInfo 缺 songmid|name / quality 非法。

```bash
curl -b cookie.txt -X POST http://127.0.0.1:23330/api/v1/download \
  -H 'Content-Type: application/json' \
  -d '{
    "platform": "kw",
    "quality": "flac",
    "musicInfo": { "name": "月亮之上", "singer": "凤凰传奇", "source": "kw", "songmid": 107811 }
  }'
```

### POST /api/v1/download/batch

批量下载（一次最多 **200** 首）。

**请求体**：
```json
{
  "quality": "flac",
  "primarySourceId": "real-source",
  "items": [
    { "platform": "kw", "musicInfo": { "name": "...", "songmid": 1, "singer": "...", "source": "kw" }, "quality": "320k" },
    { "platform": "wy", "musicInfo": { "name": "...", "songmid": 2, "singer": "...", "source": "wy" } }
  ]
}
```
每个 item 的 `quality` 可覆盖顶层默认。

**响应 201**：
```json
{ "acceptedCount": 2, "rejectedCount": 0,
  "accepted": [ { "index": 0, "id": "...", "name": "..." } ],
  "rejected": [] }
```

### GET /api/v1/tasks

任务列表。可选 `?status=` 过滤（`pending`/`active`/`completed`/`completed_with_warnings`/`failed`/`canceled`）。

**响应**：`{ "tasks": [ ... ] }`

### GET /api/v1/tasks/:id

单任务详情。

**响应 200**（示例）：
```json
{
  "id": "1662fe1d-...",
  "status": "completed",
  "name": "月亮之上",
  "singer": "凤凰传奇",
  "actualSource": "real-source",
  "progress": 100,
  "filePath": "/app/music/downloads/月亮之上 - 凤凰传奇.flac",
  "error": null
}
```
换源成功时 `status` 可能为 `completed_with_warnings`，`actualSource` 保留实际命中音源 ID。列表和详情另提供 `actualSourceName`、`actualQuality`、`imageUrl`、`scrapeTarget`（提交时选定的目录）和 `scrapeDirectory`（整理后为歌曲文件所在的完整目录，不含文件名；尚未整理时为计划目录，未选目录则为 `null`）、`scrapeFilePath`（整理生成的完整文件路径，含文件名，未生成时为 `null`）。`status` 仍是下载状态；用 `phases.download`、`phases.organize`、`phases.scan` 区分下载、整理和扫描。每阶段包含 `state`、`progress`（未知时为 `null`）和 `reason`（没有说明时为 `null`）。`phases.organize.tagging` 单独记录文件标签写入结果。历史任务缺少扫描确认时显示 `unknown`，不等同于扫描失败。

**错误 404**：`{ "error": "task not found" }`

### POST /api/v1/tasks/:id/retry

重试失败任务。成功 `{ "id": "...", "status": "pending" }`；不可重试 `409`。

### POST /api/v1/tasks/:id/cancel

取消任务。成功 `{ "id": "...", "status": "canceled" }`；不可取消 `409`。

### DELETE /api/v1/tasks/:id

删除任务记录。成功 `{ "id": "...", "deleted": true }`；不存在 `404`。

---

## 4. 音源管理 Sources

### GET /api/v1/sources

音源列表（含状态/平台/音质）。

**响应**：
```json
{ "sources": [ {
  "id": "real-source", "name": "[独家音源]", "description": "...",
  "version": "4", "author": "...", "homepage": "",
  "status": "ready", "enabled": true, "errorMessage": null,
  "platforms": [ { "platform": "kw", "actions": ["musicUrl"], "qualitys": ["128k","320k","flac","flac24bit"] } ]
} ] }
```

### POST /api/v1/sources/import/content

粘贴脚本内容导入。请求体 `{ "name": "可选", "content": "<音源脚本源码>" }`；`content` 缺失 `400`。三种导入方式均遵循同一规则：新脚本返回 `201` 和 `reused:false`，相同内容返回已有音源（`200`、`reused:true`），不会重新启用它；同名不同内容会新增独立音源，不覆盖原脚本。

### POST /api/v1/sources/import/url

在线 URL 导入。请求体 `{ "url": "https://...", "name": "可选" }`；`url` 缺失 `400`。新建或复用与内容导入相同。

### POST /api/v1/sources/upload

文件上传（`multipart/form-data`，字段为文件）。新建或复用与内容导入相同。

```bash
curl -b cookie.txt -X POST http://127.0.0.1:23330/api/v1/sources/upload \
  -F 'file=@real-source.js'
```

### PATCH /api/v1/sources/:id/enabled

启停音源。请求体 `{ "enabled": true|false }`。成功 `{ "id": "...", "enabled": true }`；缺字段 `400`；不存在 `404`。

### POST /api/v1/sources/:id/reload

热重载单个音源。成功返回音源视图；不存在 `404`。

### DELETE /api/v1/sources/:id

删除音源。成功 `{ "id": "...", "deleted": true }`；不存在 `404`。

---

## 5. 设置 Settings

> **安全**：通用设置接口不回传 `apiKey` 或 `webLogin.password` 明文，只回传是否已设置（布尔）。已生成的 APPKEY 仅可通过需网页会话的专用接口读取，用于重新复制；该接口不记录调用历史，响应带 `Cache-Control: no-store`。空字符串的密钥字段视为「不修改」。

### GET /api/v1/settings

返回脱敏配置视图，默认目录路径相对于音乐根目录（Docker 为 `/app/music`）。网页会话可请求 `GET /api/v1/settings?pathFormat=absolute`，返回完整本地目录路径及 `musicRoot`（`dataRoot` 为旧版兼容字段，指向同一目录）。

```json
{
  "auth": { "apiKeySet": true, "speakerEnabled": false },
  "download": { "concurrency": 3, "defaultQuality": "flac", "nameTemplate": "{name} - {singer}", "embedCover": true, "embedLyric": true, "coverSize": 500 },
  "smokeTest": { "enabled": true, "cron": "0 6 * * *", "keyword": "周杰伦", "checkLyric": true, "checkPic": true, "alertThreshold": 2,
    "alert": { "bark": { "enabled": false, "serverUrl": "https://api.day.app", "deviceKeySet": false }, "serverChan": { "enabled": false, "sendKeySet": false } } }
}
```

### PATCH /api/v1/settings

局部更新配置（下载 / 刮削 / 冒烟测试 / 告警）。只传要改的字段，修改目录需要网页会话。`download.dir` 留空即停用下载。`scrape.targetDirs` 是整理目录列表 `[{id,name,dir}]`，`scrape.defaultTargetId` 指定默认项；`scrape.libraryMappings` 是映射列表 `[{remoteDir,localDir}]`，多个匹配时使用最具体的路径前缀。`dir`、`localDir` 均为 `DATA_DIR` 下的子目录。旧 `targetDir`、`libraryRemoteDir` 和 `libraryLocalDir` 仍兼容。

提交单曲、批量或歌单下载时，可以在请求体顶层传 `scrapeTargetId`：传有效 ID 为这一批任务指定整理目录，传 `""` 仅下载，省略则沿用服务器设置。服务器为新任务保存当时选定的目录。

**校验规则**：
- `download.concurrency`：1–10 整数
- `download.defaultQuality`：须为四种音质之一
- `download.coverSize`：100–1000 整数

```bash
curl -b cookie.txt -X PATCH http://127.0.0.1:23330/api/v1/settings \
  -H 'Content-Type: application/json' \
  -d '{ "download": { "concurrency": 5, "defaultQuality": "320k" } }'
```
并发变化即时生效；`smokeTest.cron`/`enabled` 变化会重排定时任务。响应返回更新后的脱敏视图。

### POST /api/v1/settings/apikey/generate

生成新的 API Key（`ro_` + 32 字节 base64url）。**明文在本次响应返回**；之后网页可点击「复制」通过专用接口重新读取，通用设置接口仍只返回 `apiKeySet=true`。

**响应**：`{ "apiKey": "ro_xxxx...", "once": true, "speakerEnabled": false }`

> 生成即覆盖旧 Key，且不继承小爱音箱权限。请立即保存。

### GET /api/v1/settings/apikey

仅限已登录的网页会话（关闭鉴权时沿用现有管理规则）；只带 APPKEY 的请求返回 `403`。返回当前 APPKEY 明文 `{ "apiKey": "ro_xxxx..." }` 供页面重新复制，未生成时返回 `404`。响应不回传其他配置、不进入 APPKEY 调用记录，且带 `Cache-Control: no-store`。APPKEY 只应通过 HTTPS 或可信局域网访问，服务日志不记录响应体。

### POST /api/v1/settings/apikey/speaker

仅限已登录的网页会话，需带 `X-MusicHub-Speaker: 1` 和 `Content-Type: application/json`。请求体 `{ "speakerEnabled": true }` 为当前密钥开启音箱权限，传 `false` 关闭。响应 `{ "ok": true, "speakerEnabled": true }`。APPKEY 不能自行授权。

授权后，持有该密钥的客户端可控制设备、修改语音接管、查看家庭对话和播放记录，不能绑定或解绑小米账号。音箱 POST 请求也需带 `X-MusicHub-Speaker: 1`。

### DELETE /api/v1/settings/apikey

撤销当前 API Key。响应 `{ "ok": true, "apiKeySet": false, "speakerEnabled": false }`。

### POST /api/v1/settings/notify/test

发送测试告警（Bark / Server酱，按 config 配置的渠道）。请求体可选 `{ "title": "...", "body": "..." }`。响应 `{ "results": [...] }`。

### 曲库连接与单曲刮削

- `GET /api/v1/library/settings` 返回 Navidrome 地址、账号和 `passwordSet`，不回传密码。`POST /api/v1/library/settings/test` 测试候选配置，`PATCH /api/v1/library/settings` 验证成功后保存并切换连接。提交 `{ "url": "...", "user": "...", "password": "..." }`，空值保留原值；启用鉴权时仅网页会话可用。
- `GET /api/v1/navidrome/songs/:id` 从 Navidrome 读取歌曲详情，包括曲库原始路径 `navidromePath`（未提供时为 `null`）、流派、年份、大小、格式、码率和声道（Navidrome 提供时）。不使用本地映射或探测文件。
- `GET /api/v1/navidrome/songs/:id/lyrics` 优先按歌曲 ID 使用 Navidrome 的结构化歌词，返回 `{synced,lines:[{start,value}]}`，`start` 单位为毫秒。旧服务器或没有可用结构化歌词时，仅向同一 Navidrome 按歌手与标题查找，返回 `{lrc}`（无歌词为 `""`）。不会读取 MusicHub 本地文件或使用搜索音源补歌词。
- `GET /api/v1/navidrome/stream/:id` 和 `/cover/:id` 通过 MusicHub 代理 Navidrome，不向浏览器下发连接凭据。音频格式与码率由 Navidrome 决定，已知视频保留原始流。播放不会触发本地文件预热。
- `GET /api/v1/local-tracks/:id/path` 仍兼容旧调用，返回 Navidrome 原始曲库路径 `navidromePath`（未提供时为 `null`），不依赖本地映射。
- `GET /api/v1/local-tracks/:id` 按 Navidrome 歌曲 ID 读取映射文件的标签、媒体属性、相对路径与 `fingerprint`。`localDisplayPath` 相对于音乐根目录（Docker 为 `/app/music`），`path` 相对于匹配的本地映射根目录。
- `PATCH /api/v1/local-tracks/:id/metadata` 提交 `{ "fingerprint": "<读取返回值>", "tags": { "title": "新标题" } }`。可另传 `cover: {mimeType,base64}`（JPEG 或 PNG，解码后最多 5 MiB）替换正面封面；只换封面时可以省略 `tags`。成功替换封面返回 `artworkWritten: true`。只修改提交的内容；文件变化返回 `409`。仅支持安全校验通过的 MP3 / FLAC 写回，不用传本地绝对路径，也不会移动文件。按路径访问的客户端 PATCH 不接受 `cover`。

---

## 6. 实时事件 SSE

### GET /api/v1/sse/subscribe

Server-Sent Events 事件流。`Content-Type: text/event-stream`，服务端每 15s 发送 `: ping` 心跳注释行防断连。

**首包**：`event: connected` + `data: { "ts": <毫秒> }`

**事件类型**：

| 事件 | 触发 |
|---|---|
| `task:created` | 任务创建 |
| `task:active` | 任务开始下载 |
| `task:progress` | 下载进度更新 |
| `task:completed` | 下载完成 |
| `task:completed_with_warnings` | 完成（触发过换源等警告）|
| `task:failed` | 下载失败 |
| `task:canceled` | 任务取消 |
| `source:changed` | 音源目录变更/重载 |
| `source:update-alert` | 音源更新提醒 |
| `smoke:completed` | 冒烟测试完成 |
| `smoke:failed` | 冒烟测试失败 |

每条事件格式：`event: <name>\ndata: <json>\n\n`。

> **断线重连**后应调一次 `GET /api/v1/tasks` 做全量对账，避免漏事件。

```javascript
const es = new EventSource('http://127.0.0.1:23330/api/v1/sse/subscribe', { withCredentials: true })
es.addEventListener('task:progress', e => console.log('进度', JSON.parse(e.data)))
es.addEventListener('task:completed', e => console.log('完成', JSON.parse(e.data)))
```
> 注意：原生 `EventSource` 不支持自定义请求头，API Key 场景建议用会话 Cookie，或改用支持 header 的 SSE 客户端（如 `fetch` 流式读取）。

---

## 7. 状态 Status

### GET /api/v1/status

服务健康与运行指标（也是容器 healthcheck 探测的端点）。

**响应 200**：
```json
{
  "app": "ro", "version": "0.1.0", "uptimeSec": 3600,
  "node": "v22.x.x", "memoryMB": 198,
  "sources": { "loaded": 1, "ready": 1 },
  "tasks": { "pending": 0, "active": 1, "completed": 12, "failed": 0 }
}
```
> 开启鉴权时未授权访问返回 `401`（healthcheck 视 401 为「存活」，仅连接失败判宕机）。

---

## 错误约定

所有错误响应统一为 JSON：`{ "error": "<描述>" }`，部分附带 `valid` 字段列出合法取值。

| 状态码 | 含义 |
|---|---|
| `400` | 参数缺失或非法 |
| `401` | 未授权（未登录 / API Key 无效）|
| `404` | 资源不存在（任务/音源）|
| `409` | 状态冲突（任务不可重试/取消）|
| `201` | 创建成功（下载任务/音源导入）|

---

## 完整调用示例：搜索→下载→追踪

以 API Key 方式，下载「月亮之上」并轮询任务状态：

```bash
BASE=http://127.0.0.1:23330
KEY='ro_你的APIKey'
H="-H X-API-Key:$KEY"

# 1. 聚合搜索，取 kw 第一条
curl -s $H "$BASE/api/v1/search/aggregate?keyword=月亮之上&platforms=kw&limit=1" -o search.json

# 2. 提交下载（把搜索结果里的单曲对象整体作为 musicInfo）
curl -s $H -X POST $BASE/api/v1/download \
  -H 'Content-Type: application/json' \
  -d '{"platform":"kw","quality":"flac","musicInfo":{"name":"月亮之上","singer":"凤凰传奇","source":"kw","songmid":107811}}'
# → { "id": "abc-123", "status": "pending" }

# 3. 轮询任务状态
curl -s $H $BASE/api/v1/tasks/abc-123
# → { "status": "completed", "filePath": "/app/music/downloads/月亮之上 - 凤凰传奇.flac", ... }
```

下载完成的文件落在容器 `/app/music/downloads`（本项目部署映射到宿主机下载目录），歌词与封面已内嵌进音频文件。
