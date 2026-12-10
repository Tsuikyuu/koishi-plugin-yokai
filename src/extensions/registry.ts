import { Context, Data, type Effect } from "effect"
import type { h } from "koishi"
import type { ChannelKey } from "../channels/channel"
import type { CustomPart } from "../channels/message"
import type { CharacterId } from "../characters/character"
import type {
  ChannelEventInput,
  ElementParseContext,
  ExtensionAction,
  ExtensionContextBlock,
  ExtensionContextProvider,
  ExtensionContextQuery,
  ExtensionDispose,
  ExtensionElement,
  ExtensionEventDeclaration,
  ExtensionScope,
  ExtensionTool,
  RecordedChannelEvent,
  TurnCommittedEvent,
  TurnCommittedListener,
} from "./extension"

export class ExtensionError extends Data.TaggedError("ExtensionError")<{
  readonly operation: "action" | "context" | "trigger"
  readonly name?: string
  readonly detail?: string
}> {
  override get message(): string {
    const target = this.name ? ` [${this.name}]` : ""
    return this.detail
      ? `扩展执行失败（${this.operation}${target}）：${this.detail}`
      : `扩展执行失败（${this.operation}${target}）`
  }
}

export interface ChannelEventQuery {
  readonly sinceTime?: number
  readonly untilTime?: number
}

export class ExtensionRegistry extends Context.Service<
  ExtensionRegistry,
  {
    readonly registerTools: (tools: ReadonlyArray<ExtensionTool>, scope?: ExtensionScope) => ExtensionDispose
    readonly registerActions: (actions: ReadonlyArray<ExtensionAction>, scope?: ExtensionScope) => ExtensionDispose
    readonly registerEvents: (
      events: ReadonlyArray<ExtensionEventDeclaration>,
      scope?: ExtensionScope,
    ) => ExtensionDispose
    readonly registerElements: (
      elements: ReadonlyArray<ExtensionElement>,
      scope?: ExtensionScope,
    ) => ExtensionDispose
    readonly registerContext: (provider: ExtensionContextProvider, scope?: ExtensionScope) => ExtensionDispose
    readonly onTurnCommitted: (listener: TurnCommittedListener) => ExtensionDispose
    readonly recordEvent: (event: ChannelEventInput) => RecordedChannelEvent
    readonly parseElement: (element: h, context: ElementParseContext) => CustomPart | undefined
    readonly listTools: (characterId: CharacterId) => Effect.Effect<ReadonlyArray<ExtensionTool>>
    readonly listActions: (characterId: CharacterId) => Effect.Effect<ReadonlyArray<ExtensionAction>>
    readonly listEvents: (characterId: CharacterId) => Effect.Effect<ReadonlyArray<ExtensionEventDeclaration>>
    readonly listElements: (characterId: CharacterId) => Effect.Effect<ReadonlyArray<ExtensionElement>>
    readonly listChannelEvents: (
      channel: ChannelKey,
      characterId: CharacterId,
      query?: ChannelEventQuery,
    ) => Effect.Effect<ReadonlyArray<RecordedChannelEvent>>
    readonly collectContext: (query: ExtensionContextQuery) => Effect.Effect<ReadonlyArray<ExtensionContextBlock>>
    readonly emitTurnCommitted: (event: TurnCommittedEvent) => Effect.Effect<void>
  }
>()("yokai/extensions/ExtensionRegistry") {}
