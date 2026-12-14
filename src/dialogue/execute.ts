import { DateTime, Effect, Layer, Option, Random, Schema } from "effect"
import { InvalidReply } from "./invalid-reply"
import { channelIdOf, type Channel, type ChannelKey } from "../channels/channel"
import type { Message } from "../channels/message"
import { type ChannelTrigger, type GroupTriggerConfig } from "./trigger"
import { matchesGroupTrigger, triggerTargetFromHistory } from "./match-trigger"
import { ChannelExecutionError, ChannelRoleplay } from "./dialogue"
import { ChannelPlatform, type ChannelHistory } from "../channels/messaging"
import { ChannelMediaStore } from "../channels/media"
import { ChannelNotFound, ChannelStore } from "../channels/store"
import { CharacterCatalog } from "../characters/catalog"
import type { CharacterPreset } from "../characters/preset"
import { CharacterRoutines } from "../characters/routines"
import { CharacterRoutineError } from "../characters/routine"
import { MaxCharacterStickers, type StickerId, type StickerInput } from "../characters/sticker"
import { CharacterStickers } from "../characters/sticker-store"
import { ChannelTriggers } from "./next-reply/triggers"
import { executeRoutineAction } from "../characters/execute-routine-actions"
import type { ImageMimeType } from "../media/image"
import { ModelGateway } from "../models/gateway"
import { NotebookStore } from "../notebook/store"
import { Scheduler } from "../scheduling/scheduler"
import { WakeUpReplyPayload } from "./tools/wake-up-payload"
import { initializeChannel, validateChannelPresets } from "../channels/initialize"
import { buildChannelContext } from "./context/build-context"
import { executeNoteAction, loadRecentNotes } from "../notebook/execute-actions"
import { generateChannelResponse } from "./tool-loop"
import { countAvailableImages, loadImageAttachments } from "./context/attachments"
import type { MessageAction, StickerDelivery } from "../channels/message-action"
import type { ActionExecutionContext, ExtensionAction, InboundImage, ParsedCustomAction } from "../extensions/extension"
import { ExtensionError, ExtensionRegistry } from "../extensions/registry"
import type { NoteAction } from "../notebook/note"
import type { RoutineAction } from "../characters/routine"

// 定时与短期唤醒只针对已绑定角色的频道；绑定缺失说明频道数据已被移除。
const bound = (channels: ChannelStore["Service"], key: ChannelKey) =>
  channels.find(key).pipe(
    Effect.flatMap((channel) =>
      channel === undefined ? Effect.fail(new ChannelNotFound({ channelId: channelIdOf(key) })) : Effect.succeed(channel),
    ),
  )

interface WorkingSticker {
  readonly summary: string
  readonly sha256: string
  readonly pendingAsset?: {
    readonly mimeType: ImageMimeType
    readonly bytes: Uint8Array
  }
}

type Execution =
  | { readonly type: "message"; readonly action: MessageAction }
  | { readonly type: "sticker"; readonly delivery: StickerDelivery }
  | { readonly type: "sticker-save"; readonly input: StickerInput }
  | { readonly type: "sticker-update"; readonly stickerId: StickerId; readonly summary: string }
  | { readonly type: "sticker-delete"; readonly stickerId: StickerId }
  | { readonly type: "note-add"; readonly action: NoteAction }
  | { readonly type: "routine"; readonly action: RoutineAction }
  | { readonly type: "custom"; readonly action: ParsedCustomAction; readonly spec: ExtensionAction }

// 同一轮连发多条气泡时，按下一条内容的打字或选图耗时计算拟人化停顿（首条外发动作不等待）。
export const outboundPacingMs = (
  action: MessageAction | StickerDelivery | { readonly type: "custom" },
  jitter: number,
): number => {
  const clamped = Math.min(1, Math.max(0, jitter))
  const scale = 0.85 + clamped * 0.3
  if (action.type === "sticker" || action.type === "custom") {
    return Math.round(600 * scale)
  }
  const units = action.parts.reduce((sum, part) => sum + (part.type === "text" ? [...part.text].length : 2), 0)
  const base = Math.min(2200, Math.max(420, 340 + units * 85))
  return Math.round(base * scale)
}

