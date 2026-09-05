# AI 片场引擎第一次发布 GitHub 指南

这份指南面向第一次使用 GitHub 的项目作者。目标不是尽快点下“公开”，而是先得到一个不包含数据库、登录态、私有剧本、生成素材和本机配置的干净公开仓库。

## 当前结论

**不要直接把当前整个“自动化工作流”文件夹上传到 GitHub。**

当前工作目录约 52GB，其中包含迁移数据包、真实短剧素材、临时登录截图、本地二进制、嵌套 Git 仓库和项目专属文档。它们不是公开源代码的一部分。最安全的方法是从白名单复制出一个新的“公开版目录”，在新目录里重新初始化 Git，再先创建私有仓库检查，确认无误后改为公开。

## 建议的仓库定位

- 仓库名：`dramaflow-studio-engine`
- 中文名：AI 片场引擎
- 英文名：DramaFlow Studio Engine
- 一句话简介：`Local-first production control center for AI vertical drama workflows.`
- GitHub Topics：`ai-video`、`short-drama`、`vertical-drama`、`storyboard`、`video-workflow`、`local-first`、`typescript`、`macos`
- 首个版本：`v0.1.0-alpha`
- 初始可见性：`Private`，验收后再切换为 `Public`

## 应该公开什么

建议首个公开版本只包含能解释、运行和验证产品核心的内容：

- `app/`：本地 Web 控制台
- `server/`：本地 API、状态机和平台适配层
- `shared/`、`worker/`：共享类型与 Worker 入口
- `tests/`：不含真实剧本/素材的自动化测试
- `scripts/`：经过逐个检查、与通用工作流有关的维护脚本
- `public/`：项目标识、演示截图与不含版权风险的示例素材
- `docs/studio-engine/`：架构原则、升级路线和通用部署文档
- `README.md`、`package.json`、锁文件与构建配置
- 后续补充的 `LICENSE`、`CONTRIBUTING.md`、`SECURITY.md`

## 绝对不要公开什么

- `_迁移数据包/`、`我的短剧/`、数据库和数据库备份
- 原著、内部改编剧本、参考剧本、未授权图片、音频和视频
- 浏览器 Profile、Cookie、Token、API Key、飞书标识和登录截图
- `.tmp/`、`node_modules/`、构建产物、日志和本机缓存
- 带有个人绝对路径或真实项目 ID 的一次性辅助脚本
- 没有再分发许可的第三方二进制和第三方源码副本
- `tools/` 中的嵌套仓库；需要时改用依赖说明、固定版本或 Git submodule

## 发布前仍需处理的阻断项

1. **选择开源许可证。** 没有 `LICENSE` 的公开仓库只能被查看和 Fork，不等于允许他人使用、修改和分发。
2. **建立干净公开目录。** 当前 `.git` 中存在 Codex 工作检查点引用和历史对象；公开版应使用新的 Git 历史。
3. **逐项清理个人路径。** 例如本机卷名、用户名、真实项目目录和固定项目 ID，应改为环境变量或示例占位符。
4. **处理第三方代码与二进制。** `vendor/` 和 `bin/` 中的内容需要明确来源、版本及再分发许可；无法确认时不要随首版发布。
5. **替换真实测试素材。** 测试 Fixtures 只放作者有权公开的最小合成样例。
6. **补一张真实 UI 截图或 GIF。** 首页已有品牌主图；再展示一次“剧本转分镜 → 故事板与视频 → 粗剪”的真实界面，会更容易让访客理解。
7. **跑通全新安装。** 在没有本机数据库和登录态的干净账户中执行安装、启动和模拟项目验收。

## 许可证怎么选

| 许可证 | 适合情况 | 注意点 |
| --- | --- | --- |
| MIT | 希望规则最简单，允许他人商用、修改和再发布 | 不要求开源衍生项目，专利条款较简略 |
| Apache-2.0 | 希望保持宽松开源，同时有更明确的专利授权与 NOTICE 机制 | 文本和合规要求比 MIT 稍多 |
| GPL-3.0 | 希望分发的修改版继续以 GPL 开源 | 对商业集成和组合分发限制更强 |

