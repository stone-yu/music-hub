# 首页双库搜索与小爱音箱

## 第一次使用

1. 更新服务端和 Web（容器需要重新构建镜像；源码安装在 server 目录执行 `npm ci && npm run build` 后按原方式重启）。开启 `auth.enabled`，设置网页登录密码，先确认个人曲库已同步、网络音源可试听。关闭登录鉴权时仍可联合搜索，但音箱管理与控制不可用，APPKEY 也不能代替网页登录。
2. 在网页左侧菜单打开 **小爱音箱 → 连接与取歌地址**。填音箱能访问的 **MusicHub** 地址，例如 `http://192.168.1.10:23330`。使用宿主机的局域网 IP 和映射端口，不要填 Navidrome 地址、localhost 或 Docker 内部服务名。先在同一 Wi-Fi 的手机上确认这个地址能打开 MusicHub。无需公网映射。
3. 保存地址，用已绑定音箱的米家账号扫码并在手机上确认。选择设备；上次选择保存在当前浏览器。首次建议先调低音量。若看不到设备，请确认账号、设备在线情况并刷新。授权过期时重新扫码。
4. 首页输入歌名、歌手或专辑回车。左侧个人库按 10 首分页，右侧按相关排名交错展示各平台首批结果（每平台最多 20 首），可按平台筛选。窄屏上下排列。点击歌名在网页播放，点 **推送** 后核对版本与音箱，再点 **推送播放**。推送单曲不是加入网页播放队列，也不会自动暂停浏览器。
5. 左侧「小爱音箱」页面可独立控制继续、暂停、停止、音量和查询状态。控制的是所选音箱当前播放的内容，不限于由 MusicHub 发起的歌曲。音乐模式可能替换原有音箱队列。

6. **查状态** 显示设备反馈时间、播放状态、音量和可用的曲名、歌手与进度。页面底部独立显示所选音箱，不影响浏览器播放队列。设备未返回歌名时，“最近推送”仅供参考。网页可见时播放中约 6 秒刷新一次，其他状态约 30 秒；连续失败三次暂停，点刷新可重试。
7. **给小爱发指令**：老版本绑定的账号请先重新扫码。输入最多 100 字，例如“明天天气怎么样”，确认目标音箱后发送。使用米家的文字指令动作而非朗读，可能触发家居控制。未适配机型或缺少米家设备编号时不可用。发送超时不自动重试，先核对设备是否已经执行。文字指令不写入 MusicHub 播放记录，小米侧可能保留记录。

## 使用记录和歌曲流转

- **使用记录**：按设备、日期、触发方式和歌名/歌手筛选，也可输入完整追踪 ID。每次网页推送单独记录，不保存未推送的搜索。记录存入原有 SQLite 数据库，按小米账号隔离，保留 90 天。解绑不删除历史；解绑前可点“清空记录”删除该账号所有记录，非仅当前筛选结果。清空不会删除小米云端数据。
- **歌曲流转**：点击记录查看搜索时间、匹配、音源及音质尝试、临时链接签发、下发、音频请求、控制和设备状态。每次最多保留前 20 和最近 100 个节点。浏览器搜索时间仅作参考；音频地址、凭据和推流令牌不写入记录。推送后约每 10 秒查询设备播放状态，确认播放后约每 30 秒查询。长期未取流、未确认播放、播放后停止、换歌、链接失效或重启都会结束自动跟踪。显示最后观察到的设备进度和总时长，不是累计收听时长，也不保证仍是同一首歌。响应发送完成不等于听完。
- **导入语音点歌**：只有选定设备并确认后才读取一次最近最多 20 条识别记录（M01 部分固件仅返回最近一次）。只按常见中文点歌句式提取疑似歌名，可能误判或漏记。不保存完整原始对话、回复或音频，不会自动执行点歌，不后台轮询对话。重复导入去重。所有能登录此网站的用户都能查看当前绑定账号的记录，请先取得家庭成员同意。仅导入点歌请求，不推断后续播放结果。

