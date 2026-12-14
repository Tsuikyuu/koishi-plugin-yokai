import type { Effect } from "effect"
import type { ChannelKey } from "../channels/channel"
import type { Message, ParticipantId } from "../channels/message"
import type { CharacterId } from "../characters/character"
import type { ScheduleTask } from "../scheduling/schedule"
import type { ProactiveTrigger } from "./next-reply/triggers"

export interface IncomingSubmission<Ctx> {
  readonly key: ChannelKey
  readonly presetId: CharacterId
  readonly context: Ctx
  readonly message: Message
  readonly triggered: boolean
  readonly reason?: string
  readonly now: number
}

export interface ReadyMessageBatch<Ctx> {
  readonly key: ChannelKey
  readonly presetId: CharacterId
  readonly context: Ctx
  readonly messages: readonly [Message, ...Message[]]
  readonly reason?: string
}

export interface ExternalTriggerJob {
  readonly channel: ChannelKey
  readonly reason: string
  readonly source?: string
  readonly time: number
  readonly now?: number
  readonly debounce?: boolean
  readonly actor?: ParticipantId
  readonly autoBind?: boolean
  readonly presetId?: CharacterId
}

export interface ChannelTurnRunner<Ctx, ScheduleError = never> {
  readonly runMessage: (
    batch: ReadyMessageBatch<Ctx>,
    tryEnterCommit: Effect.Effect<boolean>,
  ) => Effect.Effect<void>
  readonly runProactive: (
    trigger: ProactiveTrigger,
    tryEnterCommit: Effect.Effect<boolean>,
  ) => Effect.Effect<void>
  readonly runAmbient: (
    trigger: ProactiveTrigger,
    tryEnterCommit: Effect.Effect<boolean>,
  ) => Effect.Effect<void>
  readonly runScheduled: (task: ScheduleTask) => Effect.Effect<void, ScheduleError>
  readonly runExternal?: (job: ExternalTriggerJob, tryEnterCommit?: Effect.Effect<boolean>) => Effect.Effect<void>
}

export interface ChannelCoordinator<Ctx, ScheduleError = never> {
  readonly submitMessage: (input: IncomingSubmission<Ctx>) => Effect.Effect<boolean>
  readonly submitProactive: (trigger: ProactiveTrigger) => Effect.Effect<void>
  readonly submitAmbient: (trigger: ProactiveTrigger) => Effect.Effect<void>
  readonly submitScheduled: (key: ChannelKey, task: ScheduleTask) => Effect.Effect<void, ScheduleError>
  readonly submitExternal: (job: ExternalTriggerJob) => Effect.Effect<boolean>
}
