# 更新日志（Changelog）

本项目当前处于内部迭代阶段，暂不公开发布，按日期（`YYYY-MM-DD`）记录各阶段版本变更。

---

## 2026-12-20

### 改进
- **消除多模态看图机械复述倾向**：
  - 调整 `buildChannelContext` 在存在图片附件时的片段编排顺序，将 `# 提示` 自检块置于 `<attachment>` 与图片二进制之后作为末尾文本约束，并新增“检查 `<message>` 是否在描述画面或照念图中文字”输出前自检项。
  - 在 `protocol.ts` 与内置默认预设 `presets/default.yml` 中明确 `<think>` 与 `<message>` 的视觉边界（`<sticker-save>` 画面描述仅限标签正文、`<message>` 严禁充当读图解说员），并补充不耦合角色个人设定的群友日常晒图与带字截图回应示例。
- **优化表情包多气泡混发节奏与候选多样性**：
  - 调整 `protocol.ts`、`build-context.ts` 与 `presets/default.yml` 中的表情包指引，解除“纯文字为主 + 仅单甩一张代替打字 + 自检删去多余表情包”的过度压制，引导表情包自然融入多条短 `<message>` 气泡前后自由穿插，改为依据近期 `<history>` 自己是否刚发过表情包动态控频。
  - 在 `buildChannelContext` 中新增 `orderStickersForContext`：按当前回合种子确定性打散未在近期 `<history>` 使用过的表情包顺序以消除 40 张长列表的中间注意力盲区，并将近期自己刚发过的表情包后置且标记 `recent="true"`，抑制重复发送单一固定表情包。

---

## 2026-12-19

### 架构重构
- **移除内置 LLM 适配器并抽象为 `ctx.yokai` 模型扩展服务**：
  - 移除 `yokai` 内置的 DeepSeek、OpenAI（Responses / Chat Completions）与 Gemini 适配器实现、HTTP/SSE 客户端以及各供应商专属配置项；`models` 配置块精简为仅保留通用的 `models.default`（格式 `<provider>/<model>`）。
  - 在 `YokaiService` 上新增 `registerModelProvider(provider)` 扩展契约，并导出 `ModelProvider`、`ModelProviderError` 等供应商无关的纯 TypeScript 类型与错误类；内部新增 `ModelRegistry`（`src/models/registry.ts` / `src/models/memory-registry.ts`）统一负责 `Redacted` 边界转换、输出校验、`AbortSignal` 取消传播、动态 `yokai-model` 下拉列表同步以及调试模式下的 `ModelGatewayRecorded` 调用记录。
  - 启动时始终暴露 `ctx.yokai` 服务（不再因未选定 `models.default` 提前返回），并将 `CharacterRoutines` 改为惰性按需生成，避免主插件与模型扩展插件之间的启动时序死锁。
- **拆分独立模型扩展插件 `koishi-plugin-yokai-gemini`（`external/yokai-gemini`）**：
  - 独立承载 Gemini API 配置、模型目录分页拉取、SSE 流式聚合、`thoughtSignature` 续接、多模态图片编码与原生联网工具支持，通过 `ctx.yokai.registerModelProvider` 接入主插件。

---

## 2026-12-14

### 新增与改进
- **扩展事件防抖唤醒与消息合并（与 `@` 提及对齐）**：
  - 在 `ChannelEventInput` 与 `ExternalTriggerInput` 中新增可选 `debounce?: boolean` 与 `actor?: string`（未开启时保持原有即时唤醒兼容行为）。
  - 开启 `debounce: true` 的扩展事件唤醒共用频道 `roleplay.debounceMs` / `roleplay.maxDebounceMs` 防抖调度器：等待窗口内的连续事件、发起人（`actor`）追发的无 `@` 消息及 `@` 触发消息双向合并为单次模型调用，并在模型尚未进入发送提交阶段前支持与 `@` 一致的抢占重想。
- **补齐跨滑窗被引用消息（`quote`）上下文可见性**：
  - 当触发消息或 `<history>` 滑窗内消息引用了超出近期 50 条滑窗的早期消息时，按频道作用域从 `yokai_history` 回查完整记录（去重并限制单轮最多恢复 10 条），按时间正序注入 `ChannelHistory.quotedMessages` 并在提示词中渲染 `# 被引用的较早消息`（`<quoted>`），同时接入多模态优先选图窗口、参与者列表与消息引用校验。
  - 当被引用消息不在 `yokai_history` 中（如机器人入群或启动前的早期消息）而入站 `session.quote` / `<quote>` 携带了适配器已解码的元素内容时，复用标准入站元素解析管线（含已注册的 `ExtensionElement`、图片落盘、分享卡片与行内小表情）以 `direction: "quoted"` 补齐落库且不覆盖已有历史、不污染主时间线滑窗顺序，并在部分元数据缺失（无发送者或时间戳）时安全降级、保持 `quotedBot` 判定准确。

