# 更新日志

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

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
