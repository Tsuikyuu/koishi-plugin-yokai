import { DateTime, Deferred, Effect, Exit, Ref } from "effect"
import { channelIdOf, type ChannelId, type ChannelKey } from "../channels/channel"
import { messageText, type Message, type ParticipantId } from "../channels/message"
import type { CharacterId } from "../characters/character"
import type { ScheduleTask } from "../scheduling/schedule"
import type { ProactiveTrigger } from "./next-reply/triggers"
import type { ChannelCoordinator, ChannelTurnRunner, ExternalTriggerJob, IncomingSubmission } from "./coordinator"
import type { DebounceConfig } from "./trigger"

export const MaxExternalQueueDepth = 8

interface MessageBatch<Ctx> {
  readonly kind: "message"
  readonly key: ChannelKey
  readonly presetId: CharacterId
  readonly context: Ctx
  readonly messages: readonly [Message, ...Message[]]
  readonly trackedSenders: ReadonlySet<ParticipantId>
  readonly reason: string | undefined
  readonly firstTriggeredAt: number
  readonly lastTrackedAt: number
  readonly capAt: number
  readonly done: Deferred.Deferred<void>
}

interface ExternalDebounceBatch {
  readonly kind: "external"
  readonly job: ExternalTriggerJob
  readonly trackedSenders: ReadonlySet<ParticipantId>
  readonly firstTriggeredAt: number
  readonly lastTrackedAt: number
  readonly capAt: number
  readonly done: Deferred.Deferred<void>
}

type PendingBatch<Ctx> = MessageBatch<Ctx> | ExternalDebounceBatch

type InstantJob<ScheduleError> =
  | {
      readonly type: "proactive"
      readonly source: "next-reply" | "ambient"
      readonly trigger: ProactiveTrigger
      readonly done: Deferred.Deferred<void>
    }
  | {
      readonly type: "scheduled"
      readonly task: ScheduleTask
      readonly done: Deferred.Deferred<void, ScheduleError>
    }
  | {
      readonly type: "external"
      readonly job: ExternalTriggerJob
      readonly done: Deferred.Deferred<void>
    }

type ActiveTurn<Ctx, ScheduleError> =
  | {
      readonly type: "message"
      readonly batch: MessageBatch<Ctx>
      readonly bystanders: ReadonlyArray<Message>
      readonly interruptible: boolean
      readonly cancel: Deferred.Deferred<void>
    }
  | {
      readonly type: "external-debounced"
      readonly batch: ExternalDebounceBatch
      readonly interruptible: boolean
      readonly cancel: Deferred.Deferred<void>
    }
  | {
      readonly type: "proactive"
      readonly job: Extract<InstantJob<ScheduleError>, { readonly type: "proactive" }>
      readonly interruptible: boolean
      readonly cancel: Deferred.Deferred<void>
    }
  | {
      readonly type: "scheduled"
      readonly job: Extract<InstantJob<ScheduleError>, { readonly type: "scheduled" }>
    }
  | {
      readonly type: "external"
      readonly job: Extract<InstantJob<ScheduleError>, { readonly type: "external" }>
    }

interface ChannelEntry<Ctx, ScheduleError> {
  readonly pendingBatch: PendingBatch<Ctx> | undefined
  readonly instantQueue: ReadonlyArray<InstantJob<ScheduleError>>
  readonly active: ActiveTurn<Ctx, ScheduleError> | undefined
  readonly wakeDebounce: Deferred.Deferred<void> | undefined
}

type WorkerStep<Ctx, ScheduleError> =
  | { readonly kind: "stop" }
  | { readonly kind: "sleep"; readonly delayMs: number; readonly wake: Deferred.Deferred<void> }
  | {
      readonly kind: "message"
      readonly batch: MessageBatch<Ctx>
      readonly cancel: Deferred.Deferred<void>
    }
  | {
      readonly kind: "external-debounced"
      readonly batch: ExternalDebounceBatch
      readonly cancel: Deferred.Deferred<void>
    }
  | {
      readonly kind: "proactive"
      readonly job: Extract<InstantJob<ScheduleError>, { readonly type: "proactive" }>
      readonly cancel: Deferred.Deferred<void>
    }
  | {
      readonly kind: "scheduled"
      readonly job: Extract<InstantJob<ScheduleError>, { readonly type: "scheduled" }>
    }
  | {
      readonly kind: "external"
      readonly job: Extract<InstantJob<ScheduleError>, { readonly type: "external" }>
    }

