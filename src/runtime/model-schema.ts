import { Schema } from "koishi"
import type { Context } from "koishi"
import { Cause, Effect, FiberHandle } from "effect"
import { ModelSchemaName, type Config } from "../config/schema"
import type { ModelRegistry } from "../models/registry"

const catalogSchema = (ids: readonly string[]) =>
  Schema.union([...new Set(ids)].map((id) => Schema.const(id).description(id)))

interface ProviderCatalogGroup {
  readonly providerId: string
  readonly count: number | undefined
}

// 刷新已注册模型扩展提供的模型列表；网络返回前及失败时仍保留当前已选值。
export const syncModelSchema = Effect.fn("Yokai.syncModelSchema")(function* (
  ctx: Context,
  registry: ModelRegistry["Service"],
  selectedModel: string | undefined,
) {
  const selected = selectedModel?.trim() || undefined
  const initial = selected ? [selected] : []
  const providers = registry.listProviders()
  yield* Effect.sync(() =>
    ctx.schema.set(ModelSchemaName, catalogSchema([...initial, ...registry.listModelKeys()])),
  )
  const groups = yield* Effect.forEach(
    providers,
    (provider) =>
      Effect.tryPromise({
        try: (signal) => provider.listModels(signal),
        catch: (error) => error,
      }).pipe(
        Effect.map((models): ProviderCatalogGroup => {
          registry.setCatalog(provider.id, models)
          return { providerId: provider.id, count: models.length }
        }),
        Effect.catchCause((cause) => {
          if (Cause.hasInterrupts(cause)) return Effect.failCause(cause)
          const detail = Cause.squash(cause)
          const reason = detail instanceof Error && detail.message ? detail.message : "内部错误"
          return Effect.logWarning(`获取 ${provider.id} 模型列表失败：${reason}`).pipe(
            Effect.map((): ProviderCatalogGroup => ({ providerId: provider.id, count: undefined })),
          )
        }),
      ),
    { concurrency: "unbounded" },
  )
  const fetchedSummary = groups.flatMap((group) =>
    group.count === undefined ? [] : [`${group.providerId}(${group.count})`],
  )
  if (fetchedSummary.length > 0) {
    yield* Effect.logDebug(`已刷新可选模型列表：${fetchedSummary.join("，")}`)
  }
  yield* Effect.sync(() =>
    ctx.schema.set(ModelSchemaName, catalogSchema([...initial, ...registry.listModelKeys()])),
  )
})

// 监听配置切换与模型扩展注册/注销，并中断过时的列表拉取请求。
export const watchModelSchema = Effect.fn("Yokai.watchModelSchema")(function* (
  ctx: Context,
  registry: ModelRegistry["Service"],
  getSelectedModel: () => string | undefined,
  onSelectedModelChanged: (next: string | undefined) => void,
) {
  const run = yield* FiberHandle.makeRuntime<never>()
  const trigger = () => {
    run(syncModelSchema(ctx, registry, getSelectedModel()))
  }
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      ctx.accept(["models"], (updated: Config) => {
        onSelectedModelChanged(updated.models.default)
        trigger()
      }),
    ),
    (dispose) =>
      Effect.sync(() => {
        dispose()
      }),
  )
  yield* Effect.acquireRelease(
    Effect.sync(() => registry.onProvidersChanged(trigger)),
    (dispose) =>
      Effect.sync(() => {
        dispose()
      }),
  )
  yield* Effect.sync(trigger)
})
