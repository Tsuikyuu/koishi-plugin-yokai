import { Effect, Redacted, Schema } from "effect"
import { ModelGateway } from "./gateway"
import {
  ModelError,
  ModelErrorKinds,
  ModelOutput,
  type ModelErrorKind,
  type ModelInput,
  type ModelMessage,
  type ModelUserContent,
} from "./model"
import {
  ModelProviderError,
  type ModelProvider,
  type ModelProviderDispose,
  type ModelProviderInfo,
  type ModelProviderInput,
  type ModelProviderMessage,
  type ModelProviderOutput,
  type ModelProviderUserContent,
} from "./provider"
import { ModelRegistry, ModelUnavailableError } from "./registry"

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const isModelErrorKind = (value: unknown): value is ModelErrorKind =>
  typeof value === "string" && ModelErrorKinds.some((kind) => kind === value)

const toModelError = (error: unknown): ModelError => {
  if (error instanceof ModelProviderError) {
    return new ModelError({
      kind: error.kind,
      ...(error.status === undefined ? {} : { status: error.status }),
    })
  }
  if (isRecord(error) && isModelErrorKind(error.kind)) {
    const status = typeof error.status === "number" && Number.isFinite(error.status) ? error.status : undefined
    return new ModelError({
      kind: error.kind,
      ...(status === undefined ? {} : { status }),
    })
  }
  return new ModelError({ kind: "Transport" })
}

const toProviderUserContent = (content: ModelUserContent): ModelProviderUserContent =>
  typeof content === "string"
    ? content
    : content.map((part) =>
        part.type === "text"
          ? { type: "text", text: part.text }
          : {
              type: "image",
              sha256: part.sha256,
              mimeType: part.mimeType,
              byteLength: part.byteLength,
              data: Redacted.value(part.data),
            },
      )

const toProviderMessage = (message: ModelMessage): ModelProviderMessage => {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content }
    case "user":
      return { role: "user", content: toProviderUserContent(message.content) }
    case "assistant":
      return {
        role: "assistant",
        content: message.content,
        ...(message.continuation === undefined ? {} : { continuation: Redacted.value(message.continuation) }),
        ...(message.toolCalls === undefined ? {} : { toolCalls: message.toolCalls }),
      }
    case "tool":
      return { role: "tool", toolCallId: message.toolCallId, content: message.content }
  }
}

const toProviderInput = (input: ModelInput): ModelProviderInput => ({
  messages: input.messages.map(toProviderMessage),
  ...(input.tools === undefined ? {} : { tools: input.tools }),
  ...(input.webAccess === undefined ? {} : { webAccess: input.webAccess }),
})

const decodeProviderOutput = (output: ModelProviderOutput): Effect.Effect<ModelOutput, ModelError> => {
  const candidate = {
    text: output.text,
    ...(output.toolCalls === undefined ? {} : { toolCalls: output.toolCalls }),
    ...(output.continuation === undefined ? {} : { continuation: Redacted.make(output.continuation) }),
  }
  return Schema.decodeUnknownEffect(ModelOutput)(candidate).pipe(
    Effect.mapError(() => new ModelError({ kind: "InvalidResponse" })),
  )
}

const ProviderIdPattern = /^[a-z0-9][a-z0-9_-]*$/

export const makeModelRegistry = (): ModelRegistry["Service"] => {
  const providers = new Map<string, ModelProvider>()
  const catalogs = new Map<string, ReadonlyArray<ModelProviderInfo>>()
  const listeners = new Set<() => void>()

  const notify = () => {
    for (const listener of [...listeners]) {
      listener()
    }
  }

  return ModelRegistry.of({
    registerProvider(provider) {
      const id = provider.id.trim()
      if (!ProviderIdPattern.test(id)) {
        throw new Error(`无效的模型供应商 ID：${provider.id}`)
      }
      if (providers.has(id)) {
        throw new Error(`模型供应商「${id}」已注册`)
      }
      const normalized: ModelProvider = { ...provider, id }
      providers.set(id, normalized)
      notify()
      let active = true
      return () => {
        if (!active) return
        active = false
        if (providers.get(id) === normalized) {
          providers.delete(id)
          catalogs.delete(id)
          notify()
        }
      }
    },

    listProviders() {
      return [...providers.values()]
    },

    setCatalog(providerId, models) {
      if (!providers.has(providerId)) return
      catalogs.set(providerId, [...models])
    },

    clearCatalog(providerId) {
      catalogs.delete(providerId)
    },

    listModelKeys() {
      const keys: string[] = []
      for (const [providerId, models] of catalogs.entries()) {
        if (!providers.has(providerId)) continue
        for (const model of models) {
          keys.push(`${providerId}/${model.id}`)
        }
      }
      return keys
    },

    onProvidersChanged(listener): ModelProviderDispose {
      listeners.add(listener)
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(listener)
      }
    },

    resolveGateway(modelRef) {
      const selected = modelRef?.trim()
      if (!selected) {
        return Effect.fail(new ModelUnavailableError({ reason: "尚未选择当前模型（models.default）" }))
      }
      const slash = selected.indexOf("/")
      if (slash <= 0 || slash === selected.length - 1) {
        return Effect.fail(new ModelUnavailableError({ reason: `无效的模型标识：${selected}` }))
      }
      const providerId = selected.slice(0, slash)
      const modelId = selected.slice(slash + 1)
      const provider = providers.get(providerId)
      if (provider === undefined) {
        return Effect.fail(
          new ModelUnavailableError({
            reason: `模型供应商「${providerId}」尚未注册，请启用对应的 yokai 模型扩展插件`,
          }),
        )
      }
      const entry = catalogs.get(providerId)?.find((item) => item.id === modelId)
      const imageInput = entry?.imageInput ?? true
      return Effect.succeed({
        providerId,
        modelId,
        gateway: ModelGateway.of({
          capabilities: { imageInput },
          generate: Effect.fn("ModelRegistry.generate")(function* (input) {
            const raw = yield* Effect.tryPromise({
              try: (signal) => provider.generate(modelId, toProviderInput(input), signal),
              catch: toModelError,
            })
            return yield* decodeProviderOutput(raw)
          }),
        }),
      })
    },
  })
}
