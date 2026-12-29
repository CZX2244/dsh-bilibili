# dsh-bilibili

[English](README.md) · **中文** · [更新记录](CHANGELOG.md) · [MIT](LICENSE)

给 DeepSeek Harness（DSH）的 Agent 发一个 B 站链接，就能针对某一刻提问，或把整段视频整理成带时间戳的笔记。

**先读文稿，再按需看画面。** 主 Agent 读字幕或转写，判断哪些操作、图表和对比缺少信息，再去对应时间点抓帧核实。纯口播可以只读文字。无需额外视觉模型，默认不请求弹幕。

## 安装和升级

使用符合 DSH 要求的 Node.js 和 pnpm。插件声明的 DSH 版本范围为 `>=0.3.0-rc.2 <0.5.0-0`（0.3.0-rc.2 及后续 0.3.x，以及 0.4.x 的全部版本，含预发布）。本版本不再支持 DSH 0.1 和 0.2。抓帧和本地转写需要在 `PATH` 中提供 FFmpeg。插件不附带模型或可执行程序，详情见[第三方声明](THIRD_PARTY_NOTICES.md)。

从 GitHub 安装默认分支的版本。

```sh
dsh plugin --profile web add git+https://github.com/CZX2244/dsh-bilibili
```

要安装指定版本，可先下载该版本的源码并解压，在解压目录的上一级执行以下命令。目录名按实际情况替换，安装后保留源码目录。

```sh
dsh plugin --profile web add ./dsh-bilibili-0.9.0
```

若升级时提示 `already-installed`，先检查下文的旧登录迁移说明。移除旧版可能同时删除旧登录文件。确认可以重新扫码后，执行 `dsh plugin --profile web remove dsh-bilibili`，再用选定方式安装。重启 `web` profile 并新建会话。

## 在对话里使用

支持视频网址、`b23.tv` 短链或 BV 号。`?p=2` 指定第 2 分 P。文稿、时长、弹幕和抓帧以该分 P 为准，评论属于整条投稿。

- **全片笔记**　“把这个视频整理成章节笔记，有关键步骤时核对画面，标出没读到的部分。”
- **局部问答**　“第 35 分钟的图表里，哪一列是实测值？给我对应时间。”
- **回查**　“再查一下刚才视频 03:20 附近的截图，按钮到底叫什么？”
- **观众反馈**　“单独总结一下弹幕里观众的主要疑问。”

遇到字幕缺失、抓帧失败或服务不可用，可让 Agent 调用 `bilibili_doctor(refresh=true)` 复查依赖、配置和服务连通性。常规体检结果约缓存一小时。体检成功不能保证具体视频可以访问。

## 登录和本地数据

同一 DSH 主目录下的所有新版 profile 共享 B 站登录。可匿名访问，部分视频或字幕需要登录。

| `bilibili_login` 操作 | 行为 |
| --- | --- |
| `start`、`poll` | 生成本地二维码，用 B 站 App 扫码确认后轮询完成登录。 |
| `status`、`logout` | 查看共享登录状态，或让这些 profile 从下次请求起恢复匿名访问。 |
| `migrate` | 在 DSH 主会话中选择仍可读取的旧插件 `.sessdata.json` 或当前 profile 的旧 `sessdata` 配置，确认后才共享。找不到来源或客户端不支持确认时请重新扫码。 |

登录凭证以明文保存在 `<DSH_HOME>/dsh-bilibili/login-state.json`。请限制目录访问权限，勿在聊天、截图、问题报告或仓库中粘贴 Cookie、登录二维码和密钥。

## 分段读取与定向抓帧

DSH 模型根据问题选择读取方式。插件提供文稿片段、覆盖范围和续读位置。模型需要实际调用工具才能读完后面的内容。完整笔记应核对所有页面，读取失败时注明未覆盖的部分。