export const ChannelRoleplayLive = (
  timezone: string,
  routines: CharacterRoutines["Service"] | undefined,
  groupTriggers?: GroupTriggerConfig,
  webAccess: boolean = false,
) =>
  Layer.effect(
    ChannelRoleplay,
    Effect.gen(function* () {
      const channels = yield* ChannelStore
      const characters = yield* CharacterCatalog
      const stickers = yield* CharacterStickers
      const media = yield* ChannelMediaStore
      const triggers = yield* ChannelTriggers
      const notebook = yield* NotebookStore
      const platform = yield* ChannelPlatform
      const model = yield* ModelGateway
      const scheduler = yield* Scheduler
      const extensions = yield* Effect.serviceOption(ExtensionRegistry)
      yield* validateChannelPresets

      const execute = Effect.fn("ChannelRoleplay.execute")(function* (
        channel: Channel,
        trigger: ChannelTrigger,
        options?: {
          readonly preloaded?: { readonly preset: CharacterPreset; readonly history: ChannelHistory }
          readonly tryEnterCommit?: Effect.Effect<boolean>
        },
      ) {
        const preset = options?.preloaded ? options.preloaded.preset : yield* characters.get(channel.presetId)
        const currentStickers = yield* stickers.list(channel.presetId)
        const history = options?.preloaded
          ? options.preloaded.history
          : yield* platform.history(
              channel,
              trigger.type === "message"
                ? {
                    beforeMessageId: trigger.messages[0].id,
                    incomingIds: trigger.messages.map((message) => message.id),
                    limit: 50,
                  }
                : { beforeTime: trigger.time, limit: 50 },
            )
        const knownStickerHashes = new Set(currentStickers.map((item) => item.sha256))
        // 主模型不支持图片时不读取媒体，所有未识别为已有表情包的图片在上下文中标记为 attached="false"。
        const attachments = model.capabilities.imageInput
          ? yield* loadImageAttachments(media, history, trigger, knownStickerHashes)
          : []
        const notes = yield* loadRecentNotes(channel.id).pipe(Effect.provideService(NotebookStore, notebook))
        const routine = routines === undefined ? undefined : yield* routines.get(channel.presetId)
        const channelKey: ChannelKey = { platform: channel.platform, channelId: channel.channelId }
        const extensionTools = Option.isSome(extensions)
          ? yield* extensions.value.listTools(channel.presetId)
          : []
        const customActions = Option.isSome(extensions)
          ? yield* extensions.value.listActions(channel.presetId)
          : []
        const customEvents = Option.isSome(extensions)
          ? yield* extensions.value.listEvents(channel.presetId)
          : []
        const customElements = Option.isSome(extensions)
          ? yield* extensions.value.listElements(channel.presetId)
          : []
        const extraContext = Option.isSome(extensions)
          ? yield* extensions.value.collectContext({
              characterId: channel.presetId,
              channel: channelKey,
              direct: history.direct,
            })
          : []
        const now = yield* DateTime.nowAsDate
        const eventUpperTime =
          trigger.type === "message"
            ? Math.max(...trigger.messages.map((message) => message.time), now.getTime())
            : trigger.time
        const eventLowerTime = history.messages[0]?.time
        const channelEvents =
          Option.isSome(extensions) && customEvents.length > 0
            ? yield* extensions.value.listChannelEvents(channelKey, channel.presetId, {
                ...(eventLowerTime === undefined ? {} : { sinceTime: eventLowerTime }),
                untilTime: eventUpperTime,
              })
            : []
        const context = yield* Effect.try({
          try: () =>
            buildChannelContext({
              channel,
              preset,
              stickers: currentStickers,
              history,
              notes,
              trigger,
              timezone,
              routine,
              now: now.getTime(),
              attachments,
              ...(webAccess ? { webAccess: true } : {}),
              ...(customActions.length > 0 ? { customActions } : {}),
              ...(customEvents.length > 0 ? { customEvents } : {}),
              ...(customElements.length > 0 ? { customElements } : {}),
              ...(channelEvents.length > 0 ? { channelEvents } : {}),
              ...(extraContext.length > 0 ? { extraContext } : {}),
            }),
          catch: (error) => new InvalidReply({ reason: error instanceof Error ? error.message : "角色上下文组装失败" }),
        })
        const promptChars = context.messages.reduce(
          (sum, message) =>
            sum +
            (typeof message.content === "string"
              ? message.content.length
              : message.content.reduce((count, part) => count + (part.type === "text" ? part.text.length : 0), 0)),
          0,
        )
        const availableImages = model.capabilities.imageInput
          ? countAvailableImages(history, trigger, knownStickerHashes)
          : 0
        const imageSummary = !model.capabilities.imageInput
          ? "不支持"
          : availableImages > attachments.length
            ? `${attachments.length}/${availableImages}张`
            : `${attachments.length}张`
        const triggerSummary =
          trigger.type === "message"
            ? `批次=${trigger.messages.length}条${trigger.reason ? `，原因=${trigger.reason}` : ""}`
            : trigger.type === "schedule"
              ? `提醒=${trigger.text}`
              : `原因=${trigger.reason}`
        const quotedCount = history.quotedMessages?.length ?? 0
        const historySummary =
          quotedCount > 0
            ? `${history.messages.length}条(+引用${quotedCount}条)/${history.participants.length}人`
            : `${history.messages.length}条/${history.participants.length}人`
        yield* Effect.logDebug(
          `回合开始（角色=${channel.presetId}，${triggerSummary}，历史=${historySummary}，图片=${imageSummary}，表情包=${currentStickers.length}张，笔记=${notes.length}条，联网=${webAccess ? "开启" : "关闭"}，提示词=${promptChars}字符）`,
        )
        const output = yield* generateChannelResponse(
          channel,
          context,
          notes.flatMap((note) => [note.id, ...note.relations.map((relation) => relation.note.id)]),
          timezone,
          options?.tryEnterCommit,
          webAccess,
          {
            extensionTools,
            customActions,
            toolContext: {
              characterId: channel.presetId,
              channel: channelKey,
              direct: history.direct,
              triggerType: trigger.type,
              attachments,
            },
          },
        ).pipe(
          Effect.provideService(ModelGateway, model),
          Effect.provideService(NotebookStore, notebook),
          Effect.provideService(Scheduler, scheduler),
        )
        if (output === undefined) {
          yield* Effect.logDebug("本轮思考已被后续新消息抢占，放弃继续生成")
          return { actionsExecuted: 0, spoke: false }
        }
        yield* Effect.logDebug(`模型最终输出：\n${output.text}`)
        const response = output.response
        const messageIds = new Set<string>([
          ...(history.quotedMessages ?? []).map((message) => message.id),
          ...history.messages.map((message) => message.id),
          ...(trigger.type === "message" ? trigger.messages.map((message) => message.id) : []),
        ])
        const participantIds = new Set<string>(history.participants.map((participant) => participant.id))
        const noteIds = new Set(output.noteIds)
        const attachmentsByRef = new Map<string, InboundImage>([
          ...attachments.map((item): readonly [string, InboundImage] => [item.ref, item]),
          ...output.generatedAttachments.map((item): readonly [string, InboundImage] => [item.ref, item]),
        ])
        const customActionsByName = new Map(customActions.map((item) => [item.name, item]))
        const actionContext: ActionExecutionContext = {
          characterId: channel.presetId,
          channel: channelKey,
          direct: history.direct,
          messageIds,
          participantIds,
          readAttachment: (ref) => attachmentsByRef.get(ref),
        }
        const workingStickers = new Map<StickerId, WorkingSticker>(
          currentStickers.map((item) => [item.id, { summary: item.summary, sha256: item.sha256 }]),
        )
        for (const nextReply of response.nextReplies) {
          if (
            nextReply.userId !== "all" &&
            (nextReply.userId === history.bot.id || !participantIds.has(nextReply.userId))
          ) {
            return yield* Effect.fail(new InvalidReply({ reason: "短期唤醒目标用户不在当前上下文中" }))
          }
        }
        const executions: Execution[] = []
        // 先完整校验并按顺序推演工作集，再执行任何外部动作；失败不会发出半截消息。
        for (const action of response.actions) {
          if (action.type === "message") {
            for (const part of action.parts) {
              if (part.type !== "at") continue
              if (history.direct) return yield* Effect.fail(new InvalidReply({ reason: "私聊不能使用 @ 提及" }))
              if (part.user === history.bot.id || !participantIds.has(part.user)) {
                return yield* Effect.fail(new InvalidReply({ reason: "消息提及不在当前上下文中" }))
              }
            }
            if (action.quote !== undefined && !messageIds.has(action.quote)) {
              return yield* Effect.fail(new InvalidReply({ reason: "消息引用不在当前上下文中" }))
            }
            executions.push({ type: "message", action })
            continue
          }
          if (action.type === "sticker-delete") {
            if (!workingStickers.has(action.stickerId)) {
              return yield* Effect.fail(new InvalidReply({ reason: `角色没有名为 ${action.stickerId} 的表情包` }))
            }
            workingStickers.delete(action.stickerId)
            executions.push({ type: "sticker-delete", stickerId: action.stickerId })
            continue
          }
          if (action.type === "sticker-save") {
            const attachment = attachmentsByRef.get(action.ref)
            if (attachment === undefined) {
              return yield* Effect.fail(
                new InvalidReply({ reason: `表情包收藏引用的图片 ${action.ref} 不在当前附带画面中` }),
              )
            }
            if (workingStickers.has(action.stickerId)) {
              return yield* Effect.fail(new InvalidReply({ reason: `表情包 ID ${action.stickerId} 已存在` }))
            }
            if ([...workingStickers.values()].some((item) => item.sha256 === attachment.sha256)) {
              return yield* Effect.fail(new InvalidReply({ reason: "该图片已在角色表情包中" }))
            }
            if (workingStickers.size >= MaxCharacterStickers) {
              return yield* Effect.fail(
                new InvalidReply({ reason: `角色表情包数量已达上限 ${MaxCharacterStickers}` }),
              )
            }
            workingStickers.set(action.stickerId, {
              summary: action.summary,
              sha256: attachment.sha256,
              pendingAsset: { mimeType: attachment.mimeType, bytes: attachment.bytes },
            })
            executions.push({
              type: "sticker-save",
              input: {
                characterId: channel.presetId,
                id: action.stickerId,
                summary: action.summary,
                sha256: attachment.sha256,
                mimeType: attachment.mimeType,
                bytes: attachment.bytes,
              },
            })
            continue
          }
          if (action.type === "sticker-update") {
            const existing = workingStickers.get(action.stickerId)
            if (existing === undefined) {
              return yield* Effect.fail(new InvalidReply({ reason: `角色没有名为 ${action.stickerId} 的表情包` }))
            }
            workingStickers.set(action.stickerId, { ...existing, summary: action.summary })
            executions.push({ type: "sticker-update", stickerId: action.stickerId, summary: action.summary })
            continue
          }
          if (action.type === "sticker") {
            const current = workingStickers.get(action.stickerId)
            if (current === undefined) {
              return yield* Effect.fail(new InvalidReply({ reason: `角色没有名为 ${action.stickerId} 的表情包` }))
            }
            if (action.quote !== undefined && !messageIds.has(action.quote)) {
              return yield* Effect.fail(new InvalidReply({ reason: "消息引用不在当前上下文中" }))
            }
            const asset =
              current.pendingAsset !== undefined
                ? current.pendingAsset
                : yield* stickers.load(channel.presetId, action.stickerId)
            executions.push({
              type: "sticker",
              delivery: {
                type: "sticker",
                stickerId: action.stickerId,
                summary: current.summary,
                sha256: current.sha256,
                mimeType: asset.mimeType,
                byteLength: asset.bytes.byteLength,
                bytes: asset.bytes,
                ...(action.quote === undefined ? {} : { quote: action.quote }),
              },
            })
            continue
          }
          if (action.type === "custom") {
            const spec = customActionsByName.get(action.name)
            if (spec === undefined) {
              return yield* Effect.fail(new InvalidReply({ reason: `未注册的扩展动作 <${action.name}>` }))
            }
            if (spec.validate !== undefined) {
              const reason = spec.validate(action, actionContext)
              if (reason !== undefined && reason.trim() !== "") {
                return yield* Effect.fail(new InvalidReply({ reason }))
              }
            }
            executions.push({ type: "custom", action, spec })
            continue
          }
          if (action.type === "note-add" && action.links?.some((link) => !noteIds.has(link.noteId))) {
            return yield* Effect.fail(new InvalidReply({ reason: "笔记引用不在当前上下文中" }))
          }
          executions.push(
            action.type === "note-add"
              ? { type: "note-add", action }
              : { type: "routine", action },
          )
        }
        if (options?.tryEnterCommit !== undefined) {
          const allowed = yield* options.tryEnterCommit
          if (!allowed) {
            yield* Effect.logDebug("本轮思考已被后续新消息抢占，放弃提交")
            return { actionsExecuted: 0, spoke: false }
          }
        }
        yield* triggers.clear(channel)
        let completedActions = 0
        let spoke = false
        for (const execution of executions) {
          if (
            (execution.type === "message" ||
              execution.type === "sticker" ||
              (execution.type === "custom" && execution.spec.outbound === true)) &&
            spoke
          ) {
            const delayMs = outboundPacingMs(
              execution.type === "message"
                ? execution.action
                : execution.type === "sticker"
                  ? execution.delivery
                  : { type: "custom" },
              yield* Random.next,
            )
            yield* Effect.sleep(`${delayMs} millis`)
          }
          let actionEffect: Effect.Effect<void, ChannelExecutionError["cause"]>
          switch (execution.type) {
            case "message":
              spoke = true
              actionEffect = platform.send(channel, execution.action)
              break
            case "sticker":
              spoke = true
              actionEffect = platform.send(channel, execution.delivery)
              break
            case "sticker-save":
              actionEffect = stickers.save(execution.input).pipe(
                Effect.tap(() => Effect.logDebug(`已收藏表情包 [${execution.input.id}]`)),
                Effect.map(() => void 0),
              )
              break
            case "sticker-update":
              actionEffect = stickers.update(channel.presetId, execution.stickerId, execution.summary).pipe(
                Effect.tap(() => Effect.logDebug(`已更新表情包 [${execution.stickerId}]`)),
                Effect.map(() => void 0),
              )
              break
            case "sticker-delete":
              actionEffect = stickers.remove(channel.presetId, execution.stickerId).pipe(
                Effect.tap(() => Effect.logDebug(`已删除表情包 [${execution.stickerId}]`)),
              )
              break
            case "note-add":
              actionEffect = executeNoteAction(channel.id, execution.action).pipe(
                Effect.provideService(NotebookStore, notebook),
                Effect.tap((note) => Effect.logDebug(`已新增笔记 #${note.id}`)),
                Effect.map(() => void 0),
              )
              break
            case "routine":
              actionEffect =
                routines === undefined
                  ? Effect.fail(new CharacterRoutineError({ reason: "日程功能未开启，无法执行 routine 动作" }))
                  : executeRoutineAction(channel.presetId, execution.action).pipe(
                      Effect.provideService(CharacterRoutines, routines),
                      Effect.tap(() =>
                        Effect.logDebug(
                          `已更新角色 ${channel.presetId} 日程（${execution.action.start}-${execution.action.end}）`,
                        ),
                      ),
                    )
              break
            case "custom":
              if (execution.spec.outbound === true) spoke = true
              actionEffect = Effect.tryPromise({
                try: () => Promise.resolve(execution.spec.execute(execution.action, actionContext)),
                catch: (error) =>
                  new ExtensionError({
                    operation: "action",
                    name: execution.action.name,
                    detail: error instanceof Error ? error.message : String(error),
                  }),
              }).pipe(
                // 扩展动作执行失败（如外部权限不足或接口异常）只记后台警告，不中断当轮后续消息发送与状态保存。
                Effect.catch((error) => Effect.logWarning(`${error.message}，已跳过该扩展动作并继续执行后续动作`)),
              )
              break
          }
          yield* actionEffect.pipe(
            Effect.mapError((cause) => new ChannelExecutionError({ stage: "actions", completedActions, cause })),
          )
          completedActions++
        }
        if (Object.keys(response.status).length > 0) {
          yield* channels
            .setState(channel, { ...channel.state, ...response.status })
            .pipe(Effect.mapError((cause) => new ChannelExecutionError({ stage: "state", completedActions, cause })))
        }
        if (response.nextReplies.length > 0) {
          yield* triggers.register(channel, response.nextReplies, (yield* DateTime.nowAsDate).getTime())
        }
        if (Option.isSome(extensions)) {
          yield* extensions.value.emitTurnCommitted({
            characterId: channel.presetId,
            channel: channelKey,
            direct: history.direct,
            triggerType: trigger.type,
            actionsExecuted: completedActions,
            spoke,
            toolCalls: output.toolCalls,
          })
        }
        return { actionsExecuted: completedActions, spoke }
      })

      return ChannelRoleplay.of({
        reply: ({ key, presetId, incoming, observed, tryEnterCommit }) =>
          Effect.gen(function* () {
            const messages: readonly [Message, ...Message[]] = "id" in incoming ? [incoming] : incoming
            const channel = yield* initializeChannel(key, presetId).pipe(
              Effect.provideService(ChannelStore, channels),
              Effect.provideService(CharacterCatalog, characters),
            )
            const preset = yield* characters.get(channel.presetId)
            const history = yield* platform.history(channel, {
              beforeMessageId: messages[0].id,
              incomingIds: messages.map((message) => message.id),
              limit: 50,
            })
            let reason = observed?.reason
            if (observed === undefined) {
              const now = yield* DateTime.nowAsDate
              for (const message of messages) {
                const matched = yield* triggers.observeAndMatch(channel, message, now.getTime())
                if (matched !== undefined && reason === undefined) reason = matched
              }
              if (reason !== undefined) yield* Effect.logDebug(`消息命中短期唤醒条件：${reason}`)
              if (
                groupTriggers !== undefined &&
                !history.direct &&
                reason === undefined &&
                !messages.some((message) =>
                  matchesGroupTrigger(groupTriggers, message, triggerTargetFromHistory(message, history), preset.character),
                )
              ) {
                yield* Effect.logDebug("群聊消息未命中触发条件，跳过本轮")
                return { actionsExecuted: 0, spoke: false }
              }
            }
            return yield* execute(
              channel,
              {
                type: "message",
                messages,
                ...(reason === undefined ? {} : { reason }),
              },
              {
                preloaded: { preset, history },
                ...(tryEnterCommit === undefined ? {} : { tryEnterCommit }),
              },
            )
          }),
        scheduled: (task) =>
          Effect.gen(function* () {
            const payload = yield* Schema.decodeUnknownEffect(WakeUpReplyPayload, { onExcessProperty: "error" })(
              task.payload,
            ).pipe(Effect.mapError(() => new InvalidReply({ reason: "该任务不是有效的主动唤醒任务" })))
            return yield* scheduler
              .run(
                task,
                (run) =>
                  Effect.gen(function* () {
                    const channel = yield* bound(channels, payload)
                    const now = yield* DateTime.nowAsDate
                    return yield* execute(channel, { type: "schedule", run, text: payload.text, time: now.getTime() })
                  }),
                (error) =>
                  error._tag === "ChannelExecutionError"
                    ? { stage: error.stage, completedActions: error.completedActions }
                    : {},
              )
              .pipe(
                Effect.map((result) =>
                  result === undefined ? undefined : { runId: result.runId, ...result.result },
                ),
              )
          }),
        proactive: (trigger, options) =>
          Effect.gen(function* () {
            const channel = yield* bound(channels, trigger.channel)
            return yield* execute(
              channel,
              { type: "next-reply", reason: trigger.reason, time: trigger.time },
              options?.tryEnterCommit === undefined ? undefined : { tryEnterCommit: options.tryEnterCommit },
            )
          }),
        ambient: (trigger, options) =>
          Effect.gen(function* () {
            const channel = yield* bound(channels, trigger.channel)
            return yield* execute(
              channel,
              { type: "ambient", reason: trigger.reason, time: trigger.time },
              options?.tryEnterCommit === undefined ? undefined : { tryEnterCommit: options.tryEnterCommit },
            )
          }),
        external: (trigger, options) =>
          Effect.gen(function* () {
            const channel =
              trigger.autoBind === true && trigger.presetId !== undefined
                ? yield* initializeChannel(trigger.channel, trigger.presetId).pipe(
                    Effect.provideService(ChannelStore, channels),
                    Effect.provideService(CharacterCatalog, characters),
                  )
                : yield* bound(channels, trigger.channel)
            return yield* execute(
              channel,
              {
                type: "external",
                reason: trigger.reason,
                ...(trigger.source === undefined ? {} : { source: trigger.source }),
                time: trigger.time,
              },
              options?.tryEnterCommit === undefined ? undefined : { tryEnterCommit: options.tryEnterCommit },
            )
          }),
      })
    }),
  )
