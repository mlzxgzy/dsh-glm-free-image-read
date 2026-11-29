# dsh-glm-free-image-read

[![npm](https://img.shields.io/npm/v/dsh-glm-free-image-read.svg)](https://www.npmjs.com/package/dsh-glm-free-image-read)
[![version](https://img.shields.io/badge/version-1.1.1-blue.svg)](CHANGELOG.md)

给 DeepSeek Harness 加一个**看图**工具：智能体可以读取截图、照片、图表、扫描件，用智谱（BigModel）的**免费**视觉模型完成识别。

- 主模型 `glm-4.6v-flash`（免费），排队繁忙（`1305`）时先退避重试，再自动改用 `glm-4v-flash`（免费）。
- 三种模式：`describe` 提问/描述、`ocr` 只转录文字、`audit` 版式检查（逐类别提问，返回带归一化 bbox 的问题清单）。
- 一次可读多张图（对比），也可以 `batch: true` 批量并行读整本课件。
- 只使用免费模型：设置页和接口都会拒绝付费模型 id。
- 一个「设置 → 图片识图」页面：填接口地址和 API Key，带「试一下」按钮。
- API Key 只保存在本机；页面只会显示掩码，接口从不回传明文。

![设置页示意](docs/preview.svg)

## 什么时候该用、什么时候别用

这个工具**默认不应该被主动调用**。工具描述的第一句就是 `DO NOT USE BY DEFAULT`，智能体看到后会先掂量，而不是见着图片就往上冲。原因有三个，都是实测出来的：

- **会排队。** 免费模型高峰时持续返回 `1305`，一次 `audit` 要跑 4 个 probe，最慢的一页花了 60 秒。
- **版式判断不可信。** 拿 576 张幻灯片跑完后逐张核图：它报的每一处「遮挡 / 裁切」都是误报——所谓遮挡物是代码块的三个装饰圆点、2–3px 的分隔线、卡片底板。同时它漏掉了后来由确定性几何扫描找出的全部真实问题。**它能当线索，不能当判据。**
- **有更快的路。** 图片已经贴在对话里时，你自己看比让它转一圈快得多。

该用的场合：用户明确点名要用这个插件或这个模型；或者用户要求读一张你确实看不到的图，且没有别的办法。

不该用的场合：顺手「复核」一下、为了保险再读一遍、对用户没提过的文件批量跑。

## 安装

从 npm 装（推荐）：

```bash
# 在 Harness 里让智能体调用：
#   plugin_manager install_bundle target=dsh-glm-free-image-read
```

也可以从本地目录装：`plugin_manager install_bundle target=/绝对路径/dsh-glm-free-image-read`。

或者手动：把包名加进 profile 的 `dependencies`、把 `dsh-glm-free-image-read` 加进
`dsh.profile.bundles`，再让 Harness 重新加载。

装好后工具 `glm_read_image` 就会出现在智能体的工具列表里，「设置」里也会多出「图片识图」一页。

## 配置

打开 **设置 → 图片识图**，填写：

| 字段 | 说明 | 默认 |
| --- | --- | --- |
| 接口地址 | 智谱开放平台的 OpenAI 兼容地址，一般不用改 | `https://open.bigmodel.cn/api/paas/v4` |
| API Key | 在 [bigmodel.cn](https://bigmodel.cn) 控制台创建 | 空 |
| 模型 | `glm-4.6v-flash` / `glm-4v-flash` | `glm-4.6v-flash` |
| 备用模型 | 主模型繁忙时自动使用，留空表示不重试 | `glm-4v-flash` |
| 返回思考过程 | 仅 `glm-4.6v-flash` 支持，更慢但复杂图表更准 | 关 |
| 超时 | 单次请求上限，5–300 秒 | 60 秒 |
| 工具名 | 智能体看到的工具名，改名立即生效 | `glm_read_image` |
| 附加指令 | 每次识图都会附带的背景要求 | 空 |
| 排队重试次数 | 主模型 `1305` 时先退避（2s/5s/10s）重试几次再降级，0–3 | 2 |
| 复用相同识图结果 | 同图、同问题、同模型直接返回上次结果，不再排队 | 开 |
| 允许读取本机/内网 URL | 默认拦截回环与内网地址（SSRF 防护） | 关 |

API Key 的存放顺序：Harness 凭据库 → 环境变量（`GLM_API_KEY` / `ZHIPU_API_KEY` / `ZHIPUAI_API_KEY` / `BIGMODEL_API_KEY`）→ 插件自己的配置文件（`$DSH_HOME/glm-free-image-read/config.json`，权限 `0600`）。

> 免费的 `glm-4.6v-flash` 是共享容量，高峰期可能持续返回 `1305`（访问量过大）。这不是配置错误，备用模型会自动接上；也可以直接在设置里把主模型换成 `glm-4v-flash`。

## 给智能体用

工具接受本地路径、`file:` URL、`http(s)` URL、`data:` URL，或粘贴图片留下的 `sha256:…` 附件 id。

```
glm_read_image(path="/home/me/shot.png", prompt="转录图里的所有文字")
glm_read_image(path="https://example.com/chart.png", prompt="这张图表说明了什么？")
glm_read_image(path="sha256:3d2c02d8…")            # 直接读聊天里粘贴的图片
```

相对路径按**会话工作目录**解析（和 `read`、`write` 等文件工具一致），找不到时错误信息会列出尝试过的绝对路径。

### 三种模式

| 模式 | 用途 | 请求数 |
| --- | --- | --- |
| `describe`（默认） | 回答关于图片的问题，或给出详细描述 + 文字转录 | 1 |
| `ocr` | 只转录文字，不做主观评价 | 1 |
| `audit` | 版式质检：遮挡、裁切、重叠、对比度、字号、装饰比例 | 每个探测项 1 次（默认 4 次），`votes` 可再乘 1–3 |

```
glm_read_image(path="shot.png", mode="ocr")
glm_read_image(paths=["before.png", "after.png"], prompt="这两张图有什么不同？")
glm_read_image(path="p3.png", mode="audit", probes=["occlusion", "clip"], votes=3)
glm_read_image(paths=[…671 张…], batch=true, concurrency=3, mode="ocr")
```

`audit` 的返回里有 `defects`（每项带 `bbox`、`severity`、`evidence`）、`severityCounts`、`probes`（含每项探测的**原始回答**）、`unstable` 与 `agreement`。

同一个问题问两次，答案会不一样（即使 `temperature: 0`）。所以 `audit` 支持 `votes`：每个探测项跑 1–3 次，多数次出现的结论进 `defects`，少数次出现的进 `candidates`（带 `x/y` 票数），`agreement` 是投票一致率，任何一次不一致都会把 `unstable` 置 `true`。

要拿它做验收，用 `votes: 3`；日常问一句就别开，三倍耗时。

实测（同一套课件页，`glm-4v-flash`，`probes: ["occlusion"]`，`votes: 3`）：

| 页面 | defects | candidates | agreement | unstable |
| --- | --- | --- | --- | --- |
| 箭头压住五张卡片的坏页 | 4 | 2 | 0.67 | true |
| 同一页重生成后的干净页 | 0 | 0 | 1.00 | false |

方向是对的（干净页干净、坏页被点出位置），但坏页的 4 条只覆盖了 5 张卡片中的 4 张，且同一页单次调用可能给出 0 条。**所以它是"帮你找该看哪里"的工具，不是"这页合格/不合格"的判据**——`unstable: true` 就是它自己承认不确定。**不要只看 `defects.length === 0`**：免费模型经常对明显有问题的一页回答"没有"，所以每个探测项的 `answer` 原文都值得读一遍，见下面「关于模型的可靠性」。

### 返回值

成功：`{ ok, text, mode, model, degraded, defects?, images, elapsedMs, … }`。
失败：`{ ok: false, code, message, attempts }`，`code` 是稳定标识：

| code | 含义 |
| --- | --- |
| `NO_KEY` / `AUTH` / `NO_QUOTA` | Key 未配置 / 无效 / 账号无免费额度 |
| `BUSY` / `TIMEOUT` / `NETWORK` / `UPSTREAM` | 上游容量或网络问题，可重试 |
| `NOT_FOUND` / `NOT_IMAGE` / `PERMISSION` / `READ_FAILED` | 本地文件问题，`message` 给出绝对路径 |
| `UNSUPPORTED_FORMAT` | 不是 PNG / JPEG / WebP / GIF |
| `NEEDS_CONVERSION` | 传了 `.pptx` / `.pdf` 这类文档，`message` 给出转换命令 |
| `TOO_LARGE` | 超过体积上限 |
| `SSRF_BLOCKED` / `BAD_URL` | URL 指向本机/内网，或不是 http(s) |
| `BAD_IMAGE` / `BAD_MODE` / `CANCELLED` / `FAILED` | 图片解析失败 / 参数错误 / 被取消 / 全部模型失败 |

### 关于模型的可靠性（重要）

`audit` 是按页做版式验收的辅助，不是判据。实测记录（同一张 800×451 课件页）：

- 同一个"有没有遮挡"的问题，换个问法答案就变：问"有没有被盖住"，答"没有"；问"深色图形覆盖卡片多少比例"，答"约 50%"。所以探测项用**几何与比例**的措辞，而不是是非问句。
- 空的 JSON 模板会诱导模型填"没有缺陷"；先让它用文字推理、再抽 JSON 才有效。
- 打分这种要求一律不提供：模型给明显损坏的一页 9/10、给干净的一页 7/10。
- 所以：`defects` 用来**定位**要人工看的地方，`unstable: true` 表示探测项之间互相矛盾，此时结论必须复核。

支持的格式：PNG、JPEG、WebP、GIF（按文件头判断，不看扩展名）。SVG、HEIC、AVIF 这类需要先转成 PNG 再读；`.pptx` / `.pdf` 会返回 `NEEDS_CONVERSION` 并给出 `soffice` + `pdftoppm` 的转换命令。

## 隐私

- 插件只发送你指定的那一张图（转成 base64）到 `接口地址`，不发别的内容。
- Key 存进凭据库或 `0600` 的配置文件，不写进 profile 的 `cordis.patch.yml`，不进日志，不从接口回传。
- 设置接口只接受本机同源请求（loopback Host + 同源 Origin，拒绝 `cross-site`），别的网页无法拿你的 Key 发请求。
- 远程图片由本机下载后以 base64 上传，避免把「服务端去抓某个内网地址」变成能力；下载有体积上限（默认 10 MB）和超时。
- 出站请求走 `node:https`（`lib/http.js`），不用全局 `fetch`：桌面版的 Host 会把 `fetch` 包进它自己的模型代理，代理在上游 429 时会短暂「扣住」发往该主机的全部请求，那会把本插件的识图连坐成假故障。识图流量不是智能体自己的模型调用，所以单独发。

## 开发与自测

```bash
node --check index.js && node --check client.js

# 离线自检：设置读写、图片加载、错误映射、HTTP 客户端、挡板
node dev/selfcheck.mjs

# manifest / 无密钥检查
node dev/config-check.mjs

# 真接口联调（读完即弃，不写盘）
GLM_VISION_API_KEY=… node dev/live-check.mjs
```

`dev/live-check.mjs` 从环境变量读 Key，不会把它写进任何文件。设置 `GLM_VISION_AUDIT_IMAGE=<某张幻灯片的路径>` 可以额外跑一遍 `audit`。

## 目录

```
index.js           插件入口（Host 侧）
lib/plugin.js      装配：工具注册 + 设置接口，随插件卸载而撤销
lib/store.js       自己的设置文件（0600）、默认值、URL 归一
lib/credentials.js Key 解析/保存/清除/掩码
lib/image.js       路径 / file: / data: / http(s) / 附件 id → 可发送的图片
lib/http.js        最小的 http(s) 客户端（请求 + 带体积上限的下载）
lib/api.js         chat/completions 客户端与错误码映射
lib/read.js        识图主流程：三种模式、多图、批量、重试与降级
lib/probes.js      audit 的探测词、JSON 抽取、bbox 归一
lib/guard.js       远程 URL 的 SSRF 防护
lib/paths.js       相对路径 → 会话工作目录
lib/inspect.js     从文件头读 PNG/JPEG/GIF/WebP 像素尺寸
lib/cache.js       相同识图结果的内存缓存
lib/tool.js        智能体工具（裸 JSON Schema）
lib/routes.js      设置页用的本机接口（config / test / status）
client.js          浏览器半：设置页（无构建步骤）
locale/            包详情页的中英文案
cordis.patch.yml   bundle 层：一行插件
```

## 版本

当前 **1.1.1**。变更记录见 [CHANGELOG.md](CHANGELOG.md)，发布标签为 `vX.Y.Z`。

## 许可

MIT，见 [LICENSE](LICENSE)。
