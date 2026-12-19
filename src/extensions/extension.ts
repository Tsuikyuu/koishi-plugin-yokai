import type { h } from "koishi"
import type { ChannelKey } from "../channels/channel"
import { BuiltInMessagePartTags } from "../channels/message"
import type { CharacterId } from "../characters/character"
import type { CharacterPreset } from "../characters/preset"
import type { ImageMimeType } from "../media/image"
import type { ModelInput, ModelOutput, ModelTool } from "../models/model"
import type { ModelProvider } from "../models/provider"

export type ExtensionDispose = () => void

export type ExtensionTriggerType = "message" | "schedule" | "next-reply" | "ambient" | "external"

export const BuiltInToolNames: ReadonlySet<string> = new Set(["notebook-query", "wake-up"])

export const BuiltInActionNames: ReadonlySet<string> = new Set([
  "message",
  "sticker",
  "sticker-save",
  "sticker-update",
  "sticker-delete",
  "note-add",
  "routine",
  "next-reply",
])

export const BuiltInHistoryTags: ReadonlySet<string> = new Set(["message"])

export const BuiltInMessageTags: ReadonlySet<string> = BuiltInMessagePartTags

export interface ExtensionScope {
  readonly characterId?: CharacterId
}

export interface InboundImage {
  readonly ref: string
  readonly sha256: string
  readonly mimeType: ImageMimeType
  readonly byteLength: number
  readonly bytes: Uint8Array
}

export interface GeneratedImage {
  readonly mimeType: ImageMimeType
  readonly bytes: Uint8Array
  readonly sha256?: string
}

export interface ToolCallContext {
  readonly characterId: CharacterId
  readonly channel: ChannelKey
  readonly direct: boolean
  readonly triggerType: ExtensionTriggerType
  readonly readInboundImage: (ref: string) => InboundImage | undefined
}

export interface ToolCallOutput {
  readonly ok: boolean
  readonly content: string
  readonly images?: ReadonlyArray<GeneratedImage>
}

export interface ExtensionTool {
  readonly definition: ModelTool
  readonly write?: boolean
  readonly execute: (args: unknown, context: ToolCallContext) => Promise<ToolCallOutput> | ToolCallOutput
}

export type ActionBodyMode = "empty" | "text" | "optional-text"

export interface ParsedCustomAction {
  readonly type: "custom"
  readonly name: string
  readonly attributes: Readonly<Record<string, string>>
  readonly text: string
}

export interface ActionValidationContext {
  readonly characterId: CharacterId
  readonly channel: ChannelKey
  readonly direct: boolean
  readonly messageIds: ReadonlySet<string>
  readonly participantIds: ReadonlySet<string>
  readonly readAttachment: (ref: string) => InboundImage | undefined
}

export interface ActionExecutionContext extends ActionValidationContext {}

export interface ExtensionAction {
  readonly name: string
  readonly requiredAttributes?: ReadonlyArray<string>
  readonly optionalAttributes?: ReadonlyArray<string>
  readonly body?: ActionBodyMode
  readonly prompt: string
  readonly outbound?: boolean
  readonly validate?: (action: ParsedCustomAction, context: ActionValidationContext) => string | undefined
  readonly execute: (action: ParsedCustomAction, context: ActionExecutionContext) => Promise<void> | void
}

export interface ExtensionEventDeclaration {
  readonly name: string
  readonly attributes?: ReadonlyArray<string>
  readonly prompt: string
}

export interface ElementParseContext {
  readonly platform: string
  readonly channelId: string
  readonly rawEvent?: unknown
}

export interface ParsedCustomElement {
  readonly attributes?: Readonly<Record<string, string>>
  readonly text?: string
}

export interface ExtensionElement {
  readonly name: string
  readonly attributes?: ReadonlyArray<string>
  readonly matchTypes?: ReadonlyArray<string>
  readonly platform?: string
  readonly prompt: string
  readonly parse: (element: h, context: ElementParseContext) => ParsedCustomElement | undefined
}

export interface ChannelEventInput {
  readonly channel: ChannelKey
  readonly name: string
  readonly attributes?: Readonly<Record<string, string>>
  readonly text?: string
  readonly time?: number
  readonly wake?: boolean
  readonly wakeReason?: string
  readonly debounce?: boolean
  readonly actor?: string
  readonly autoBind?: boolean
  readonly presetId?: CharacterId
}

export interface RecordedChannelEvent {
  readonly name: string
  readonly attributes: Readonly<Record<string, string>>
  readonly text: string
  readonly time: number
}

export interface ExtensionContextQuery {
  readonly characterId: CharacterId
  readonly channel: ChannelKey
  readonly direct: boolean
}

export interface ExtensionContextBlock {
  readonly title?: string
  readonly content: string
}

export type ExtensionContextProvider = (
  query: ExtensionContextQuery,
) => Promise<ReadonlyArray<ExtensionContextBlock>> | ReadonlyArray<ExtensionContextBlock>

export interface ExternalTriggerInput {
  readonly channel: ChannelKey
  readonly reason: string
  readonly source?: string
  readonly time?: number
  readonly debounce?: boolean
  readonly actor?: string
  readonly autoBind?: boolean
  readonly presetId?: CharacterId
}

export interface ExtensionToolCallRecord {
  readonly name: string
  readonly ok: boolean
  readonly content: string
}

export interface TurnCommittedEvent {
  readonly characterId: CharacterId
  readonly channel: ChannelKey
  readonly direct: boolean
  readonly triggerType: ExtensionTriggerType
  readonly actionsExecuted: number
  readonly spoke: boolean
  readonly toolCalls: ReadonlyArray<ExtensionToolCallRecord>
}

export type TurnCommittedListener = (event: TurnCommittedEvent) => Promise<void> | void

export interface YokaiService {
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
  readonly registerModelProvider: (provider: ModelProvider) => ExtensionDispose
  readonly emitEvent: (event: ChannelEventInput) => Promise<boolean>
  readonly submitTrigger: (trigger: ExternalTriggerInput) => Promise<boolean>
  readonly onTurnCommitted: (listener: TurnCommittedListener) => ExtensionDispose
  readonly getCharacterPreset: (characterId: CharacterId) => Promise<CharacterPreset>
  readonly generateWithCharacter: (characterId: CharacterId, input: ModelInput) => Promise<ModelOutput>
}

declare module "koishi" {
  interface Context {
    yokai: YokaiService
  }
}
