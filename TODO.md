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

### 待办完成情况

- [x] **Fork 并自维护 `koishi-plugin-adapter-milky`（因上游仓库不再活跃）**
  - 已 Fork 至 <https://github.com/Tsuikyuu/koishi-plugin-adapter-milky> 并克隆至 `external/adapter-milky`，根 `package.json` 依赖改为 `workspace:*`。
  - 直接在适配器内置了完整的 442 项 QFace / QQNT 系统黄脸基线词表（`src/qface.ts`、`src/generated/qface.ts`），并在插件配置项中提供 `qfaceSyncUrl` 与 Koishi 控制台配置页「手动获取」按钮，支持从 `waylay` 拉取一手定义后热更新内存词表并持久化至 `data/adapter-milky/qface.json`，彻底移除外部 `qface` 依赖与工作区 patch，并导出 `getFace` / `getFaceName` / `getFaceUrl` 供下游复用。
  - `face` 解码为 `<face id name platform="milky">`（内置词表补 `name` 与兜底 `<img>`，未收录 ID 仅带 `id`；超级表情带 `large`），同时支持 `<face>` 出站编码；`market_face` 解码为 `<img sub-type="sticker" summary emoji-package-id emoji-id emoji-key>`；`image` 双向透传 `sub-type` / `summary`；修复 `reply` 异步解码漏 `await` 及部分元数据缺失时的回退处理。
- [x] **`yokai` 主插件（保持平台无关，不引入 `qface` 或 QQ 专有概念）**
  - 已新增内置 `FacePart`：`<face>` 记录为行内语义片段（`<face id="..." name="..." />`）并停止递归下载内部兜底 `<img>`；仅做入站语义识别，不在模型 `<message>` 出站协议中要求手写 `<face>`。
  - 区分行内系统小表情（`face`）与独立贴图：`sub-type="sticker"` 的入站图片按 `kind="sticker"` 走图片多模态链路，出站 `<sticker>` 同步携带 `subType="sticker"`。
- [x] **`yokai-milky` 扩展侧**
  - 直接复用 `koishi-plugin-adapter-milky` 导出的内置词表（移除 `qface` 依赖），消息正文的 `name` 由 `adapter-milky` 在解码时补齐；`yokai-milky` 在 `milky-forward-read` 与入站 `<reaction>` 只读回显中反查全量词表，而出站 `<react>` 动作仍严格维持独立的受限预设白名单。