| 目标 | `bilibili_extract` 参数示例 |
| --- | --- |
| 全片笔记 | `url: "...?p=2", full_notes: true, extract_frames: false` |
| 接着读 | 保留原 URL 和筛选条件，传入上次返回的 `transcript_cursor`。全片笔记继续传 `full_notes: true` |
| 查询第 35 分钟 | `transcript_at: 2100`，读取前后各 30 秒的字幕 |
| 查找关键词 | `transcript_query: "售价"`，查找所有命中以及前后各两条字幕 |
| 快速了解内容 | `transcript_overview: true`，在整个分 P 的文稿中均匀选取至多 36 条字幕 |
| 查看画面 | `timestamps: [125, 2100]`，单位为秒，需要启用抓帧 |
| 用户明确询问弹幕或观众反应 | `include_danmaku: true, extract_frames: false`，仅本次获取所选分 P 的弹幕样本 |

普通笔记不请求弹幕接口，评论区照常获取。只有不带文稿筛选、续读游标和抓帧时间的调用可以开启弹幕。直接调用 JS 的 `extractAll` 时传入 `includeDanmaku: true`。返回的 `danmaku.requested` 表示是否发起了请求，跳过不代表视频没有弹幕。弹幕仅代表观众样本，不能用于补全文稿或核实事实。

时间、关键词、速览三种筛选互斥。局部读取和续读跳过评论、弹幕和自动抓帧。检索只做文本匹配，不能保证命中同义词或转写错误的词。遇到矛盾或找不到证据，扩大范围或去掉筛选条件从头读完。

每页最多 24,000 个 UTF-16 代码单元，优先在时间段之间分页。返回值中的 `transcript_page.next_cursor` 为 `null` 时，当前选区已读到末尾。切换分 P、登录状态或文稿内容变化后需重新读取。直接调用 JS 的 `extractAll` 时，默认保留原始 `transcript`，另可传入 `transcriptRequest: { at, query, overview, cursor }` 选择片段。

字幕空档只代表这段时间没有字幕记录。先检查操作步骤、图表数据和对比信息缺口，再按需抓帧。启用本地处理时，插件可在目标前后 4 秒内查找场景变化，再做清晰帧优选。定向抓帧保留原请求 `requested_time` 和调整后的 FFmpeg 定位秒数 `time`。实际解码帧的时间可能不同。相邻字幕共用边界时优先取新开始的字幕。只将实际看过或有可靠视觉描述的细节写入笔记。

### 全片续读与画面核查

全片任务用 `full_notes: true` 标明意图。插件在同一 DSH 轮次中追踪连续返回的文稿范围。仅当任务明确、还有下一页且模型正常准备结束时，最多追加一次续读提醒。局部问题、速览、仅抓帧、取消、续读失败和无法判断投递情况的嵌套调用不触发提醒。提醒不能撤回已显示的初稿或保证模型理解全文。无法读完时，笔记应标明未覆盖的文稿范围。

定向抓帧可传 `timestamps: [200, 360]` 和 `frame_goals: ["确认按钮名", "核对电压"]`。用返回的帧 ID 调用 `bilibili_evidence`，每次都传同一 `url` 并保留分 P。回查仍需联网核对视频和 CID。

| action | 用途 |
| --- | --- |
| `lookup` | 按 `at` 秒数查前后 5 秒的记录，或按 `frame_ids` 精确查找。每次最多返回 20 项。 |
| `describe` | 只把指定 `frame_ids` 的有效原图交给当前 profile 配置的视觉服务。 |
| `recheck` | 一次提交所有存疑的原始 `frame_ids`。同一轮最多补抓一批，跳过常规时间合并和场景偏移。补抓结果不能再触发补抓。 |
| `confirm` | 传 `frame_ids`、`status`（`verified` 或 `unverified`）、`source`（`direct`、`assisted`、`both` 或 `unavailable`）与简短的 `fact`。仅将结论相同的帧放在一起。 |

核查记录保存在 `<DSH_HOME>/dsh-bilibili/evidence/`，同一登录状态下所有 profile 可跨会话回查。目标和结论以明文保存，不要填入私人对话或密钥。记录从创建起有效 24 小时，读取、识图、回填均不续期，后续访问会清理过期记录。退出或换号后旧记录不可复用。截图独立存放，原图丢失时只保留历史信息。主模型未回填的成功抓帧标为 `pending`。仍有冲突时应写明来源、时间及未核实原因。

