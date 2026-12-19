import type { ImageMimeType } from "../media/image"
import type { ModelErrorKind, ModelTool, ModelToolCall } from "./model"

export type ModelProviderDispose = () => void

export interface ModelProviderInfo {
  readonly id: string
  // 供应商显式声明可接受的输入模态；未声明时 undefined，由调用方按支持图片处理。
  readonly imageInput?: boolean
}

export interface ModelProviderTextPart {
  readonly type: "text"
  readonly text: string
}

export interface ModelProviderImagePart {
  readonly type: "image"
  readonly sha256: string
  readonly mimeType: ImageMimeType
  readonly byteLength: number
  readonly data: string
}

export type ModelProviderUserPart = ModelProviderTextPart | ModelProviderImagePart
export type ModelProviderUserContent = string | ReadonlyArray<ModelProviderUserPart>

export type ModelProviderMessage =
  | { readonly role: "system"; readonly content: string }
  | { readonly role: "user"; readonly content: ModelProviderUserContent }
  | {
      readonly role: "assistant"
      readonly content: string
      readonly continuation?: unknown
      readonly toolCalls?: readonly [ModelToolCall, ...ModelToolCall[]]
    }
  | { readonly role: "tool"; readonly toolCallId: string; readonly content: string }

export interface ModelProviderInput {
  readonly messages: ReadonlyArray<ModelProviderMessage>
  readonly tools?: readonly [ModelTool, ...ModelTool[]]
  readonly webAccess?: boolean
}

export type ModelProviderOutput =
  | {
      readonly text: string
      readonly toolCalls?: undefined
      readonly continuation?: unknown
    }
  | {
      readonly text: string
      readonly toolCalls: readonly [ModelToolCall, ...ModelToolCall[]]
      readonly continuation?: unknown
    }

export class ModelProviderError extends Error {
  readonly kind: ModelErrorKind
  readonly status: number | undefined

  constructor(kind: ModelErrorKind, status?: number, message?: string) {
    super(
      message ??
        (status === undefined ? `ModelProviderError(${kind})` : `ModelProviderError(${kind} ${status})`),
    )
    this.name = "ModelProviderError"
    this.kind = kind
    this.status = status
  }
}

export interface ModelProvider {
  readonly id: string
  readonly listModels: (signal: AbortSignal) => Promise<ReadonlyArray<ModelProviderInfo>>
  readonly generate: (
    modelId: string,
    input: ModelProviderInput,
    signal: AbortSignal,
  ) => Promise<ModelProviderOutput>
}