- **使用记录 → 米家对话**：切换后按所选音箱直接查询，不筛点歌。可查看识别内容、各条回复和时间，点“查看更早的对话”翻页。以小米接口实际返回为准，M01 部分固件仅提供最近一次，音频回复不提供录音。切走后清除页面中的问答，不写入本地播放记录。所有网页登录者都能使用此功能，请仅与可信成员共享登录权限。

## 推送后没有声音

- **指令未送达**：检查服务器能访问小米账号和 Mina 服务、音箱在线且账号授权有效。云端接受指令不代表实际出声。
- **尚未取流**：稍等后点“查状态”。确认没有访客网络隔离、防火墙拦截或额外登录页；反向代理需允许 `/speaker-media/` 的 GET、HEAD 和 Range 访问并正确转发路径，不能把所有请求重定向到外部认证。部分固件不支持自签证书。先试默认型号策略，不行再选 URL 直推、音乐模式或 MUSIC 变体重新推送。
- **已收到取流请求但无声**：这只说明服务收到 GET 并取得上游响应，不保证解码成功。先用个人库 MP3 验证。非 MP3 交给 Navidrome 请求 MP3 转码，需其已配置可用的转码器。MusicHub 不读取挂载目录，也不自行转码。网络源按所选平台和版本优先请求 320k、再试 128k；私网直链、失效签名、格式不兼容或受限音源可能无法播放，换版本或音源重试。仅使用有权播放的内容。

## 安全与运维

- 单实例、单共享音箱账号。所有能登录此 MusicHub 网页的用户均可控制设备、重新绑定或解绑。只在可信网络使用，远程网页访问应启用 HTTPS。小米云会收到音箱取歌地址及临时链接。网页不会收到 Mina 凭据，登录交换使用的 passToken 不落盘。`DATA_DIR/xiaoai.json` 包含取歌地址和明文服务令牌，按 0600 原子写入；限制数据目录及备份权限，勿通过静态服务共享。解绑清除本地服务凭据，不等于注销小米账号或撤销其全部授权。
- 网络搜索引用保留最多 30 分钟、4000 条；超时请重新搜索。音箱无需网页 Cookie，仅凭 192 位随机链接读取单曲，最长 1 小时；换歌成功、停止、解绑、保存地址或服务重启会撤销相应旧链接，不会强制清空设备已缓存的音频。不要公开链接，反代访问日志应屏蔽该路径。使用单实例或保证相同进程处理请求。

## 后续对照 TrackFerry

参考 [TrackFerry 1.25.0](https://github.com/madrays/trackferry/tree/62443adc5aadcdede1ff8e42a80842b1e21fe4fe) 的 Xiaomi 协议，不依赖外部 TrackFerry 服务或其曲库编号。后续按需手动评估新版本，不自动拉取、合并或部署。用包含完整历史的 TrackFerry 仓库执行：

```sh
git fetch --tags origin
git diff 62443adc5aadcdede1ff8e42a80842b1e21fe4fe <新版本标签> -- internal/xiaomi/{client,player,manager,conversations_mina,wake}.go
```

重点检查扫码参数和域名、令牌交换、设备列表变体、机型表、ubus 参数及嵌套错误。只将需要的协议差异移植到 [Mina 适配器](../server/src/core/xiaoai/mina.ts)，保留 [MusicHub 取流](../server/src/core/xiaoai/media.ts) 和 [网页权限边界](../server/src/routes/xiaoai.ts)。同步更新 [协议与路由测试](../server/test/xiaoai.test.ts)，在 server 下执行 `npm run typecheck && npm run build && npm test`；再用真实设备各推送一首个人库和网络库歌曲，检查出声、切歌、暂停、继续、音量、停止及解绑，最后更新本页基线。

## TrackFerry license

MIT License

Copyright (c) 2026 madrays

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
