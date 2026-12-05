import { Context, type Effect, type Redacted } from "effect"
import type { ModelError } from "../model"

export interface ModelHttpRequest {
  readonly url: string
  readonly apiKey: Redacted.Redacted<string>
  readonly auth?: "bearer" | "x-goog-api-key"
}

export interface ModelHttpStreamRequest extends ModelHttpRequest {
  readonly body: unknown
  readonly idleTimeoutMs: number
}

export interface SseEvent {
  readonly event?: string
  readonly data: string
}

export interface ModelHttpService {
  readonly getJson: (request: ModelHttpRequest) => Effect.Effect<unknown, ModelError>
  readonly postSse: (request: ModelHttpStreamRequest) => Effect.Effect<ReadonlyArray<SseEvent>, ModelError>
}

export class ModelHttp extends Context.Service<ModelHttp, ModelHttpService>()("yokai/models/ModelHttp") {}
