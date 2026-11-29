# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.1.1] - 2026-11-29

把「不要主动用这个工具」写进工具描述，而不只是写在文档里。

### 变更

- 工具描述现在以 `DO NOT USE BY DEFAULT` 开头，并给出理由（会排队、版式判断不可信、图片已在对话里时自己看更快）和唯一该用的条件（用户明确点名要用这个插件/模型，或用户要求读一张自己看不到的图且没有别的办法）。原先的写法是「看到图片就该用它」，等于鼓励智能体每次见着图都排一次队。
- 设置页标题下增加一条同义提示；`meta.description` 同步说明默认不主动调用。
- README 新增「什么时候该用、什么时候别用」一节，附 576 张幻灯片的实测数字。
- `dev/selfcheck.mjs` 增加一条检查：工具描述必须以该警告开头、且必须说明理由，防止以后被人顺手改回去。

## [1.1.0] - 2026-11-29

针对「用 `glm_read_image` 做课件版式验收」的实测反馈做的一轮加固。核心结论写进了 README：这个工具能定位问题，不能当判据。

### 新增

- `mode`：`describe`（默认）、`ocr`（只转录）、`audit`（版式质检，逐缺陷类别提问，返回带归一化 `bbox` 的 `defects`）。
- `probes` / `counterCheck` / `votes`：选择要检查的缺陷类别（`occlusion` / `clip` / `overlap` / `contrast` / `tiny_text` / `decoration`）；每条结论可再反问一次（`counterCheck`）并丢弃经不起反问的；每个探测项可重复跑 1–3 次（`votes`），只保留多数次出现的结论，返回 `agreement`。
- `paths`：一次调用读多张图（改前/改后、连续页），答复里要求分别描述并指出差异。
- `batch` + `concurrency`：批量读整本课件，单张失败不影响其余，返回每张一条结果。
- `requireModel`：指定模型不可用时直接报错，不再静默降级。
- `retries`（设置项与工具参数）：容量类失败先按 2s / 5s / 10s 退避重试，再走备用模型；返回 `degraded` 与 `fallbackReason`。
- `cache`：同图、同问题、同模型直接返回上次结果（`cacheHit: true`），设置变更时自动清空。
- `seed`：工具固定 `temperature: 0`，可再给随机种子，便于复现。
- 相对路径按**会话工作目录**解析，与其他文件工具一致；`NOT_FOUND` 会列出尝试过的绝对路径。
- 错误码化：`NOT_FOUND` / `NOT_IMAGE` / `UNSUPPORTED_FORMAT` / `NEEDS_CONVERSION` / `TOO_LARGE` / `SSRF_BLOCKED` / `BAD_URL` / `BAD_MODE` / `PERMISSION` 等，`message` 附可执行的修正方法（例如 `.pptx` 给出 `soffice` + `pdftoppm` 命令）。
- 返回 `images`（来源、字节数、`width`/`height`，从文件头读）、`elapsedMs`、`attempts`、`requestId`。
- `GET /glm-free-image-read/status`：Key 是否配置、可选模型与探测项、缓存条数、实际请求地址，不消耗模型额度。
- 远程 URL 的 SSRF 防护：拒绝回环、私网、链路本地（含云元数据）与解析到这些地址的主机名；可在设置里显式放开。
- 设置页新增：排队重试次数、复用缓存、允许本机 URL；「试一下」增加模式选择与 `audit` 结果展示。

### 变更

- 字段名统一：`source` / `bytes` / `mediaType` 收进 `images[]`，`attempts` 记录每次重试。
- `data:` URL 与本地文件在发送前都转成**裸 base64**（接口在 4.6V 上会以 `1214` 拒绝 `data:` 前缀）。
- `ocr` 模式不再强制 `response_format: json_object`（会把转录包成 `{"answer":"…"}`）。
- `audit` 不提供分数：实测模型给损坏页 9/10、干净页 7/10。

### 修复

- `audit` 的探测词改成几何/比例式措辞：是非问句（"有没有遮挡"）在明显有遮挡的页面上也答"没有"；"深色图形覆盖卡片多少比例"能答对。
- 探测项的原始回答保留在 `probes[].answer`；新增 `unstable`（探测项互相矛盾，或某一项自己前后不一致）与 `agreement`（投票一致率）。
- 票数不足的结论不再丢弃，改为进 `candidates` 并标注 `x/y` 票：三次投票里只出现一次的缺陷，多半是真的、只是模型看不稳，丢掉等于把坏页报成干净页。

## [1.0.0] - 2026-11-28

首个公开版本。

### 新增

- 智能体工具 `glm_read_image`：读本地路径、`file:` URL、`http(s)` URL、`data:` URL，或聊天里粘贴图片留下的 `sha256:…` 附件 id，返回图片描述与逐字转录。
- 免费模型优先：先发 `glm-4.6v-flash`，遇到容量类错误（`1302` / `1303` / `1305` / `1308`、HTTP 429）自动改用 `glm-4v-flash`；两次尝试都记录下来，随结果一起返回。
- 「设置 → 图片识图」页面：接口地址、API Key（只显示掩码）、模型、备用模型、思考过程、超时、工具名、附加指令，带「试一下」按钮。
- 只允许免费模型：设置页与保存接口两处都拒绝付费模型 id。
- API Key 三处来源：Harness 凭据库 → 环境变量（`GLM_API_KEY` / `ZHIPU_API_KEY` / `ZHIPUAI_API_KEY` / `BIGMODEL_API_KEY`）→ 插件自己的 `0600` 配置文件。
- 两条本机设置接口 `/glm-free-image-read/config`、`/glm-free-image-read/test`，只接受同源 loopback 请求，Key 单向写入、从不回传。

### 说明

- 出站请求走 `node:http(s)`（`lib/http.js`）而不是全局 `fetch`：桌面版 Host 把 `fetch` 包进了自己的模型代理，代理在上游 429 时会短暂扣住发往该主机的全部请求，会把识图连坐成假故障。
- 图片格式按文件头判断，接受 PNG / JPEG / WebP / GIF；SVG、HEIC、AVIF 需要先转换。
- 远程图片先由本机下载再以 base64 上传，下载有体积上限（默认 10 MB）与超时。
- 一次调用读一张图。

[1.0.0]: https://github.com/mlzxgzy/dsh-glm-free-image-read/releases/tag/v1.0.0
