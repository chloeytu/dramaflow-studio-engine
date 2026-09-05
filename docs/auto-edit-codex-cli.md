# Codex 自动剪辑命令

`scripts/run-auto-edit-draft.mjs` 是 Codex 构建正式自动剪辑草稿的稳定入口。视频仍必须逐个通过 `--video` 按时间线顺序明确传入；配置文件不能增加、删除、替换或重排视频。

```bash
npm run build:core
node scripts/run-auto-edit-draft.mjs \
  --episode 99 \
  --video '/绝对路径/EP099_SH01.mp4' \
  --video '/绝对路径/EP099_SH02.mp4' \
  --subtitle '/绝对路径/EP099-reviewed.srt' \
  --script '/绝对路径/EP099-分镜.txt' \
  --config '/Volumes/Six/自动化工作流/docs/auto-edit-cli-config.example.json' \
  --output-root '/绝对路径/EP099_自动剪辑_证据' \
  --delivery-dir '/绝对路径/成片/ep-99' \
  --draft-root '/Users/用户名/Movies/JianyingPro/User Data/Projects/com.lveditor.draft' \
  --draft-name 'EP099_自动剪辑' \
  --build-draft
```

配置文件覆盖视频类型、发布平台、目标时长、节奏、字幕要求、画面适配、原音/配音/音乐/音效策略和输出格式。`assets` 只允许声明外部配音、音乐与音效及其权利凭证；视频、字幕、剧本、参考成片、集数、草稿名和完整性批准必须由命令行与运行器冻结。

无论配置内容如何，生产规则始终为：

- 一个批准源文件恰好对应一个视频片段。
- 源区间固定为 0 秒到实际媒体末尾，项目速度与子片段速度均为 1×。
- 只按 `--video` 顺序首尾拼接；禁止拆段、重排、镜像和转场。
- 目标时长不等于完整素材总时长时阻断，不通过裁切或变速凑时长。
- 字幕使用剪映识别字幕系统默认位置 `transform_y=-0.6`。
- 草稿写入后仍须通过 `jianying_safe` 严格只读验收与剪映 UI 连续播放验收。

查看所有参数：

```bash
node scripts/run-auto-edit-draft.mjs --help
```

修改自动剪辑工作流、阶段 skill 或剪映写入器后，运行一键本机回归：

```bash
npm run test:auto-edit
```

它会依次验证八阶段契约、完整片段清单、字幕审校、原子安装、八平台策略、EP100 参考成片与真实 ASR、横竖画幅、双集隔离、多片段草稿、严格 MCP 验收和生产构建。真实草稿金丝雀需要剪映与 CapCut 均已关闭。
