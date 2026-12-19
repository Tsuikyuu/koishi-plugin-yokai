import { Context, Data, type Effect } from "effect"
import type { ModelGateway } from "./gateway"
import type { ModelProvider, ModelProviderDispose, ModelProviderInfo } from "./provider"

export class ModelUnavailableError extends Data.TaggedError("ModelUnavailableError")<{
  readonly reason: string
}> {
  override get message(): string {
    return this.reason
  }
}

export interface ResolvedModelGateway {
  readonly providerId: string
  readonly modelId: string
  readonly gateway: ModelGateway["Service"]
}

export class ModelRegistry extends Context.Service<
  ModelRegistry,
  {
    readonly registerProvider: (provider: ModelProvider) => ModelProviderDispose
    readonly listProviders: () => ReadonlyArray<ModelProvider>
    readonly setCatalog: (providerId: string, models: ReadonlyArray<ModelProviderInfo>) => void
    readonly clearCatalog: (providerId: string) => void
    readonly listModelKeys: () => ReadonlyArray<string>
    readonly onProvidersChanged: (listener: () => void) => ModelProviderDispose
    readonly resolveGateway: (modelRef: string | undefined) => Effect.Effect<ResolvedModelGateway, ModelUnavailableError>
  }
>()("yokai/models/ModelRegistry") {}
