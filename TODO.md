# TODO

## 合并转发消息（`<forward>`）查看与多模态阅读支持

### 背景与现状问题

1. **`waylay` 协议端：入站 `forward` 外层元数据缺失，且 `get_forwarded_messages` 为空桩实现（核心断链）**
   - `D:\dev\waylay\src\milky\message.js` 在转换 `multiForwardMsgElement`（`xmlContent`）与 `arkElement`（`com.tencent.multimsg`）时，仅输出 `{ type: "forward", data: { forward_id } }`，未提取 Milky `IncomingForwardSegmentData` 规范要求的 `title`（标题）、`preview`（外显预览行数组）与 `summary`（条数摘要），导致下游在 `<message>` 中只能看到无标题、无预览的空壳 `<forward forward_id="..." />`。
   - `D:\dev\waylay\src\milky\actions.js` 中的 `handlers.get_forwarded_messages` 目前仅为 `async () => ({ messages: [] })` 占位实现，角色即使调用 `milky-forward-read` 工具也永远只能收到空列表 `{ count: 0, messages: [] }`。
   - `forward_id` 目前仅填裸 `msg.msgId`：而 NTQQ 内核 `KernelMsgService.getMultiMsg(peer, rootMsgId, parentMsgId)` 要求同时提供宿主会话 `peer`（`chatType` + `peerUid`）、顶层消息 `rootMsgId` 与目标转发节点 `parentMsgId`。仅凭裸 `msgId` 既无法在**历史消息回溯（`get_history_messages`）或桥接端重启后**反查宿主 `peer`，也无法支持**合并转发内嵌套子合并转发**（`parentMsgId !== rootMsgId`）的逐层展开。

2. **`koishi-plugin-adapter-milky` 适配器：解码 `forward` 段时丢弃了 `preview`**
   - `src/utils.ts` 的 `case "forward"` 仅构造 `h("milky:forward", { forwardId, title, summary })`，丢弃了 `data.preview: string[]`。
   - `yokai-milky` 目前只能退而求其次从实时事件的 `context.rawEvent`（`session.event._data`）反查 `preview`，导致 **`getMessageList` 历史补齐**与 **`decodeQuote` 引用回复解析**（均无 `rawEvent`）两条路径下的合并转发消息永远丢失外显预览。

3. **`yokai-milky` 扩展：`milky-forward-read` 缺少长记录分页/截断提示，且无法查看转发内的图片**
   - `src/tools.ts` 硬编码 `messages.slice(0, 30)`，无 `offset` / `limit` 翻页参数与 `hasMore` / `nextOffset` 截断提示，超过 30 条的长聊天记录会被静默截断且无法续读；同时输出项缺少节点序号及内部 `reply` 引用摘要。
   - 群友转发聊天记录时核心信息常在**截图或梗图**中，而当前 `summarizeSegments` 将所有 `image` / `market_face` 一律压平为纯文本 `[图片]` / `[表情包]`。实际上 `yokai` 的 `ToolCallOutput.images`（`src/dialogue/tool-loop.ts`）已原生支持工具向视觉模型回传图片（自动注入 `<attachment ref="gen_N" source="tool" />`），尚未被 `milky-forward-read` 利用。

4. **`yokai` 主插件：跨滑窗「引用回复」较早的合并转发消息时上下文缺失**
   - 当群友引用一条超出当前 `<history>` 滑窗（默认最近 50 条）或机器人入群/启动前发送的合并转发消息并 `@角色` 提问时，`src/channels/koishi-history.ts` 在滑窗外仅查询被引用记录的 `senderId` 用于判定 `quotedBot`，既未将该条库内旧消息带入当轮上下文，也未在库内缺失时利用 `session.quote` 已解码的元素兜底补齐，导致模型只看到 `quote="旧消息ID"` 却拿不到被引用消息中的 `<forward forward_id="..." />`（对引用较早的普通文本/图片消息同理）。

### 待办设计要点

- [x] **`waylay` 协议端（`D:\dev\waylay`）**
  - **补齐入站 `forward` 外层元数据**：从 `multiForwardMsgElement.xmlContent`（提取首条 `<title>` 为标题、后续 `<title>` 为预览行、`<summary>` 为摘要）与 `arkElement`（`com.tencent.multimsg` 的 `meta.detail.source` / `news[].text` / `summary`）解析出完整的 `title`、`preview: string[]`、`summary`；同步优化 `src/log-format.js` 中 `forward` 段的日志摘要展示。
  - **设计自包含 `forward_id` 寻址编码**：将 `{ chatType, peerUid, rootMsgId, parentMsgId }` 编码为自包含 `forward_id`（同时兼容内存缓存回退），使单层转发、多层嵌套子合并转发（继承顶层 `peer` 与 `rootMsgId`，将 `parentMsgId` 替换为子节点 `msgId`）、`get_history_messages` 历史消息以及容器重启后的读取均能无状态定位。
  - **实现 `handlers.get_forwarded_messages`**：调用 `KernelMsgService.getMultiMsg(peer, rootMsgId, parentMsgId)` 获取节点消息列表，复用 `ntToMilky` 转换内部消息段（含嵌套 `forward`、`face`、`market_face`、`reply` 及子消息内 `picElement` 媒体下载令牌/直链兜底），按 Milky `IncomingForwardedMessage` 规范返回 `{ messages: [{ message_seq, sender_name, avatar_url, time, segments }] }` 并补齐单元测试。

- [x] **`koishi-plugin-adapter-milky` 适配器（`external/adapter-milky`）**
  - 在 `src/utils.ts` 的 `decodeSegments`（`case "forward"`）中完整保留 `data.preview`（随 `h("milky:forward", ...)` 传递），消除实时事件、`getMessageList` 历史拉取与 `decodeQuote` 引用解析三条路径的预览信息差异，并补充编解码测试。

- [x] **`yokai-milky` 扩展侧（`external/yokai-milky`）**
  - **解耦 `<forward>` 预览解析对 `rawEvent` 的依赖**：更新 `src/elements.ts` 中的 `parseMilkyForwardElement`，优先从 `milky:forward` 元素自身读取 `preview`，仅将 `context.rawEvent` 保留为兼容兜底。
  - **增强 `milky-forward-read` 分页与结构化可读性**：支持可选 `offset` / `limit` 参数，在返回 JSON 中明确提供 `total`、`offset`、`returned`、`hasMore` / `nextOffset`，并补充节点 `seq`、`userId`（若有）及内部 `reply` 引用段摘要。
  - **支持合并转发内图片的多模态按需读取**：在 `milky-forward-read` 中支持受控附带转发消息内的图片/市场表情（提供开关或按消息序号筛选参数，严格限制单次附带张数上限、单图字节大小、并发度与下载超时，校验图片魔数识别 `ImageMimeType`），通过 `ToolCallOutput.images` 回传视觉画面并在对应节点文本中标注图片对应关系，使视觉模型能直接看懂转发记录里的截图与梗图。

- [x] **`yokai` 主插件（`external/yokai`，保持平台无关）**
  - **补齐跨滑窗被引用消息（`quote`）的上下文可见性**：当本轮触发消息（或滑窗内消息）引用了不在当前 `<history>` 滑窗中的 `messageId` 时，优先从 `yokai_history` 按 `messageId` 回查完整记录并注入上下文；若库内亦不存在但入站 `session.quote` 携带了适配器已解码的元素内容（如历史久远的 `<forward>`、文本或图片），则在入站记录/上下文构建时予以补齐，确保「引用早期合并转发并 `@角色` 提问」时模型始终能看到被引用消息的 `<forward forward_id="..." />`。
