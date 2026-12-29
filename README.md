# dsh-bilibili

**English** · [中文](README.zh.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)

Send a Bilibili link to a DeepSeek Harness (DSH) agent to ask about a specific moment or get timestamped notes on the selected video part.

**Transcript first.** The agent reads subtitles or speech recognition results, identifies missing details in demonstrations, charts and comparisons, and requests frames where they matter. A spoken explanation may need no images. A separate vision model is optional. Danmaku requests are off by default.

## Install or upgrade

Use a Node.js version supported by your DSH installation and have pnpm available. The declared DSH range is `>=0.3.0-rc.2 <0.5.0-0` (0.3.0-rc.2 and later 0.3.x, plus every 0.4.x release including prereleases). DSH 0.1 and 0.2 are no longer supported by this release. Frame capture and local transcription require FFmpeg on `PATH`. Models and external executables are installed separately. See [third-party notices](THIRD_PARTY_NOTICES.md).

To install the default branch from GitHub, run the following command.

```sh
dsh plugin --profile web add git+https://github.com/CZX2244/dsh-bilibili
```

For a particular version, extract its source archive and run the following command from the parent directory. Adjust the folder name as needed and keep the source directory in place.

```sh
dsh plugin --profile web add ./dsh-bilibili-0.9.0
```

If an upgrade reports `already-installed`, review the login migration notes below first. Removing an older plugin can delete its login file. Once you can sign in again, run `dsh plugin --profile web remove dsh-bilibili` and reinstall using one method above. Restart the `web` profile and start a new session.

## Try it in chat

Use a video URL, `b23.tv` short link or BV ID. Add `?p=2` to select part two. Transcripts, duration, danmaku and frames refer to that part. Comments belong to the entire submission.

- **Full notes** — “Summarize this video by chapter. Check important steps against the screen and flag any missing sections.”
- **Question** — “In the chart at 35 minutes, which column shows measured values? Link to that moment.”
- **Follow-up** — “Check the screenshot around 03:20 again. What was the button label?”
- **Audience** — “Summarize the questions people asked in the danmaku.”

For missing subtitles, capture failures or connectivity problems, ask the agent to run `bilibili_doctor(refresh=true)`. It checks configuration, dependencies and service reachability. Routine results are cached for about an hour. A successful check cannot guarantee access to every video.

## Login and local data

All updated profiles under one DSH home share a Bilibili login. Anonymous use is possible. Some videos or subtitles require an account.

| `bilibili_login` action | Behavior |
| --- | --- |
| `start`, `poll` | Generate a local QR code. Scan and confirm in the Bilibili app, then poll to finish signing in. |
| `status`, `logout` | Inspect the shared login or return these profiles to anonymous access on subsequent calls. |
| `migrate` | In the main DSH session, select an available legacy `.sessdata.json` or the current profile's old `sessdata` setting. Sharing requires confirmation. Sign in again if the source is gone or confirmation is unavailable. |

Credentials are stored in plaintext at `<DSH_HOME>/dsh-bilibili/login-state.json`. Restrict access to this directory. Keep cookies, login QR codes and API keys out of chats, screenshots, issue reports and repositories.

## Reading long transcripts and requesting frames

The DSH agent chooses what to read. The plugin provides a page, its character range and a continuation cursor. For detailed notes, the agent must follow each cursor and report any gaps if a call fails.

| Goal | Example arguments to `bilibili_extract` |
| --- | --- |
| Full notes | `url: "...?p=2", full_notes: true, extract_frames: false` |
| Continue reading | Keep the same URL and filter with the returned `transcript_cursor`. Retain `full_notes: true` for full notes. |
| Look up minute 35 | `transcript_at: 2100` returns cues within 30 seconds on either side |
| Find a keyword | `transcript_query: "price"` includes all matches and two neighboring cues on each side |
| Get a quick overview | `transcript_overview: true` samples up to 36 cues across the selected part |
| Inspect frames | `timestamps: [125, 2100]` uses seconds and requires frame capture to be enabled |
| User explicitly asks about danmaku or audience reactions | `include_danmaku: true, extract_frames: false` samples danmaku for the selected part on this call only |

Ordinary notes skip the danmaku endpoint and still fetch comments. To request danmaku, omit transcript filters, the cursor and frame timestamps. Direct JS callers pass `includeDanmaku: true` to `extractAll`. The result flag `danmaku.requested` distinguishes a skipped request from an empty sample. Treat danmaku as viewer reactions only. Never use it to fill transcript gaps or verify facts.

Choose one of time, keyword or overview. Filtered reads and continuations skip comments, danmaku and automatic frame capture. Literal search can miss synonyms or transcription errors. Broaden the query or start an unfiltered read when evidence conflicts or appears incomplete.

Pages contain up to 24,000 UTF-16 code units, preferably split at timestamp boundaries. A null `transcript_page.next_cursor` marks the end of the selected results. Start again if the part, login or transcript changes. Direct JS calls to `extractAll` keep the original `transcript` by default and accept an optional `transcriptRequest: { at, query, overview, cursor }`.

Gaps in subtitle coverage do not prove silence. Request frames when a procedure, chart or comparison needs visual evidence. Local capture can align to a scene change within four seconds before checking sharpness. Targeted results retain the original `requested_time` and the adjusted FFmpeg seek time `time`. Actual decoded frame times can differ. At shared subtitle boundaries, captions favor the newly active cue. Include visual details only when verified.

