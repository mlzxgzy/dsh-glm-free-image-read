# dsh-glm-free-image-read

[![npm](https://img.shields.io/npm/v/dsh-glm-free-image-read.svg)](https://www.npmjs.com/package/dsh-glm-free-image-read)
[![version](https://img.shields.io/badge/version-1.0.0-blue.svg)](CHANGELOG.md)

给 DeepSeek Harness 加一个**看图**工具：智能体可以读取截图、照片、图表、扫描件，用智谱（BigModel）的**免费**视觉模型完成识别。

- 主模型 `glm-4.6v-flash`（免费），排队繁忙（`1305`）时自动改用 `glm-4v-flash`（免费）。
- 只使用免费模型：设置页和接口都会拒绝付费模型 id。
- 一个「设置 → 图片识图」页面：填接口地址和 API Key，带「试一下」按钮。
- API Key 只保存在本机；页面只会显示掩码，接口从不回传明文。

![设置页示意](docs/preview.svg)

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

API Key 的存放顺序：Harness 凭据库 → 环境变量（`GLM_API_KEY` / `ZHIPU_API_KEY` / `ZHIPUAI_API_KEY` / `BIGMODEL_API_KEY`）→ 插件自己的配置文件（`$DSH_HOME/glm-free-image-read/config.json`，权限 `0600`）。

> 免费的 `glm-4.6v-flash` 是共享容量，高峰期可能持续返回 `1305`（访问量过大）。这不是配置错误，备用模型会自动接上；也可以直接在设置里把主模型换成 `glm-4v-flash`。

## 给智能体用

工具接受本地路径、`file:` URL、`http(s)` URL、`data:` URL，或粘贴图片留下的 `sha256:…` 附件 id。

```
glm_read_image(path="/home/me/shot.png", prompt="转录图里的所有文字")
glm_read_image(path="https://example.com/chart.png", prompt="这张图表说明了什么？")
glm_read_image(path="sha256:3d2c02d8…")            # 直接读聊天里粘贴的图片
```

返回 `{ ok, text, model, usage, elapsedMs, source, bytes, mediaType, attempts }`；失败时 `{ ok: false, code, message, attempts }`，`code` 是稳定标识（`NO_KEY`、`AUTH`、`BUSY`、`BAD_IMAGE`、`TOO_LARGE`、`TIMEOUT`、`NO_QUOTA`…）。

两张图不能一次传：一次调用读一张图，多图请多次调用。

支持的格式：PNG、JPEG、WebP、GIF（按文件头判断，不看扩展名）。SVG、HEIC、AVIF 这类需要先转成 PNG 再读。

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

`dev/live-check.mjs` 从环境变量读 Key，不会把它写进任何文件。

## 目录

```
index.js           插件入口（Host 侧）
lib/plugin.js      装配：工具注册 + 设置接口，随插件卸载而撤销
lib/store.js       自己的设置文件（0600）、默认值、URL 归一
lib/credentials.js Key 解析/保存/清除/掩码
lib/image.js       路径 / file: / data: / http(s) / 附件 id → 可发送的图片
lib/http.js        最小的 http(s) 客户端（请求 + 带体积上限的下载）
lib/api.js         chat/completions 客户端与错误码映射
lib/read.js        一次识图：主模型 → 备用模型
lib/tool.js        智能体工具（裸 JSON Schema）
lib/routes.js      设置页用的两条本机接口
client.js          浏览器半：设置页（无构建步骤）
locale/            包详情页的中英文案
cordis.patch.yml   bundle 层：一行插件
```

## 版本

当前 **1.0.0**。变更记录见 [CHANGELOG.md](CHANGELOG.md)，发布标签为 `vX.Y.Z`。

## 许可

MIT，见 [LICENSE](LICENSE)。