### 修复
- **出站 `@` 提及消息落库字段映射**：修复 `KoishiHistory.send` 记录包含 `<at user="..." />` 的出站消息时未将 `OutboundSegment` 的 `user` 映射为 `MentionPart` 的 `target` 导致发送后历史解码报错的问题。

---

## 2026-12-13

### 新增
- **原生识别 Satori 标准 `<face>` 行内小表情**：
  - 新增内置消息片段 `FacePart`（`{ type: "face", id, name? }`），`KoishiHistory` 入站解析时将 `<face id name>` 记录为行内语义片段并停止递归其兜底 `<img>`，不再下载落盘、不挤占多模态附图配额，也不会被当作可收藏的表情包或让旁听探头误判为发图。
  - `<message>` 内渲染为 `<face id="..." name="..." />`，历史摘要文本为 `[表情:名称]`；旁听探头把换人发送同一表情计为复读；`face` 加入内置标签，扩展元素不可占用。
  - 仅做入站语义识别，模型输出协议不要求也不支持手写 `<face>`。

### 改进
- **入站与出站贴图类型透传**：带 `sub-type="sticker"` 的入站图片（如 Milky 商城表情、动画表情）按 `kind="sticker"` 记录并继续走图片多模态附图链路；角色发出 `<sticker>` 时也在元素上附带 `subType="sticker"`，使下游适配器以动画表情子类型发送并保持平台历史去重签名一致。

---

## 2026-12-10

### 新增
- **声明式消息内自定义元素扩展（`registerElements`）**：
  - 在 `ctx.yokai` 与 `ExtensionRegistry` 中新增 `registerElements(elements, scope)`，支持外部扩展按平台与入站元素类型将平台专有消息段解析为结构化 `CustomPart` 落库（禁止占用内置 `<text>`、`<at>`、`<image>`、`<sticker>`、`<share>` 标签，严格校验 XML 标签与属性白名单并隔离开销/异常）。
  - 同时覆盖 `KoishiHistory` 实时入站消息（透传原生事件负载 `rawEvent`）与 `getMessageList` 历史同步，在 `<message>` 内渲染真实自定义 XML 子标签并在 User Prompt 注入 `<available-elements>` 说明。

---

## 2026-12-06

### 新增
- **通用插件扩展底座与 `ctx.yokai` Koishi 服务**：
  - 新增垂直模块 `src/extensions/`（`extension.ts`、`registry.ts`、`memory-registry.ts`）与 `YokaiKoishiService`，通过 Koishi Service `ctx.yokai` 向外部插件暴露 `registerTools`、`registerActions`、`registerContext`、`submitTrigger`、`onTurnCommitted`、`getCharacterPreset` 与 `generateWithCharacter`（子插件卸载时自动清理其注册项）。
  - **动态工具与多模态产出图预览**：`tool-loop.ts` 合并已注册扩展工具、注入真实 `ToolCallContext`（含按需读取本轮入站图片的 `readInboundImage`）、将扩展工具异常或参数错误收敛为 `ok: false` 软错误回执不中断当轮回复，并为工具返回的 `images` 分配 `gen_*` 引用、在支持视觉输入时自动追加 `<attachment ref="gen_x" source="tool" />` 多模态预览消息。
  - **声明式 `<actions>` 动作扩展**：在 `response.ts`、`parse-xml.ts`、`build-context.ts` 与 `execute.ts` 中新增 `CustomAction` 管线，支持外部插件声明新的 XML 动作标签、必填/可选属性与正文约束、动态 User Prompt 用法说明（保持 System Prompt 与 L0 协议静态不变）、提交前干跑校验（`validate`）与提交后按序执行（`execute`，支持 `outbound` 拟人停顿与 `spoke` 统计）。
  - **声明式频道事件扩展（`registerEvents` / `emitEvent`）**：支持外部插件声明自定义历史事件 XML 标签、属性与说明（禁止占用内置 `<message>` 与保留属性 `time`），并将上报的事件按时间戳穿插渲染至 `<history>` 时间线中，同时按需触发外部唤醒，并在 User Prompt 注入 `<available-events>` 说明。
  - **外部事件唤醒与回合提交订阅**：在 `channel-coordinator.ts` 新增带单频道队列上限的 `submitExternal` 通道（支持私聊首次自动建档绑定），并在回合正式提交后通过 `onTurnCommitted` 广播回合与工具调用摘要。