### 文稿缓存

原生字幕及原生章节、语音转写结果分别保存在 `<framesDir>/<BV>/<CID>/cache/<登录范围>/`，默认根目录为系统临时目录下的 `dsh-bilibili`。文本以本地 JSON 文件保存，请选用自己可控的目录。登录版本、匿名状态和分 P 分开存储，转写结果还按引擎配置区分。

缓存写入后 24 小时内可跨会话复用，读取不续期。再次访问同一分 P 时，插件清理该分 P 已过期的文稿。退出登录后不会通过插件复用旧账号的文稿，但文件可能保留到清理时。缓存损坏时重新获取，写入失败仍返回本次结果。每次调用仍需联网确认视频及分 P。

普通提取启用抓帧且未传入时间点时，插件按场景变化和时间间隔自动选帧。定向抓帧时，插件按时间排序，合并与上个保留时间点相距不超过 5 秒的请求，再应用帧数上限。

场景对齐和清晰度筛选可能改变实际抓帧时间。偏移达到 0.5 秒时，结果同时标出原始请求时间。

## 配置

默认值见 [cordis.patch.yml](cordis.patch.yml)。在 `<DSH_HOME>/profiles/web/cordis.patch.yml` 中按插件 ID 覆盖，例如关闭在线转写并限制每次抓帧数量。

```yaml
- override:
    - id: bilibili
      config:
        asrProvider: 'none'
        maxFrames: 4
```

| 用途 | 设置 |
| --- | --- |
| 提取 | `commentLimit` 默认 20，`maxFrames` 默认 6，`timeoutMs` 默认 300000。`extractFrames` 控制常规抓帧，`framesDir` 指定输出根目录。 |
| 视频 | `downloadVideo` 默认开启。默认上限为 `maxVideoMinutes: 30`、`maxDownloadMb: 800`，`quality: 32`。下载失败或超过限制时尝试远程抓帧。`keepVideo` 默认关闭，定向抓帧仍可复用 24 小时内的本地视频。 |
| 选帧 | `detectScenes` 开启场景检测，`sceneThreshold` 默认 0.4。`sharpFrames` 使用 FFmpeg 的 `blurdetect`，在明确切换点之后最多查找 1.5 秒，其他位置前后各查找 1.5 秒，同等清晰时选择离目标更近的帧。 |
| 无可用字幕时 | `asrProvider` 默认 `bcut`，将音频地址提交给必剪在线转写。`none` 禁用转写。`auto` 依次尝试必剪、sherpa-onnx、whisper.cpp。本地转写仍需联网获取音频。 |
| 本地转写 | 选 `sherpa-onnx` 时设置 `sherpaBin`、`sherpaModel`、`sherpaTokens` 和匹配的 `sherpaModelType`。选 `whisper-local` 时设置 `whisperBin` 和 `whisperModel`，后者可填模型文件路径，或配合 `whisperModelDir` 使用档位名。 |
| 视觉辅助 | `visionProvider` 默认为 `none`。`ollama` 默认连接 `http://localhost:11434/v1`，`llama-cpp` 默认连接 `http://localhost:8080/v1`。选 `openai-compatible` 时设置 `visionBaseUrl`、`visionModel` 和服务要求的 `visionApiKey`。辅助识图会将所选原图交给配置的服务。 |
| 笔记格式 | 默认使用 `templates/summary.md`。将 `summaryTemplate` 指向可信的 Markdown 文件，可选内置 `brief.md`、`timeline.md`、`content.md` 或自定义模板。模板原文会进入系统提示，文件不可读时使用默认模板。 |

## 从源码验证

在仓库或源码 ZIP 根目录安装开发依赖并运行测试。完整的媒体测试和离线评测需要支持 `blurdetect` 的 FFmpeg。

```sh
npm install
npm test
npm run benchmark -- --runs 3
```

评测方法、样本局限和版本对比见源码中的 `bench/README.md`。插件安装包中不包含评测和测试文件。
