# Changelog · 更新记录

## 0.9.0

### 中文

- **长视频笔记**支持按页续读、时间定位、关键词检索和速览。全片任务在仍有文稿未读时可提醒一次。读取中断后，笔记应标出缺失范围。
- **画面核查**由主 Agent 按文稿中的信息缺口选择时间点。支持查找历史记录、按需辅助识图、合并疑点补抓一轮，以及标记已核实或未核实。
- **选帧与字幕**保留小数秒定位，调整切换点附近的清晰帧选择、极短视频的取样和相邻字幕的交界处理。场景对齐仍可能使截图偏离请求时间。
- **数据复用**采用 24 小时的本地文稿缓存和核查记录。分 P 和登录状态不同的材料分别保存。普通笔记默认跳过弹幕，仍可单独请求观众反馈。
- **升级注意**同一 DSH 主目录下的 profile 共享登录和核查记录。旧登录须通过 `bilibili_login` 的 `migrate` 操作确认。旧凭证不可用时请重新扫码。详见[中文说明](README.zh.md)。

### English

- **Long transcripts** support pagination, time and keyword lookups, and sampled overviews. Full notes can trigger one reminder for unread pages. Interrupted notes should identify missing ranges.
- **Frame verification** lets the agent check gaps in the transcript, revisit captures, request optional visual assistance, retry disputed moments in one batch and record uncertainty.
- **Capture and captions** retain fractional seek times and adjust sharp-frame selection near cuts, very short clips and caption boundaries. Scene alignment can still move the capture away from the request.
- **Local data** includes 24-hour transcript caches and verification records scoped by video part and login state. Danmaku is now opt-in. Comments remain available.
- **Upgrading** shares login and verification records across profiles under one DSH home. Confirm any legacy login import through `bilibili_login` with `migrate`, or scan a new QR code. See the [English guide](README.md).