### 修复与改进
- **Koishi `Session` / `Bot` 副作用封装与生命周期边界加固**：
  - **私聊建档纳入数据库串行门控**：将私聊 `session.getChannel` 自动建档纳入 `databaseGate` 与 `Effect.uninterruptible` 保护，消除并发建档及锁外竞争。
  - **连接世代追踪修复断线期间在途历史拉取竞态**：在 `KoishiHistory` 中引入按账号单调递增的连接世代号（Epoch）替代单纯依赖静态 `bot.sid`，防止在途 `getMessageList` 跨断线重连写回陈旧同步状态而漏补齐离线消息。
  - **平台历史拉取与消息发送超时及卸载即刻释放**：为 `bot.getMessageList` 与 `bot.sendMessage` 补充超时保护、发送前频道匹配与在线状态校验、空消息 ID 校验，并在插件上下文 `dispose` 时立即中止挂起的底层平台调用。
  - **中间件消费拦截与纯度原语封装**：按是否接管消息回合划分中间件职责——命中角色回复/防抖合并/旁听探头的消息消费后直接终止中间件链（避免触发后续指令纠错提示或重复响应），仅旁观入库的普通消息立即放行 `next()`；统一使用 `Effect.sync` 与 `DateTime.nowAsDate` 封装会话构造、过滤与时钟读取副作用。
- **仓库级禁用非空断言与类型强转 Lint**：新增基于 TypeScript AST 的零依赖静态检查脚本 `scripts/lint.mjs`（`npm run lint`）及架构测试守护，全仓（`src/` 与 `test/`）禁止非空断言 `!` 与各类类型强转 `as T` / `<T>`（仅允许 `as const` 与 `satisfies`），并清零现存全部 32 处断言。
- **统一 Effect 类型化错误流并清理命令式抛错**：将存储层（频道、历史、媒体、表情包、笔记、调度）、角色预设加载、YAML 读取、日程时间计算、唤醒参数校验及模型 HTTP 客户端中的非必要 `new Error`、`throw` 与同步 `decodeUnknownSync` 清理收口，缩小 `Effect.try` / `Effect.tryPromise` 至最小外部调用边界，业务分支统一通过 `Effect.fail`、`Result` 与 `Schema.decodeUnknownEffect` 表达。
- **协作规则演进**：更新 `AGENTS.md` 为内部持续迭代阶段规范，补充 Effect 最小外部异常边界约定，并将写死的功能目录清单调整为支持语义子目录与新顶层模块的垂直切分及 DAG 单向依赖边界。

---

## 2026-12-05

### 改进
- **模型网关统一改为 SSE 流式读取再聚合与块间空闲超时**：
  - 将三家供应商网关统一迁移至原生 SSE 流式接口（Gemini `:streamGenerateContent?alt=sse`、DeepSeek Chat Completions `stream: true`、OpenAI Responses `stream: true`），在同回合 Fiber 内逐块接收并聚合完整响应、工具调用与推理签名上下文，消除长耗时联网/多模态推理期间连接长时间零字节挂起被代理中断的问题。
  - 将 `timeoutMs`（默认 `60000` 毫秒）语义调整为**首包及块间最大空闲超时**：每次收到响应头或新流式数据块即重置计时，允许持续活跃的多步服务端联网搜索与网页抓取顺利完成，同时在连接假死或流式截断时准确中止报错。

---

## 2026-11-28

### 新增
- **入站分享卡片与超链接解析**：将群友发送的 Milky 小程序（`milky:light-app`）、OneBot `json` / `share` / `xml` 卡片解析为发送者本人的入站消息片段（`<share>`），自动提取来源、标题、摘要与安全 `http(s)` 链接，并保留 `<a href>` 超链接目标地址，支持引用与旁听探头同卡片复读检测。
- **模型原生联网搜索与网页读取**：新增 `roleplay.webAccess` 配置开关（默认开启，仅作用于对话回合），为三大供应商接入官方服务端内置联网与读网页工具：
  - **DeepSeek**：注入 `deepseek_web_search` 与 `deepseek_read_url`；
  - **OpenAI Responses**：注入 `web_search` 并支持 `web_search_call` 多轮续接；
  - **Gemini**：注入 `googleSearch` 与 `urlContext`，配合 `includeServerSideToolInvocations` 及扁平化工具参数 Schema 支持与本地函数调用混合路由。
- **工具调用调试诊断**：开启 `debug` 模式时输出客户端工具循环（轮次、调用 ID、耗时、参数校验失败与抢占原因）以及三家模型服务端联网调用（URL 抓取状态、搜索词、参考来源等）的详细日志。

