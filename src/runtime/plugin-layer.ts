import { join } from "node:path"
import {
  Cause,
  DateTime,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Ref,
  Schema,
  Semaphore,
} from "effect"
import { Universal, type Context, type Session } from "koishi"
import type { Config } from "../config/schema"
import type { ConfigurationError } from "../config/error"
import { resolveConfig, resolveModel } from "../config/resolve"
import { ChannelRoleplay, type ChannelReplyError } from "../dialogue/dialogue"
import { ChannelRoleplayLive } from "../dialogue/execute"
import { makeChannelCoordinator } from "../dialogue/channel-coordinator"
import { matchGroupTriggerRule } from "../dialogue/match-trigger"
import { AmbientTriggers } from "../dialogue/ambient/probe"
import { AmbientTriggersLive } from "../dialogue/ambient/track-probe"
import { ChannelStore, ChannelStoreError } from "../channels/store"
import { ChannelMediaStore } from "../channels/media"
import { channelMediaStoreFile } from "../channels/file-media"
import type { KoishiHistoryError } from "../channels/history"
import { messageText, ParticipantId } from "../channels/message"
import { CharacterCatalog } from "../characters/catalog"
import { CharacterRoutinesLive } from "../characters/generated-routines"
import { CharacterRoutines } from "../characters/routines"
import { stickerStoreLayer } from "../characters/koishi-sticker-store"
import { ChannelTriggers } from "../dialogue/next-reply/triggers"
import { ChannelTriggersLive } from "../dialogue/next-reply/track-triggers"
import { ModelGatewayRecorded } from "../models/records/recorded-gateway"
import { WakeUpReplyPayload } from "../dialogue/tools/wake-up-payload"
import { runDueSchedules } from "../scheduling/runner"
import { InvalidReply } from "../dialogue/invalid-reply"
import { channelIdOf } from "../channels/channel"
import { type ScheduleTask } from "../scheduling/schedule"
import { CharacterCatalogLocal } from "../characters/file-catalog"
import { databaseLayer } from "./database"
import { createKoishiHistory, keyOf } from "../channels/koishi-history"
import { loggerLayer } from "./logger"
import { ModelHttpKoishi } from "../models/http/koishi-client"
import { makeImageSupport, watchModelSchema } from "./model-schema"
import { ModelGatewayDeepSeek } from "../models/deepseek/gateway"
import { ModelGatewayOpenAI } from "../models/openai/gateway"
import { ModelGatewayGemini } from "../models/gemini/gateway"
import { ModelGateway } from "../models/gateway"
import { ModelTraceStoreFile } from "../models/records/file-store"
import { ExtensionRegistry } from "../extensions/registry"
import { makeExtensionRegistry } from "../extensions/memory-registry"
import { YokaiKoishiService } from "./yokai-service"

