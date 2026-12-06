import { Context, Data, type Effect } from "effect"
import type { CharacterId } from "../characters/character"
import type {
  ExtensionAction,
  ExtensionContextBlock,
  ExtensionContextProvider,
  ExtensionContextQuery,
  ExtensionDispose,
  ExtensionScope,
  ExtensionTool,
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

export class ExtensionRegistry extends Context.Service<
  ExtensionRegistry,
  {
    readonly registerTools: (tools: ReadonlyArray<ExtensionTool>, scope?: ExtensionScope) => ExtensionDispose
    readonly registerActions: (actions: ReadonlyArray<ExtensionAction>, scope?: ExtensionScope) => ExtensionDispose
    readonly registerContext: (provider: ExtensionContextProvider, scope?: ExtensionScope) => ExtensionDispose
    readonly onTurnCommitted: (listener: TurnCommittedListener) => ExtensionDispose
    readonly listTools: (characterId: CharacterId) => Effect.Effect<ReadonlyArray<ExtensionTool>>
    readonly listActions: (characterId: CharacterId) => Effect.Effect<ReadonlyArray<ExtensionAction>>
    readonly collectContext: (query: ExtensionContextQuery) => Effect.Effect<ReadonlyArray<ExtensionContextBlock>>
    readonly emitTurnCommitted: (event: TurnCommittedEvent) => Effect.Effect<void>
  }
>()("yokai/extensions/ExtensionRegistry") {}