### Full notes and frame evidence

Use `full_notes: true` for whole-video notes. The plugin tracks contiguous transcript pages returned in the current DSH turn. When the model is about to finish normally with pages outstanding, the plugin can send one reminder. It skips partial queries, overviews, frame-only requests, cancellations, failed continuations and nested calls with uncertain delivery. The reminder cannot retract a draft or guarantee that the model understands the whole transcript. Report gaps if reading stops early.

Pair `timestamps: [200, 360]` with `frame_goals: ["check button label", "verify voltage"]`. Pass the original `url` including the part to `bilibili_evidence`. Video and CID resolution still need network access.

| Action | Behavior |
| --- | --- |
| `lookup` | Find up to 20 records by `frame_ids` or within five seconds of `at`. |
| `describe` | Ask the current profile's configured vision service to describe only the selected original images. |
| `recheck` | Submit all disputed original `frame_ids` together. One batch per turn samples nearby moments without the usual five-second merge or scene alignment. A follow-up frame cannot trigger another batch. |
| `confirm` | Record one shared observation for the specified `frame_ids` with `status` (`verified` or `unverified`), `source` (`direct`, `assisted`, `both` or `unavailable`) and a short `fact`. |

Profiles using the same DSH home and login revision share plaintext records in `<DSH_HOME>/dsh-bilibili/evidence/`. Keep private context and credentials out of goals and facts. Entries expire 24 hours after creation, even if read or updated. Later access prunes expired files. Logout or account changes prevent reuse. Images have separate storage, so a historical observation may outlive its screenshot. Successful captures start as `pending` until the agent reports a verdict. If sources still disagree, include their timestamps and the reason for uncertainty.

### Transcript cache

The plugin saves native subtitles with chapters separately from ASR results as local JSON files under `<framesDir>/<BV>/<CID>/cache/<login scope>/`. The default root is `dsh-bilibili` in the system temporary directory. Choose a directory with appropriate access controls. Parts, login revisions and anonymous sessions have distinct cache locations. ASR keys also cover engine settings.

Cache entries expire 24 hours after writing. Reads do not extend that period. Accessing the same part cleans up expired transcripts. Logout prevents reuse of the old account's entries, though the files may remain until cleanup. Corrupt entries are fetched again. Failed writes do not discard a successful extraction. Video and part resolution still require a network connection.

During ordinary extraction with frame capture enabled and no timestamps, the plugin selects frames by scene changes and time intervals. Targeted requests are sorted by time. The plugin drops requests within five seconds of the last retained moment before applying the frame limit.

Scene alignment and sharpness selection can move the capture time. The output includes the original request when the shift reaches 0.5 seconds.

## Configuration

See [cordis.patch.yml](cordis.patch.yml) for all defaults. Override the plugin by ID in `<DSH_HOME>/profiles/web/cordis.patch.yml`. This example disables transcription and limits capture to four frames.

```yaml
- override:
    - id: bilibili
      config:
        asrProvider: 'none'
        maxFrames: 4
```

| Area | Settings |
| --- | --- |
| Extraction | Defaults are `commentLimit: 20`, `maxFrames: 6` and `timeoutMs: 300000`. Use `extractFrames` for ordinary frame capture and `framesDir` to choose the output root. |
| Video | `downloadVideo` is on by default with `maxVideoMinutes: 30`, `maxDownloadMb: 800` and `quality: 32`. Failed or oversized downloads fall back to remote capture. With `keepVideo` off, targeted capture can still reuse a local video for 24 hours. |
| Selection | `detectScenes` enables scene detection with a default `sceneThreshold` of 0.4. `sharpFrames` uses FFmpeg's `blurdetect` to look up to 1.5 seconds forward from a detected cut, or 1.5 seconds either side of other targets. Ties favor the closest frame. |
| Missing subtitles | The default `asrProvider` is `bcut`, which submits the audio URL to Bilibili's online transcription service. `none` disables transcription. `auto` tries Bcut, sherpa-onnx and whisper.cpp in order. Local transcription still needs network access to retrieve audio. |
| Local transcription | For `sherpa-onnx`, configure `sherpaBin`, `sherpaModel`, `sherpaTokens` and the matching `sherpaModelType`. For `whisper-local`, set `whisperBin` and `whisperModel`. Use a model file path or a tier name with `whisperModelDir`. |
| Vision assistance | `visionProvider` defaults to `none`. `ollama` defaults to `http://localhost:11434/v1` and `llama-cpp` to `http://localhost:8080/v1`. For `openai-compatible`, set `visionBaseUrl`, `visionModel` and any required `visionApiKey`. Assistance sends the selected images to the configured service. |
| Notes | The default is `templates/summary.md`. Point `summaryTemplate` at a trusted Markdown file, including the bundled `brief.md`, `timeline.md` or `content.md`. The system prompt includes the file verbatim. Unreadable files fall back to the default. |

## Verify from source

Run these commands from the repository or extracted source ZIP. Full media tests and the offline benchmark require FFmpeg with `blurdetect`.

```sh
npm install
npm test
npm run benchmark -- --runs 3
```

See `bench/README.md` in the source for methodology, limitations and version comparisons. The plugin package excludes tests and benchmarks.