对片场引擎这类完整工具项目，建议优先在 **Apache-2.0** 和 **MIT** 中二选一。如果你想禁止商用，它通常不再属于标准“开源”许可证范畴，需要另外设计 source-available 条款。

## 最稳妥的首次发布流程

### 1. 注册和保护 GitHub 账号

注册 GitHub，验证邮箱，并开启两步验证。个人主页的头像、显示名和简介可以先补齐，仓库会更可信。

### 2. 安装 GitHub Desktop 或 GitHub CLI

不熟悉命令行时优先使用 GitHub Desktop，它能更直观地看到每次将要提交哪些文件。熟悉终端后再使用 `gh`。

### 3. 创建一个干净公开版目录

不要复制 `.git`、数据库、素材和缓存。只按“应该公开什么”的白名单复制文件。复制完成后再次确认目录大小；首版源码通常应该是几十 MB 以内，而不是几十 GB。

### 4. 先建立私有仓库

仓库名使用 `dramaflow-studio-engine`，可见性选择 `Private`。此时不要勾选自动创建 README、License 或 `.gitignore`，因为本地已经有这些文件或待补文件。

使用 GitHub CLI 时，可以在干净公开版目录执行：

```bash
gh auth login
git init -b main
git add README.md .gitignore package.json package-lock.json app server shared worker tests public docs
git diff --cached
git commit -m "feat: publish DramaFlow Studio Engine alpha"
gh repo create dramaflow-studio-engine --private --source=. --remote=origin --push
```

不要在当前 52GB 的工作目录里照抄上述 `git add`。这些命令只适用于已经清理好的公开版目录。

### 5. 在 GitHub 网页逐项验收

- 首页主图和目录链接是否正常
- 是否完全搜不到用户名、本机卷名、真实项目名、Token、Cookie 和 API Key
- 仓库体积是否合理，是否误含 MP4、数据库、ZIP 或二进制
- 全新电脑能否按照 README 安装并打开模拟项目
- `npm test` 和 `npm run lint` 是否通过
- 第三方依赖是否都注明来源和许可证

### 6. 选择许可证并补社区文件

添加根目录 `LICENSE`，再补 `CONTRIBUTING.md` 和 `SECURITY.md`。如果暂时没有精力接受外部贡献，可以明确写“当前先接受 Issue，Pull Request 请先讨论”。

### 7. 从私有改为公开

所有检查通过后，再到仓库 Settings 的可见性设置中改为 Public。公开后建议立刻创建 `v0.1.0-alpha` Release，并在说明里列出支持范围、已知限制和升级方式。

## README 首页建议结构

当前 README 已按以下顺序整理：

1. 品牌主图、项目名、定位和状态徽章
2. 30 秒价值说明
3. 为什么需要它
4. 核心能力与完整工作流
5. 快速开始
6. 各模块详细说明
7. 数据、安全和验证方式

后续最值得补的是一张真实 UI 截图、一个 60–90 秒演示 GIF，以及英文版 `README.en.md`。

## 第一版发布后怎么维护

- Bug 用 GitHub Issues 记录，不要只留在聊天里。
- 每个稳定节点打 Tag，例如 `v0.1.1`、`v0.2.0`。
- 每次提交只做一类改动，提交信息写清“为什么改”。
- 外部贡献统一走 Pull Request，合并前跑测试。
- 密钥一旦误传，先立即吊销或轮换，再处理 Git 历史；只删除网页上的文件不够。

## 公开前一页检查清单

- [ ] 已使用全新的公开版目录和 Git 历史
- [ ] 已选择并添加开源许可证
- [ ] 已排除迁移包、数据库、素材、登录态和临时文件
- [ ] 已清理个人路径、真实项目 ID 和项目专属文本
- [ ] 已确认第三方代码、图片、字体和二进制可再分发
- [ ] 已用合成示例替代真实测试素材
- [ ] 已在干净环境完成安装、启动和模拟项目验收
- [ ] `npm test` 与 `npm run lint` 通过
- [ ] GitHub 私有仓库网页检查通过
- [ ] 已准备 `v0.1.0-alpha` 的已知限制说明