### 改进
- **闲聊短气泡分句与表情包反定式引导**：完善输出协议、上下文自检提示与默认角色「小追求」预设示例，引导模型按真人非正式打字习惯拆分短 `<message>` 气泡、按需克制使用 `quote`（同轮多气泡仅首条可带引用），并消除「表情包 + 一段完整长句」的机械两连发套路。
- **多气泡拟人化发送间隔**：同一轮连续发送多条消息或表情包时，首条立即发出，后续气泡按内容字数或选图耗时插入带轻微随机抖动的打字停顿，消除瞬时刷屏感。
- **跳过机器人自身历史旧图附带**：多模态选图窗口跳过发送者为机器人自身的历史图片，避免跨实例同步或早期自发贴图重复占用视觉附件配额。

---

## 2026-11-21

### 改进
- **短期唤醒（`next-reply`）过期回收**：为 `message_from_user` 与 `silence` 触发器统一设置 3 分钟（180 秒）有效期上限，避免跨时段陈旧触发条件残留或被持续闲聊无限续期。

### 修复
- **初始模型未选定启动兼容**：`models.default` 默认留空而非硬编码特定供应商；未选择模型时插件保持存活并拉取可选模型列表，待用户在控制台选定模型后自动重载进入运行态。

---

## 2026-11-20

### 新增
- **内置默认角色预设自动落盘**：随包附带默认角色「小追求」预设模板（`default.yml`），首次启动自动写入 `data/yokai/characters/` 且不覆盖用户后续修改。
- **XML 协议解析打回重写机制**：模型最终回复未通过 `<response>` XML 校验时，自动附带 `<protocol-receipt>` 错误说明打回重写（最多重试 2 次），且不向聊天历史泄露诊断信息。
- **响应式 `debug` 开关**：支持在控制台动态切换调试日志输出与 `data/yokai/logs` 模型调用落盘记录。

### 改进
- **群聊探头非线性激活曲线**：旁听探头改用 Hill S 型非线性激活函数与概率采样，抑制零星冷清发言并平滑控制热闹群聊的插话上限。
- **精简响应 XML 结构**：允许省略无变化的 `<status>`，并将 `<next-reply />` 移至 `<response>` 末尾。
- **控制台预设映射表格**：`characters.presets` 配置项启用 `table` 角色展示，优化控制台编辑体验。
- **日志与领域错误可读性**：为领域 Tagged Error 暴露可读错误描述，合并回合级调试日志并去重异常输出。

---

## 2026-11-19

### 新增
- **启动与断线重连历史补齐**：机器人在启动及重连上线时，自动通过平台接口拉取并补齐离线期间错过的近期频道消息（仅入库供上下文参考，不对旧消息补发回复）。
- **群聊触发门控与单频道防抖协调器**：支持按 `@`、引用、包含角色名、角色名前缀配置群聊触发规则；引入单频道防抖合并窗口，并在目标说话人追发新消息时自动抢占中断尚未发出的思考回合。
- **群聊潜水主动探头（Ambient Probe）**：根据活跃人数切换、发图与复读接龙累积群聊热度，触发旁听回合；若角色选择继续潜水则按指数退避延长冷却时间。

### 改进
- **短期唤醒目标校验**：完善 `next-reply` 提示词指引，严格校验目标参与者 ID（拒绝填写昵称或机器人自身 ID）。

---

## 2026-11-17

### 新增
- **角色自主表情包管理**：支持角色在对话中收藏聊天图片为表情包（`sticker-save`）、更新描述（`sticker-update`）、删除（`sticker-delete`）及发送表情包（`sticker`），单角色上限 40 张并跨频道互通。

### 修复与维护
- 图片下载失败调试日志补充具体 HTTP 状态码。
- 补充 `test` 目录独立 TypeScript 配置与 README 使用文档。

---

## 2026-11-16

### 新增
- **原生 Gemini 供应商支持**：接入 Google Gemini `generateContent` 原生接口、模型列表分页发现、`thinkingLevel` 与安全过滤配置。
- **多模态图片理解与 `@` 提及**：支持模型原生图片输入与视觉能力自动探测，按窗口预算附带聊天图片，并支持角色在群聊消息中内联 `<at />` 提及群友。
- **日常作息开关**：新增 `roleplay.routineEnabled` 控制角色日常时间表的启动生成与对话日程调整动作。
- **DeepSeek 与 OpenAI 参数完善**：支持 DeepSeek 思考强度、最大输出 Token 与停止序列配置；OpenAI 统一迁移至无状态 `Responses API`（含加密推理上下文续接与生成控制项）。

### 修复
- 响应式更新供应商密钥或地址时自动刷新控制台可选模型下拉列表。
- 保留平台消息发送失败时的状态码与错误诊断摘要。

---

## 2026-11-10

### 重构
- 完成 Koishi 插件化架构重构，确立基于 `Effect` 的无全局状态运行时、单向功能模块边界（`characters`、`channels`、`dialogue`、`notebook`、`scheduling`、`models`）与仓库协作规范。
