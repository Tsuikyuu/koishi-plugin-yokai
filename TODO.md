# TODO

## 系统小表情（`<face>`）与 QQ 表情（QFace）支持

参考资料：<https://github.com/koishijs/QFace>（npm 包 `qface` 及 QQNT 表情索引）

### 背景与现状问题

1. **`yokai` 主插件尚未识别 Satori 标准 `<face>` 元素（影响 OneBot 等适配器）**
   - `koishi-plugin-adapter-onebot` 会利用 `qface` 将 QQ 系统黄脸解码为 `<face id="179" name="doge" platform="onebot"><img src="https://koishi.js.org/QFace/gif/s179.gif" /></face>`。
   - 当前 `src/channels/koishi-history.ts` 的 `contentParts` 未处理 `<face>`，会递归进入 `children` 把兜底 `<img>` 当作普通用户图片从外网下载落盘：
     - 丢失了现成的 `name` 文本语义；滑出每轮 `MaxAttachedImages`（4 张）视觉窗口或使用纯文本模型时退化为 `<image kind="image" attached="false" />`。
     - 挤占当轮多模态附图配额并产生额外外网请求。
     - 容易误导模型将系统小黄脸通过 `<sticker-save>` 收藏为自定义表情包，且会让旁听探头（`track-probe.ts`）误判为发图聊天。

2. **`koishi-plugin-adapter-milky` 未解码入站消息中的 `face` / `market_face`**
   - `koishi-plugin-adapter-milky@0.2.0` 的 `decodeMessage` 未处理消息正文中的 `face` 与 `market_face` 段，一处缺失同时影响**实时混发、实时单发表情（因 `elements.length === 0` 不派发 `message` 会话）、`getMessageList` 历史拉取与 `reply` 引用解析**四条路径（另外 `case "reply"` 调用异步 `decodeMessage` 时还漏了 `await`）。
   - `yokai-milky` 目前尚未引入全量 `qface` 字典用于普通消息及 `milky-forward-read` 合并转发正文中 QQ 黄脸的名称反查（仅临时复用了 `reactions.ts` 中的 19 个贴表情预设）。

### 待办设计要点

- [x] **Fork 并自维护 `koishi-plugin-adapter-milky`（因上游仓库不再活跃）**
  - 已 Fork 至 <https://github.com/Tsuikyuu/koishi-plugin-adapter-milky> 并克隆至 `external/adapter-milky`，根 `package.json` 依赖改为 `workspace:*`。
  - `face` 解码为 `<face id name platform="milky">`（`qface` 补 `name` 与兜底 `<img>`，未收录 ID 仅带 `id`；超级表情带 `large`）；`market_face` 解码为 `<img sub-type="sticker" summary emoji-package-id emoji-id emoji-key>`；`image` 透传 `sub-type` / `summary`。
  - Fork <https://github.com/idranme/koishi-plugin-adapter-milky> 并克隆至本地 `external/`（保持 `platform: "milky"` 与生态兼容，纳入工作区统一编译维护，需要对外分发时也可发布到自有 scope）。
  - 在 `decodeMessage` 中补齐 `case "face"`（解码为标准 Satori `<face id="..." />`，可选参考 `adapter-onebot` 接入 `qface` 补 `name` 与兜底图）和 `case "market_face"`（解码为带 `summary` / `url` 的图片或贴图元素），顺带透传 `image` 段的 `sub_type`、补齐 `MilkyMessageEncoder.visit` 的 `<face>` 出站编码，并修复 `case "reply"` 中缺失的 `await decodeMessage(...)`。
- [x] **`yokai` 主插件（保持平台无关，不引入 `qface` 或 QQ 专有概念）**
  - 已新增内置 `FacePart`：`<face>` 记录为行内语义片段并停止递归兜底 `<img>`；`sub-type="sticker"` 的入站图片按 `kind="sticker"` 走图片多模态链路。
  - 原生识别 Satori 标准 `<face id="..." name="..." />` 为行内消息片段（或在扩展侧通过 `registerElements` 拦截），在 `<message>` 内渲染 `<face id="..." name="..." />` 并停止递归下载内部兜底 `<img>`。
  - 区分行内系统小表情（`face`）与独立商城贴图（`market_face`）：商城大表情若带图片 URL 仍按贴图多模态链路处理。
  - 仅做入站语义识别，不在模型 `<message>` 出站协议中要求手写 `<face>` ID。
- [x] **`yokai-milky` 扩展侧**
  - npm 上 `qface` 仍停留在 `1.4.1`；工作区通过 `yarn patch`（`.yarn/patches/qface-npm-1.4.1-*.patch`，由根目录 `scripts/qface-qqnt-patch.mjs` 按 QFace 仓库同步的 QQNT `_index.v2.json` 生成）补齐 167 个新黄脸与 3 个改名，`adapter-milky` / `adapter-onebot` / `yokai-milky` 共用。
  - 消息正文的 `name` 由 `adapter-milky` 用同一词表在解码时补齐；`yokai-milky` 在 `milky-forward-read` 与入站 `<reaction>` 只读回显中反查名称，出站 `<react>` 仍只认受限预设。
  - 引入 `qface` 词表并补充 `qface@1.4.1` 缺失的 QQNT 新增黄脸，用于**消息正文（当 `<face>` 仅带 `id` 未带 `name` 时补齐中文名）与 `milky-forward-read` 合并转发**中的 `face` 名称解析（以及入站 `<reaction>` 收到未知 `face_id` 时的只读名称回显）。
  - **严格区分“发收消息表情”与“消息贴表情回应（`<react>` / `<reaction>`）”**：QQ 群消息贴表情仅支持有限表情子集而非全量 `qface`，出站 `<react>` 动作的可用候选集与校验必须维持独立受限白名单，不可直接放开为全量 `qface`。