type RacedTurnOutcome =
  | { readonly kind: "completed"; readonly exit: Exit.Exit<void> }
  | { readonly kind: "preempted" }

const appendMessages = (
  head: readonly [Message, ...Message[]],
  extra: ReadonlyArray<Message>,
): readonly [Message, ...Message[]] => [head[0], ...head.slice(1), ...extra]

const mergeWakeReason = (previous: string, incoming: string): string => {
  if (incoming === "" || previous === incoming || previous.includes(incoming)) return previous
  if (previous === "") return incoming
  const combined = `${previous}；${incoming}`
  return combined.length <= 300 ? combined : previous
}

const createBatch = <Ctx>(
  input: IncomingSubmission<Ctx>,
  config: DebounceConfig,
  done: Deferred.Deferred<void>,
): MessageBatch<Ctx> => ({
  kind: "message",
  key: input.key,
  presetId: input.presetId,
  context: input.context,
  messages: [input.message],
  trackedSenders: new Set([input.message.sender]),
  reason: input.reason,
  firstTriggeredAt: input.now,
  lastTrackedAt: input.now,
  capAt: input.now + config.maxDebounceMs,
  done,
})

const createExternalDebounceBatch = (
  job: ExternalTriggerJob,
  nowMs: number,
  config: DebounceConfig,
  done: Deferred.Deferred<void>,
): ExternalDebounceBatch => ({
  kind: "external",
  job,
  trackedSenders: job.actor === undefined ? new Set() : new Set([job.actor]),
  firstTriggeredAt: nowMs,
  lastTrackedAt: nowMs,
  capAt: nowMs + config.maxDebounceMs,
  done,
})

const mergeIntoBatch = <Ctx>(
  batch: MessageBatch<Ctx>,
  bystanders: ReadonlyArray<Message>,
  input: IncomingSubmission<Ctx>,
  tracked: boolean,
  extendCapMs?: number,
): MessageBatch<Ctx> => {
  const messages = appendMessages(batch.messages, [...bystanders, input.message])
  if (!tracked) {
    return { ...batch, messages }
  }
  const trackedSenders = input.triggered
    ? new Set([...batch.trackedSenders, input.message.sender])
    : batch.trackedSenders
  return {
    ...batch,
    context: input.context,
    messages,
    trackedSenders,
    reason: batch.reason ?? input.reason,
    lastTrackedAt: input.now,
    capAt: extendCapMs === undefined ? batch.capAt : Math.max(batch.capAt, input.now + extendCapMs),
  }
}

const upgradeExternalToMessageBatch = <Ctx>(
  batch: ExternalDebounceBatch,
  input: IncomingSubmission<Ctx>,
  extendCapMs?: number,
): MessageBatch<Ctx> => ({
  kind: "message",
  key: input.key,
  presetId: input.presetId,
  context: input.context,
  messages: [input.message],
  trackedSenders: new Set([...batch.trackedSenders, input.message.sender]),
  reason: input.reason ?? batch.job.reason,
  firstTriggeredAt: batch.firstTriggeredAt,
  lastTrackedAt: input.now,
  capAt: extendCapMs === undefined ? batch.capAt : Math.max(batch.capAt, input.now + extendCapMs),
  done: batch.done,
})

const mergeExternalIntoMessageBatch = <Ctx>(
  batch: MessageBatch<Ctx>,
  bystanders: ReadonlyArray<Message>,
  job: ExternalTriggerJob,
  nowMs: number,
  extendCapMs?: number,
): MessageBatch<Ctx> => {
  const messages = bystanders.length === 0 ? batch.messages : appendMessages(batch.messages, bystanders)
  const trackedSenders =
    job.actor === undefined ? batch.trackedSenders : new Set([...batch.trackedSenders, job.actor])
  return {
    ...batch,
    messages,
    trackedSenders,
    reason: batch.reason ?? job.reason,
    lastTrackedAt: nowMs,
    capAt: extendCapMs === undefined ? batch.capAt : Math.max(batch.capAt, nowMs + extendCapMs),
  }
}