const report = (cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(Cause.pretty(cause))

export const pluginLayer = (ctx: Context, raw: Config) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const config = yield* resolveConfig(raw, ctx.baseDir)
      const http = ModelHttpKoishi(ctx.http)
      const imageSupport = yield* makeImageSupport()
      // 模型列表是控制台输入选项，失败只影响可选项，不阻断插件启动。
      yield* watchModelSchema(ctx, raw.models, imageSupport).pipe(Effect.provide(http))
      // 未选择模型时保持插件存活以拉取可选模型列表，待选定模型后再自动重载进入运行态。
      if (!raw.models.default?.trim()) {
        yield* Effect.logWarning(
          "尚未选择当前模型（models.default），请先在配置中选择模型；填入任一供应商 API 密钥后会自动获取可选列表",
        )
        yield* Effect.acquireRelease(
          Effect.sync(() => ctx.accept(["models"], (updated: Config) => Boolean(updated.models.default?.trim()))),
          (dispose) => Effect.sync(dispose),
        )
        return
      }
      const databaseGate = yield* Semaphore.make(1)
      const base = yield* Layer.build(
        Layer.mergeAll(
          databaseLayer(ctx.database, databaseGate.withPermit),
          stickerStoreLayer(ctx.database, databaseGate.withPermit, join(config.dataDirectory, "stickers")),
          ModelTraceStoreFile(join(config.dataDirectory, "logs")),
        ),
      )
      const catalog = () => CharacterCatalogLocal(config.directory, config.presets)
      const modelLayer = Effect.gen(function* () {
        const selected = yield* resolveModel(raw.models)
        const imageInput = (yield* Ref.get(imageSupport)).get(`${selected.provider}/${selected.model}`) ?? true
        const capabilities = { imageInput }
        const providerGateway = (
          selected.provider === "deepseek"
            ? ModelGatewayDeepSeek(selected, capabilities)
            : selected.provider === "gemini"
              ? ModelGatewayGemini(selected, capabilities)
              : ModelGatewayOpenAI(selected, capabilities)
        ).pipe(Layer.provide(http))
        return raw.debug === true
          ? ModelGatewayRecorded(selected.model).pipe(Layer.provide(providerGateway))
          : providerGateway
      })
      const channels = yield* ChannelStore.pipe(Effect.provideContext(base))
      const presets = yield* Effect.gen(function* () {
        const characters = yield* CharacterCatalog
        const ids = yield* channels.listPresetIds()
        return yield* Effect.forEach(
          [config.characterId, ...ids.filter((id) => id !== config.characterId)],
          characters.get,
        )
      }).pipe(Effect.provide(catalog()))
      const media = channelMediaStoreFile(ctx.http, join(config.dataDirectory, "media"), ctx.baseDir)
      const routines = config.routineEnabled
        ? yield* CharacterRoutines.pipe(
            Effect.provideContext(
              yield* Layer.build(
                CharacterRoutinesLive(presets, config.timezone).pipe(Layer.provide(yield* modelLayer)),
              ).pipe(Effect.provideContext(base)),
            ),
          )
        : undefined
      const triggers = yield* Layer.build(ChannelTriggersLive)
      const triggerService = yield* ChannelTriggers.pipe(Effect.provideContext(triggers))
      const ambientLayer = yield* Layer.build(AmbientTriggersLive(config.ambient))
      const ambientService = yield* AmbientTriggers.pipe(Effect.provideContext(ambientLayer))
      const extensionRegistry = makeExtensionRegistry()
      const extensionLayer = Layer.succeed(ExtensionRegistry, extensionRegistry)
      const history = yield* createKoishiHistory(ctx, databaseGate.withPermit, media, (element, parseCtx) =>
        extensionRegistry.parseElement(element, parseCtx),
      )
      const run = yield* FiberSet.makeRuntime()

      // 每轮创建当前模型与角色目录快照，文件预设每轮重新读取。
      const execute = <A>(
        session: Session,
        runTurn: (service: ChannelRoleplay["Service"]) => Effect.Effect<A, ChannelReplyError>,
      ) =>
        Effect.gen(function* () {
          const model = yield* modelLayer
          const roleplay = ChannelRoleplayLive(config.timezone, routines, config.triggers, config.webAccess).pipe(
            Layer.provide(
              Layer.mergeAll(
                model,
                catalog(),
                history.channelPlatform(session),
                Layer.succeed(ChannelMediaStore, media),
                extensionLayer,
              ),
            ),
          )
          return yield* Effect.flatMap(ChannelRoleplay, runTurn).pipe(
            Effect.provide(roleplay),
            Effect.provideContext(triggers),
            Effect.provideContext(base),
          )
        })

      const coordinator = yield* makeChannelCoordinator<
        Session,
        ConfigurationError | ChannelReplyError | KoishiHistoryError
      >(
        config.debounce,
        {
          runMessage: (batch, tryEnterCommit) =>
            Effect.gen(function* () {
              let committed = false
              const trackedCommit = tryEnterCommit.pipe(
                Effect.tap((allowed) =>
                  Effect.sync(() => {
                    if (allowed) committed = true
                  }),
                ),
              )
              const result = yield* execute(batch.context, (roleplay) =>
                roleplay.reply({
                  key: batch.key,
                  presetId: batch.presetId,
                  incoming: batch.messages,
                  observed: { ...(batch.reason === undefined ? {} : { reason: batch.reason }) },
                  tryEnterCommit: trackedCommit,
                }),
              )
              if (committed && !batch.context.isDirect) {
                yield* ambientService.onExplicitTurn(batch.key, (yield* DateTime.nowAsDate).getTime())
              }
              yield* Effect.logDebug(
                `回合完成（合并消息 ${batch.messages.length} 条，执行动作 ${result.actionsExecuted} 个）`,
              )
            }).pipe(
              Effect.catchCause(report),
              Effect.withLogSpan("turn"),
              Effect.annotateLogs({ channel: channelIdOf(batch.key), trigger: "message" }),
            ),
          runProactive: (trigger, tryEnterCommit) =>
            Effect.gen(function* () {
              const session = yield* history.sessionFor(trigger.channel)
              if (!session) return yield* Effect.logDebug("无法还原可发送的会话（无在线受理机器人或被过滤），跳过")
              const result = yield* execute(session, (roleplay) => roleplay.proactive(trigger, { tryEnterCommit }))
              yield* Effect.logDebug(`回合完成（执行动作 ${result.actionsExecuted} 个）`)
            }).pipe(
              Effect.catchCause(report),
              Effect.withLogSpan("turn"),
              Effect.annotateLogs({ channel: channelIdOf(trigger.channel), trigger: "next-reply" }),
            ),
          runAmbient: (trigger, tryEnterCommit) =>
            Effect.gen(function* () {
              const session = yield* history.sessionFor(trigger.channel)
              if (!session) return yield* Effect.logDebug("无法还原可发送的会话（无在线受理机器人或被过滤），跳过")
              let committed = false
              const trackedCommit = tryEnterCommit.pipe(
                Effect.tap((allowed) =>
                  Effect.sync(() => {
                    if (allowed) committed = true
                  }),
                ),
              )
              const result = yield* execute(session, (roleplay) =>
                roleplay.ambient(trigger, { tryEnterCommit: trackedCommit }),
              )
              if (committed) {
                const nowMs = (yield* DateTime.nowAsDate).getTime()
                const probeResult = yield* ambientService.onProbeCompleted(trigger.channel, result.spoke, nowMs)
                yield* Effect.logDebug(
                  `回合完成（是否发言=${result.spoke}，执行动作=${result.actionsExecuted}个，连续静默=${probeResult.silentStreak}次，冷却=${probeResult.cooldownSeconds}s）`,
                )
              } else {
                yield* Effect.logDebug("旁听探头被后续消息抢占，未提交")
              }
            }).pipe(
              Effect.catchCause(report),
              Effect.withLogSpan("turn"),
              Effect.annotateLogs({ channel: channelIdOf(trigger.channel), trigger: "ambient" }),
            ),
          runScheduled: (task) =>
            Effect.gen(function* () {
              const payload = yield* Schema.decodeUnknownEffect(WakeUpReplyPayload)(task.payload).pipe(
                Effect.mapError(() => new InvalidReply({ reason: "无法识别的主动唤醒任务" })),
              )
              return yield* Effect.gen(function* () {
                const session = yield* history.sessionFor(payload)
                if (!session) return yield* Effect.logDebug("无法还原可发送的会话（无在线受理机器人或被过滤），跳过")
                const result = yield* execute(session, (roleplay) => roleplay.scheduled(task))
                yield* Effect.logDebug(
                  result === undefined ? "定时任务已失效，未执行" : `回合完成（执行动作 ${result.actionsExecuted} 个）`,
                )
              }).pipe(
                Effect.withLogSpan("turn"),
                Effect.annotateLogs({ channel: channelIdOf(payload), trigger: "schedule" }),
              )
            }),
          runExternal: (job, tryEnterCommit) =>
            Effect.gen(function* () {
              const session = yield* history.sessionFor(
                job.channel,
                job.autoBind === true ? { allowDirectInit: true } : undefined,
              )
              if (!session) return yield* Effect.logDebug("无法还原可发送的会话（无在线受理机器人或被过滤），跳过")
              if (job.autoBind === true && session.isDirect) {
                yield* Effect.tryPromise({
                  try: () => session.getChannel(job.channel.channelId, ["assignee"]),
                  catch: () => new ChannelStoreError({ operation: "attach" }),
                }).pipe(Effect.uninterruptible, databaseGate.withPermit)
              }
              let committed = tryEnterCommit === undefined
              const trackedCommit =
                tryEnterCommit === undefined
                  ? undefined
                  : tryEnterCommit.pipe(
                      Effect.tap((allowed) =>
                        Effect.sync(() => {
                          if (allowed) committed = true
                        }),
                      ),
                    )
              const result = yield* execute(session, (roleplay) =>
                roleplay.external(job, trackedCommit === undefined ? undefined : { tryEnterCommit: trackedCommit }),
              )
              if (committed && job.debounce === true && !session.isDirect) {
                yield* ambientService.onExplicitTurn(job.channel, (yield* DateTime.nowAsDate).getTime())
              }
              yield* Effect.logDebug(`回合完成（执行动作 ${result.actionsExecuted} 个）`)
            }).pipe(
              Effect.catchCause(report),
              Effect.withLogSpan("turn"),
              Effect.annotateLogs({ channel: channelIdOf(job.channel), trigger: "external" }),
            ),
        },
        (effect) => Effect.sync(() => run(effect)),
      )

      const decodeOptionalActor = (raw: string | undefined) =>
        raw === undefined || raw.trim() === ""
          ? Effect.succeed(undefined)
          : Schema.decodeUnknownEffect(ParticipantId)(raw.trim()).pipe(Effect.orElseSucceed(() => undefined))

      yield* Effect.acquireRelease(
        Effect.sync(() =>
          ctx.plugin(YokaiKoishiService, {
            registry: extensionRegistry,
            emitEvent: async (event) => {
              const recorded = extensionRegistry.recordEvent(event)
              if (event.wake !== true) return true
              const exit = await Effect.runPromise(
                Fiber.await(
                  run(
                    Effect.gen(function* () {
                      const actor = yield* decodeOptionalActor(event.actor)
                      return yield* coordinator.submitExternal({
                        channel: event.channel,
                        reason: event.wakeReason ?? (recorded.text !== "" ? recorded.text : `<${recorded.name} />`),
                        source: `event:${recorded.name}`,
                        time: recorded.time,
                        ...(event.debounce === undefined ? {} : { debounce: event.debounce }),
                        ...(actor === undefined ? {} : { actor }),
                        ...(event.autoBind === undefined ? {} : { autoBind: event.autoBind }),
                        presetId: event.presetId ?? config.characterId,
                      })
                    }),
                  ),
                ),
              )
              if (Exit.isSuccess(exit)) return exit.value
              throw Cause.squash(exit.cause)
            },
            submitTrigger: (trigger) =>
              Effect.runPromise(
                Fiber.await(
                  run(
                    Effect.gen(function* () {
                      const actor = yield* decodeOptionalActor(trigger.actor)
                      return yield* coordinator.submitExternal({
                        channel: trigger.channel,
                        reason: trigger.reason,
                        ...(trigger.source === undefined ? {} : { source: trigger.source }),
                        time: trigger.time ?? (yield* DateTime.nowAsDate).getTime(),
                        ...(trigger.debounce === undefined ? {} : { debounce: trigger.debounce }),
                        ...(actor === undefined ? {} : { actor }),
                        ...(trigger.autoBind === undefined ? {} : { autoBind: trigger.autoBind }),
                        presetId: trigger.presetId ?? config.characterId,
                      })
                    }),
                  ),
                ),
              ).then((exit) => {
                if (Exit.isSuccess(exit)) return exit.value
                throw Cause.squash(exit.cause)
              }),
            getCharacterPreset: (characterId) =>
              Effect.runPromise(
                Effect.flatMap(CharacterCatalog, (service) => service.get(characterId)).pipe(Effect.provide(catalog())),
              ),
            generateWithCharacter: (characterId, input) =>
              Effect.runPromise(
                Effect.gen(function* () {
                  const characters = yield* CharacterCatalog
                  yield* characters.get(characterId)
                  const model = yield* modelLayer
                  return yield* Effect.flatMap(ModelGateway, (gateway) => gateway.generate(input)).pipe(
                    Effect.provide(model),
                    Effect.provideContext(base),
                  )
                }).pipe(Effect.provide(catalog())),
              ),
          }),
        ),
        (fork) =>
          Effect.sync(() => {
            fork.dispose()
          }),
      )

      // 由 Koishi 中间件调用：入站消息立即落库；命中角色回合时消费并终止中间件链，仅旁观入库时返回 false 放行给后续中间件。
      const receive = Effect.fn("Yokai.receive")(function* (session: Session) {
        const key = keyOf(session)
        if (!key) {
          yield* Effect.logDebug("会话缺少平台或频道标识，忽略")
          return false
        }
        // Koishi 只为群聊建档；私聊按同一规则（autoAssign）补建频道记录，统一经由数据库串行门控。
        if (session.isDirect) {
          yield* Effect.tryPromise({
            try: () => session.getChannel(key.channelId, ["assignee"]),
            catch: () => new ChannelStoreError({ operation: "attach" }),
          }).pipe(Effect.uninterruptible, databaseGate.withPermit)
        }
        const received = yield* history.recordIncoming(session)
        if (!received) return false
        const now = (yield* DateTime.nowAsDate).getTime()
        const reason = yield* triggerService.observeAndMatch(key, received.incoming, now)
        const existing = received.direct ? undefined : yield* channels.find(key)
        let triggerRule: string | undefined =
          reason !== undefined ? `短期唤醒：${reason}` : received.direct ? "私聊" : undefined
        if (triggerRule === undefined) {
          const preset = yield* Effect.flatMap(CharacterCatalog, (service) =>
            service.get(existing?.presetId ?? config.characterId),
          ).pipe(Effect.provide(catalog()))
          const matchedRule = matchGroupTriggerRule(
            config.triggers,
            received.incoming,
            { botId: received.botId, quotedBot: received.quotedBot },
            preset.character,
          )
          if (matchedRule !== undefined) {
            triggerRule = `群聊门控[${matchedRule}]`
          }
        }
        const quoteTag = received.incoming.quote ? `（引用 ${received.incoming.quote}）` : ""
        const inboundHead = `入站 ${received.incoming.id} ${received.senderName}(${received.incoming.sender})${quoteTag}：${messageText(received.incoming)}`
        if (triggerRule !== undefined) {
          yield* Effect.logDebug(`${inboundHead} -> 触发回复（${triggerRule}）`)
          if (!received.direct) {
            yield* ambientService.onExplicitTurn(key, now)
          }
          yield* coordinator.submitMessage({
            key,
            presetId: config.characterId,
            context: session,
            message: received.incoming,
            triggered: true,
            ...(reason === undefined ? {} : { reason }),
            now,
          })
          return true
        }
        const merged = yield* coordinator.submitMessage({
          key,
          presetId: config.characterId,
          context: session,
          message: received.incoming,
          triggered: false,
          now,
        })
        if (!received.direct && existing !== undefined) {
          const observation = yield* ambientService.observe(key, received.incoming, now)
          if (!merged) {
            const probeStatus =
              observation.status === "triggered"
                ? `触发旁听探头（${observation.trigger.reason}，热度 ${observation.heat.toFixed(2)}，概率 ${(observation.probability * 100).toFixed(1)}%，冷却 ${observation.cooldownSeconds}s）`
                : observation.status === "accumulating"
                  ? `未触发（探头热度 ${observation.heat.toFixed(2)}，触发概率 ${(observation.probability * 100).toFixed(1)}%）`
                  : observation.status === "cooling"
                    ? `未触发（探头冷却剩余 ${observation.remainingSeconds}s）`
                    : "未触发"
            yield* Effect.logDebug(`${inboundHead} -> ${probeStatus}`)
          }
          if (observation.status === "triggered") {
            yield* coordinator.submitAmbient(observation.trigger)
            return true
          }
          return merged
        }
        if (!merged) {
          yield* Effect.logDebug(`${inboundHead} -> 未触发`)
        }
        return merged
      })

      const dispatch = Effect.fn("Yokai.dispatch")(function* (task: ScheduleTask) {
        const payload = yield* Schema.decodeUnknownEffect(WakeUpReplyPayload)(task.payload).pipe(
          Effect.mapError(() => new InvalidReply({ reason: "无法识别的主动唤醒任务" })),
        )
        yield* Effect.gen(function* () {
          yield* Effect.logDebug(`定时任务 #${task.id} 到期：${payload.text}`)
          yield* coordinator.submitScheduled(payload, task)
        }).pipe(Effect.annotateLogs({ channel: channelIdOf(payload), trigger: "schedule" }))
      })

      const scheduleTick = Effect.gen(function* () {
        const results = yield* runDueSchedules(dispatch).pipe(Effect.provideContext(base))
        for (const { exit } of results) if (Exit.isFailure(exit)) yield* report(exit.cause)
      })
      const proactiveTick = Effect.gen(function* () {
        const pending = yield* triggerService.due((yield* DateTime.nowAsDate).getTime())
        yield* Effect.forEach(
          pending,
          (trigger) =>
            Effect.gen(function* () {
              yield* Effect.logDebug(`短期唤醒条件满足：${trigger.reason}`).pipe(
                Effect.annotateLogs({ channel: channelIdOf(trigger.channel), trigger: "next-reply" }),
              )
              yield* coordinator.submitProactive(trigger)
            }).pipe(Effect.catchCause(report)),
          { concurrency: "unbounded", discard: true },
        )
      })
      const schedulePass = yield* Semaphore.make(1)
      const proactivePass = yield* Semaphore.make(1)
      // 监听与时钟归当前 ctx；额外 finalizer 也覆盖初始化失败时的回收。
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          // 指令中间件先于本插件注册；被本插件接管回复的消息直接终止中间件链，仅旁观入库的普通消息放行给后续中间件。
          ctx.middleware(async (session, next) => {
            const exit = await Effect.runPromise(
              Fiber.await(
                run(
                  receive(session).pipe(
                    Effect.catchCause((cause) =>
                      Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : Effect.as(report(cause), false),
                    ),
                    Effect.annotateLogs({ channel: session.cid }),
                  ),
                ),
              ),
            )
            if (Exit.isSuccess(exit) && !exit.value) {
              return next()
            }
            return undefined
          }),
        ),
        (dispose) => Effect.sync(dispose),
      )
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          ctx.on("bot-status-updated", (bot) => {
            if (bot.status === Universal.Status.ONLINE) {
              run(history.syncBot(bot).pipe(Effect.catchCause(report)))
            } else {
              run(history.invalidateBot(bot).pipe(Effect.catchCause(report)))
            }
          }),
        ),
        (dispose) => Effect.sync(dispose),
      )
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          ctx.on("bot-removed", (bot) => {
            run(history.invalidateBot(bot).pipe(Effect.catchCause(report)))
          }),
        ),
        (dispose) => Effect.sync(dispose),
      )
      const onlineBots = yield* Effect.sync(() =>
        ctx.bots.filter((bot) => bot.status === Universal.Status.ONLINE),
      )
      for (const bot of onlineBots) {
        yield* Effect.sync(() => run(history.syncBot(bot).pipe(Effect.catchCause(report))))
      }
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          ctx.setInterval(() => {
            run(schedulePass.withPermitsIfAvailable(1)(scheduleTick).pipe(Effect.catchCause(report)))
            run(proactivePass.withPermitsIfAvailable(1)(proactiveTick).pipe(Effect.catchCause(report)))
          }, 1000),
        ),
        (dispose) => Effect.sync(dispose),
      )
    }),
  ).pipe(Layer.provide(loggerLayer(ctx, raw)))