const mergeExternalDebounceBatch = (
  batch: ExternalDebounceBatch,
  job: ExternalTriggerJob,
  nowMs: number,
  extendCapMs?: number,
): ExternalDebounceBatch => ({
  ...batch,
  job: {
    ...batch.job,
    reason: mergeWakeReason(batch.job.reason, job.reason),
    time: Math.max(batch.job.time, job.time),
    ...(job.autoBind === true ? { autoBind: true } : {}),
    ...(batch.job.presetId === undefined && job.presetId !== undefined ? { presetId: job.presetId } : {}),
  },
  trackedSenders:
    job.actor === undefined ? batch.trackedSenders : new Set([...batch.trackedSenders, job.actor]),
  lastTrackedAt: nowMs,
  capAt: extendCapMs === undefined ? batch.capAt : Math.max(batch.capAt, nowMs + extendCapMs),
})

export const makeChannelCoordinator = <Ctx, ScheduleError = never>(
  config: DebounceConfig,
  runner: ChannelTurnRunner<Ctx, ScheduleError>,
  spawn: (effect: Effect.Effect<void>) => Effect.Effect<unknown>,
): Effect.Effect<ChannelCoordinator<Ctx, ScheduleError>> =>
  Effect.gen(function* () {
    const states = yield* Ref.make<ReadonlyMap<ChannelId, ChannelEntry<Ctx, ScheduleError>>>(new Map())

    const makeTryEnterCommit = (channelId: ChannelId, cancel: Deferred.Deferred<void>): Effect.Effect<boolean> =>
      Ref.modify(states, (all) => {
        const entry = all.get(channelId)
        if (
          entry?.active === undefined ||
          entry.active.type === "scheduled" ||
          entry.active.type === "external" ||
          entry.active.cancel !== cancel
        ) {
          return [false, all]
        }
        if (!entry.active.interruptible) {
          return [true, all]
        }
        const nextActive: ActiveTurn<Ctx, ScheduleError> = { ...entry.active, interruptible: false }
        return [true, new Map(all).set(channelId, { ...entry, active: nextActive })]
      })

    const selectNextStep = (channelId: ChannelId, currentMs: number): Effect.Effect<WorkerStep<Ctx, ScheduleError>> =>
      Ref.modify(
        states,
        (
          all,
        ): readonly [WorkerStep<Ctx, ScheduleError>, ReadonlyMap<ChannelId, ChannelEntry<Ctx, ScheduleError>>] => {
        const entry = all.get(channelId)
        if (entry === undefined) {
          return [{ kind: "stop" }, all]
        }
        if (entry.pendingBatch !== undefined) {
          const wakeAt = Math.min(entry.pendingBatch.capAt, entry.pendingBatch.lastTrackedAt + config.debounceMs)
          const delayMs = wakeAt - currentMs
          if (delayMs > 0) {
            const wake = Deferred.makeUnsafe<void>()
            const updated: ChannelEntry<Ctx, ScheduleError> = { ...entry, active: undefined, wakeDebounce: wake }
            return [{ kind: "sleep", delayMs, wake }, new Map(all).set(channelId, updated)]
          }
          const cancel = Deferred.makeUnsafe<void>()
          const batch = entry.pendingBatch
          if (batch.kind === "message") {
            const updated: ChannelEntry<Ctx, ScheduleError> = {
              ...entry,
              pendingBatch: undefined,
              wakeDebounce: undefined,
              active: { type: "message", batch, bystanders: [], interruptible: true, cancel },
            }
            return [{ kind: "message", batch, cancel }, new Map(all).set(channelId, updated)]
          }
          const firingBatch: ExternalDebounceBatch = {
            ...batch,
            job: { ...batch.job, time: Math.max(batch.job.time, currentMs) },
          }
          const updated: ChannelEntry<Ctx, ScheduleError> = {
            ...entry,
            pendingBatch: undefined,
            wakeDebounce: undefined,
            active: { type: "external-debounced", batch: firingBatch, interruptible: true, cancel },
          }
          return [{ kind: "external-debounced", batch: firingBatch, cancel }, new Map(all).set(channelId, updated)]
        }
        const firstJob = entry.instantQueue[0]
        if (firstJob !== undefined) {
          const rest = entry.instantQueue.slice(1)
          if (firstJob.type === "scheduled") {
            const updated: ChannelEntry<Ctx, ScheduleError> = {
              ...entry,
              instantQueue: rest,
              wakeDebounce: undefined,
              active: { type: "scheduled", job: firstJob },
            }
            return [{ kind: "scheduled", job: firstJob }, new Map(all).set(channelId, updated)]
          }
          if (firstJob.type === "external") {
            const updated: ChannelEntry<Ctx, ScheduleError> = {
              ...entry,
              instantQueue: rest,
              wakeDebounce: undefined,
              active: { type: "external", job: firstJob },
            }
            return [{ kind: "external", job: firstJob }, new Map(all).set(channelId, updated)]
          }
          const cancel = Deferred.makeUnsafe<void>()
          const updated: ChannelEntry<Ctx, ScheduleError> = {
            ...entry,
            instantQueue: rest,
            wakeDebounce: undefined,
            active: { type: "proactive", job: firstJob, interruptible: true, cancel },
          }
          return [{ kind: "proactive", job: firstJob, cancel }, new Map(all).set(channelId, updated)]
        }
        const next = new Map(all)
        next.delete(channelId)
        return [{ kind: "stop" }, next]
      })

    const finishInterruptibleTurn = (
      channelId: ChannelId,
      cancel: Deferred.Deferred<void>,
    ): Effect.Effect<boolean> =>
      Ref.modify(states, (all) => {
        const entry = all.get(channelId)
        if (
          entry?.active === undefined ||
          entry.active.type === "scheduled" ||
          entry.active.type === "external" ||
          entry.active.cancel !== cancel
        ) {
          return [true, all]
        }
        return [false, new Map(all).set(channelId, { ...entry, active: undefined })]
      })

    const finishScheduledTurn = (channelId: ChannelId): Effect.Effect<void> =>
      Ref.update(states, (all) => {
        const entry = all.get(channelId)
        if (entry === undefined) return all
        return new Map(all).set(channelId, { ...entry, active: undefined })
      })

    const worker = (channelId: ChannelId): Effect.Effect<void> =>
      Effect.gen(function* () {
        while (true) {
          const now = yield* DateTime.nowAsDate
          const step = yield* selectNextStep(channelId, now.getTime())
          if (step.kind === "stop") {
            return
          }
          if (step.kind === "sleep") {
            yield* Effect.raceFirst(Effect.sleep(`${step.delayMs} millis`), Deferred.await(step.wake))
            continue
          }
          if (step.kind === "scheduled") {
            const exit = yield* Effect.exit(runner.runScheduled(step.job.task))
            yield* finishScheduledTurn(channelId)
            yield* Deferred.done(step.job.done, exit)
            continue
          }
          if (step.kind === "external") {
            const runExternal = runner.runExternal
            const exit = yield* Effect.exit(runExternal === undefined ? Effect.void : runExternal(step.job.job))
            yield* finishScheduledTurn(channelId)
            yield* Deferred.done(step.job.done, exit)
            continue
          }
          if (step.kind === "external-debounced") {
            const tryEnterCommit = makeTryEnterCommit(channelId, step.cancel)
            const runExternal = runner.runExternal
            const runTurn = runExternal === undefined ? Effect.void : runExternal(step.batch.job, tryEnterCommit)
            const raced = yield* Effect.raceFirst(
              Effect.exit(runTurn).pipe(Effect.map((exit): RacedTurnOutcome => ({ kind: "completed", exit }))),
              Deferred.await(step.cancel).pipe(Effect.map((): RacedTurnOutcome => ({ kind: "preempted" }))),
            )
            const preempted = yield* finishInterruptibleTurn(channelId, step.cancel)
            if (!preempted && raced.kind === "completed") {
              yield* Deferred.done(step.batch.done, raced.exit)
            }
            continue
          }
          if (step.kind === "proactive") {
            const tryEnterCommit = makeTryEnterCommit(channelId, step.cancel)
            const runTurn =
              step.job.source === "ambient"
                ? runner.runAmbient(step.job.trigger, tryEnterCommit)
                : runner.runProactive(step.job.trigger, tryEnterCommit)
            const raced = yield* Effect.raceFirst(
              Effect.exit(runTurn).pipe(Effect.map((exit): RacedTurnOutcome => ({ kind: "completed", exit }))),
              Deferred.await(step.cancel).pipe(Effect.map((): RacedTurnOutcome => ({ kind: "preempted" }))),
            )
            const preempted = yield* finishInterruptibleTurn(channelId, step.cancel)
            if (!preempted && raced.kind === "completed") {
              yield* Deferred.done(step.job.done, raced.exit)
            } else {
              yield* Deferred.succeed(step.job.done, void 0)
            }
            continue
          }
          const tryEnterCommit = makeTryEnterCommit(channelId, step.cancel)
          const raced = yield* Effect.raceFirst(
            Effect.exit(
              runner.runMessage(
                {
                  key: step.batch.key,
                  presetId: step.batch.presetId,
                  context: step.batch.context,
                  messages: step.batch.messages,
                  ...(step.batch.reason === undefined ? {} : { reason: step.batch.reason }),
                },
                tryEnterCommit,
              ),
            ).pipe(Effect.map((exit): RacedTurnOutcome => ({ kind: "completed", exit }))),
            Deferred.await(step.cancel).pipe(Effect.map((): RacedTurnOutcome => ({ kind: "preempted" }))),
          )
          const preempted = yield* finishInterruptibleTurn(channelId, step.cancel)
          if (!preempted && raced.kind === "completed") {
            yield* Deferred.done(step.batch.done, raced.exit)
          }
        }
      }).pipe(
        Effect.onInterrupt(() =>
          Ref.update(states, (all) => {
            const next = new Map(all)
            next.delete(channelId)
            return next
          }),
        ),
      )

    const submitInterruptible = (source: "next-reply" | "ambient", trigger: ProactiveTrigger): Effect.Effect<void> =>
      Effect.gen(function* () {
        const channelId = channelIdOf(trigger.channel)
        const decision = yield* Ref.modify(
          states,
          (
            all,
          ): readonly [
            { readonly startWorker: boolean; readonly skipped: boolean; readonly wait: Deferred.Deferred<void> | undefined },
            ReadonlyMap<ChannelId, ChannelEntry<Ctx, ScheduleError>>,
          ] => {
            // 主动唤醒与旁听探头无需防抖；若频道已有待处理或执行中的回合，直接跳过
            if (all.has(channelId)) {
              return [{ startWorker: false, skipped: true, wait: undefined }, all]
            }
            const done = Deferred.makeUnsafe<void>()
            const created: ChannelEntry<Ctx, ScheduleError> = {
              pendingBatch: undefined,
              instantQueue: [{ type: "proactive", source, trigger, done }],
              active: undefined,
              wakeDebounce: undefined,
            }
            return [{ startWorker: true, skipped: false, wait: done }, new Map(all).set(channelId, created)]
          },
        )
        if (decision.skipped) {
          yield* Effect.logDebug(
            `频道存在进行中或待处理回合，跳过本次${source === "ambient" ? "旁听探头" : "短期唤醒"}`,
          ).pipe(Effect.annotateLogs({ channel: channelId, trigger: source }))
          return
        }
        if (decision.startWorker) {
          yield* spawn(worker(channelId))
        }
        if (decision.wait !== undefined) {
          yield* Deferred.await(decision.wait)
        }
      })

    return {
      submitMessage: (input) =>
        Effect.gen(function* () {
          const channelId = channelIdOf(input.key)
          const decision = yield* Ref.modify(
            states,
            (
              all,
            ): readonly [
              {
                readonly startWorker: boolean
                readonly signal: Deferred.Deferred<void> | undefined
                readonly wait: Deferred.Deferred<void> | undefined
                readonly log?: string
              },
              ReadonlyMap<ChannelId, ChannelEntry<Ctx, ScheduleError>>,
            ] => {
            const entry = all.get(channelId)
            // 频道空闲：仅当命中触发条件时创建批次并启动协调协程
            if (entry === undefined) {
              if (!input.triggered) {
                return [{ startWorker: false, signal: undefined, wait: undefined }, all]
              }
              const done = Deferred.makeUnsafe<void>()
              const batch = createBatch(input, config, done)
              const created: ChannelEntry<Ctx, ScheduleError> = {
                pendingBatch: batch,
                instantQueue: [],
                active: undefined,
                wakeDebounce: undefined,
              }
              return [{ startWorker: true, signal: undefined, wait: done }, new Map(all).set(channelId, created)]
            }

            const trailingText = input.triggered ? "" : `：${messageText(input.message)}`
            // 正在对消息批次进行可中断推理：仅被跟踪的发言人追发或新触发消息才会打断重想
            if (entry.active?.type === "message" && entry.active.interruptible) {
              const shouldInterrupt = input.triggered || entry.active.batch.trackedSenders.has(input.message.sender)
              if (!shouldInterrupt) {
                const nextActive: ActiveTurn<Ctx, ScheduleError> = {
                  ...entry.active,
                  bystanders: [...entry.active.bystanders, input.message],
                }
                return [
                  { startWorker: false, signal: undefined, wait: undefined },
                  new Map(all).set(channelId, { ...entry, active: nextActive }),
                ]
              }
              const merged = mergeIntoBatch(
                entry.active.batch,
                entry.active.bystanders,
                input,
                true,
                config.debounceMs,
              )
              const updated: ChannelEntry<Ctx, ScheduleError> = {
                ...entry,
                pendingBatch: merged,
                active: undefined,
              }
              return [
                {
                  startWorker: false,
                  signal: entry.active.cancel,
                  wait: merged.done,
                  log: `新消息 ${input.message.id} 抢占当前对话推理，合并进防抖批次（累计 ${merged.messages.length} 条）${trailingText}`,
                },
                new Map(all).set(channelId, updated),
              ]
            }

            // 正在对防抖外部事件进行可中断推理：发起该事件的用户追发消息或新触发消息打断重想并升级为消息回合
            if (entry.active?.type === "external-debounced" && entry.active.interruptible) {
              const shouldInterrupt = input.triggered || entry.active.batch.trackedSenders.has(input.message.sender)
              if (!shouldInterrupt) {
                return [{ startWorker: false, signal: undefined, wait: undefined }, all]
              }
              const upgraded = upgradeExternalToMessageBatch(entry.active.batch, input, config.debounceMs)
              const updated: ChannelEntry<Ctx, ScheduleError> = {
                ...entry,
                pendingBatch: upgraded,
                active: undefined,
              }
              return [
                {
                  startWorker: false,
                  signal: entry.active.cancel,
                  wait: upgraded.done,
                  log: `新消息 ${input.message.id} 抢占当前事件唤醒推理，合并进防抖批次${trailingText}`,
                },
                new Map(all).set(channelId, updated),
              ]
            }

            // 正在对主动沉默唤醒进行可中断推理：遇到明确触发消息时让位给用户对话
            if (entry.active?.type === "proactive" && entry.active.interruptible) {
              if (!input.triggered) {
                return [{ startWorker: false, signal: undefined, wait: undefined }, all]
              }
              const done = Deferred.makeUnsafe<void>()
              const batch = createBatch(input, config, done)
              const updated: ChannelEntry<Ctx, ScheduleError> = {
                ...entry,
                pendingBatch: batch,
                active: undefined,
              }
              return [
                {
                  startWorker: false,
                  signal: entry.active.cancel,
                  wait: done,
                  log: `用户消息 ${input.message.id} 抢占当前${entry.active.job.source === "ambient" ? "旁听探头" : "短期唤醒"}推理，转入消息防抖`,
                },
                new Map(all).set(channelId, updated),
              ]
            }

            // 处于防抖阶段，或当前回合已进入不可中断提交/定时执行阶段
            if (entry.pendingBatch !== undefined) {
              if (entry.pendingBatch.kind === "external") {
                const tracked = input.triggered || entry.pendingBatch.trackedSenders.has(input.message.sender)
                if (!tracked) {
                  return [{ startWorker: false, signal: undefined, wait: undefined }, all]
                }
                const upgraded = upgradeExternalToMessageBatch(entry.pendingBatch, input)
                const updated: ChannelEntry<Ctx, ScheduleError> = {
                  ...entry,
                  pendingBatch: upgraded,
                  wakeDebounce: undefined,
                }
                return [
                  {
                    startWorker: false,
                    signal: entry.wakeDebounce,
                    wait: upgraded.done,
                    log: `追发消息 ${input.message.id} 与待处理事件唤醒合并进防抖批次${trailingText}`,
                  },
                  new Map(all).set(channelId, updated),
                ]
              }
              const tracked = input.triggered || entry.pendingBatch.trackedSenders.has(input.message.sender)
              const merged = mergeIntoBatch(entry.pendingBatch, [], input, tracked)
              const updated: ChannelEntry<Ctx, ScheduleError> = {
                ...entry,
                pendingBatch: merged,
                wakeDebounce: tracked ? undefined : entry.wakeDebounce,
              }
              return [
                {
                  startWorker: false,
                  signal: tracked ? entry.wakeDebounce : undefined,
                  wait: tracked ? merged.done : undefined,
                  ...(tracked
                    ? { log: `追发消息 ${input.message.id} 合并进防抖批次（累计 ${merged.messages.length} 条）${trailingText}` }
                    : {}),
                },
                new Map(all).set(channelId, updated),
              ]
            }

            if (!input.triggered) {
              return [{ startWorker: false, signal: undefined, wait: undefined }, all]
            }
            const done = Deferred.makeUnsafe<void>()
            const batch = createBatch(input, config, done)
            return [
              {
                startWorker: false,
                signal: undefined,
                wait: done,
                log: `当前回合处于提交阶段，新触发消息 ${input.message.id} 已排队等待下一轮`,
              },
              new Map(all).set(channelId, { ...entry, pendingBatch: batch }),
            ]
          })

          if (decision.log !== undefined) {
            yield* Effect.logDebug(decision.log).pipe(Effect.annotateLogs({ channel: channelId }))
          }
          if (decision.signal !== undefined) {
            yield* Deferred.succeed(decision.signal, void 0)
          }
          if (decision.startWorker) {
            yield* spawn(worker(channelId))
          }
          if (decision.wait !== undefined) {
            yield* Deferred.await(decision.wait)
            return true
          }
          return false
        }),

      submitProactive: (trigger) => submitInterruptible("next-reply", trigger),

      submitAmbient: (trigger) => submitInterruptible("ambient", trigger),

      submitScheduled: (key, task) =>
        Effect.gen(function* () {
          const channelId = channelIdOf(key)
          const done = Deferred.makeUnsafe<void, ScheduleError>()
          const startWorker = yield* Ref.modify(states, (all) => {
            const entry = all.get(channelId)
            const job: InstantJob<ScheduleError> = { type: "scheduled", task, done }
            if (entry === undefined) {
              const created: ChannelEntry<Ctx, ScheduleError> = {
                pendingBatch: undefined,
                instantQueue: [job],
                active: undefined,
                wakeDebounce: undefined,
              }
              return [true, new Map(all).set(channelId, created)]
            }
            return [false, new Map(all).set(channelId, { ...entry, instantQueue: [...entry.instantQueue, job] })]
          })
          if (startWorker) {
            yield* spawn(worker(channelId))
          }
          return yield* Deferred.await(done)
        }),

      submitExternal: (job) =>
        Effect.gen(function* () {
          const channelId = channelIdOf(job.channel)
          if (job.debounce === true) {
            const nowMs = job.now ?? (yield* DateTime.nowAsDate).getTime()
            const decision = yield* Ref.modify(
              states,
              (
                all,
              ): readonly [
                {
                  readonly startWorker: boolean
                  readonly signal: Deferred.Deferred<void> | undefined
                  readonly wait: Deferred.Deferred<void>
                  readonly log?: string
                },
                ReadonlyMap<ChannelId, ChannelEntry<Ctx, ScheduleError>>,
              ] => {
                const entry = all.get(channelId)
                if (entry === undefined) {
                  const done = Deferred.makeUnsafe<void>()
                  const batch = createExternalDebounceBatch(job, nowMs, config, done)
                  const created: ChannelEntry<Ctx, ScheduleError> = {
                    pendingBatch: batch,
                    instantQueue: [],
                    active: undefined,
                    wakeDebounce: undefined,
                  }
                  return [{ startWorker: true, signal: undefined, wait: done }, new Map(all).set(channelId, created)]
                }

                if (entry.active?.type === "message" && entry.active.interruptible) {
                  const merged = mergeExternalIntoMessageBatch(
                    entry.active.batch,
                    entry.active.bystanders,
                    job,
                    nowMs,
                    config.debounceMs,
                  )
                  const updated: ChannelEntry<Ctx, ScheduleError> = {
                    ...entry,
                    pendingBatch: merged,
                    active: undefined,
                  }
                  return [
                    {
                      startWorker: false,
                      signal: entry.active.cancel,
                      wait: merged.done,
                      log: `外部互动事件（${job.reason}）抢占当前对话推理，合并进防抖批次`,
                    },
                    new Map(all).set(channelId, updated),
                  ]
                }

                if (entry.active?.type === "external-debounced" && entry.active.interruptible) {
                  const merged = mergeExternalDebounceBatch(entry.active.batch, job, nowMs, config.debounceMs)
                  const updated: ChannelEntry<Ctx, ScheduleError> = {
                    ...entry,
                    pendingBatch: merged,
                    active: undefined,
                  }
                  return [
                    {
                      startWorker: false,
                      signal: entry.active.cancel,
                      wait: merged.done,
                      log: `连续外部互动事件（${job.reason}）抢占当前事件推理，合并进防抖批次`,
                    },
                    new Map(all).set(channelId, updated),
                  ]
                }

                if (entry.active?.type === "proactive" && entry.active.interruptible) {
                  const done = Deferred.makeUnsafe<void>()
                  const batch = createExternalDebounceBatch(job, nowMs, config, done)
                  const updated: ChannelEntry<Ctx, ScheduleError> = {
                    ...entry,
                    pendingBatch: batch,
                    active: undefined,
                  }
                  return [
                    {
                      startWorker: false,
                      signal: entry.active.cancel,
                      wait: done,
                      log: `外部互动事件（${job.reason}）抢占当前${entry.active.job.source === "ambient" ? "旁听探头" : "短期唤醒"}推理，转入防抖等待`,
                    },
                    new Map(all).set(channelId, updated),
                  ]
                }

                if (entry.pendingBatch !== undefined) {
                  const merged: PendingBatch<Ctx> =
                    entry.pendingBatch.kind === "message"
                      ? mergeExternalIntoMessageBatch(entry.pendingBatch, [], job, nowMs)
                      : mergeExternalDebounceBatch(entry.pendingBatch, job, nowMs)
                  const updated: ChannelEntry<Ctx, ScheduleError> = {
                    ...entry,
                    pendingBatch: merged,
                    wakeDebounce: undefined,
                  }
                  return [
                    {
                      startWorker: false,
                      signal: entry.wakeDebounce,
                      wait: merged.done,
                      log: `外部互动事件（${job.reason}）合并进当前防抖批次`,
                    },
                    new Map(all).set(channelId, updated),
                  ]
                }

                const done = Deferred.makeUnsafe<void>()
                const batch = createExternalDebounceBatch(job, nowMs, config, done)
                return [
                  {
                    startWorker: false,
                    signal: undefined,
                    wait: done,
                    log: `当前回合处于提交阶段，新互动事件（${job.reason}）已进入防抖等待下一轮`,
                  },
                  new Map(all).set(channelId, { ...entry, pendingBatch: batch }),
                ]
              },
            )

            if (decision.log !== undefined) {
              yield* Effect.logDebug(decision.log).pipe(Effect.annotateLogs({ channel: channelId, trigger: "external" }))
            }
            if (decision.signal !== undefined) {
              yield* Deferred.succeed(decision.signal, void 0)
            }
            if (decision.startWorker) {
              yield* spawn(worker(channelId))
            }
            yield* Deferred.await(decision.wait)
            return true
          }

          const done = Deferred.makeUnsafe<void>()
          const decision = yield* Ref.modify(
            states,
            (
              all,
            ): readonly [
              { readonly accepted: boolean; readonly startWorker: boolean },
              ReadonlyMap<ChannelId, ChannelEntry<Ctx, ScheduleError>>,
            ] => {
              const entry = all.get(channelId)
              const queuedJob: InstantJob<ScheduleError> = { type: "external", job, done }
              if (entry === undefined) {
                const created: ChannelEntry<Ctx, ScheduleError> = {
                  pendingBatch: undefined,
                  instantQueue: [queuedJob],
                  active: undefined,
                  wakeDebounce: undefined,
                }
                return [{ accepted: true, startWorker: true }, new Map(all).set(channelId, created)]
              }
              const externalCount = entry.instantQueue.filter((item) => item.type === "external").length
              if (externalCount >= MaxExternalQueueDepth) {
                return [{ accepted: false, startWorker: false }, all]
              }
              return [
                { accepted: true, startWorker: false },
                new Map(all).set(channelId, { ...entry, instantQueue: [...entry.instantQueue, queuedJob] }),
              ]
            },
          )
          if (!decision.accepted) {
            yield* Effect.logWarning(`外部事件唤醒队列已满（上限 ${MaxExternalQueueDepth}），丢弃本次触发`).pipe(
              Effect.annotateLogs({ channel: channelId, trigger: "external" }),
            )
            return false
          }
          if (decision.startWorker) {
            yield* spawn(worker(channelId))
          }
          yield* Deferred.await(done)
          return true
        }),
    }
  })
