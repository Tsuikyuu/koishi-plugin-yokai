import { open } from "node:fs/promises"
import { Effect, Schema } from "effect"
import { parseDocument } from "yaml"

export class YamlFileError extends Schema.TaggedError<YamlFileError>()("YamlFileError", {
  path: Schema.String,
  reason: Schema.String,
}) {}

// 固定边界上限，不提供面向未来的解析器配置。错误不包含原文或解析器异常。
export const readYamlFile = (path: string): Effect.Effect<unknown, YamlFileError> => {
  const yamlError = () =>
    new YamlFileError({ path, reason: "无法读取有效 YAML（上限 1 MiB；禁止重复键、自定义标签及过量别名展开）" })
  return Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => open(path, "r"),
      catch: yamlError,
    }),
    (file) =>
      Effect.gen(function* () {
        const buffer = Buffer.alloc(1024 * 1024 + 1)
        const length = yield* Effect.tryPromise({
          try: async () => {
            let total = 0
            while (total < buffer.length) {
              const { bytesRead } = await file.read(buffer, total, buffer.length - total)
              if (bytesRead === 0) break
              total += bytesRead
            }
            return total
          },
          catch: yamlError,
        })
        if (length === buffer.length) {
          return yield* Effect.fail(yamlError())
        }
        const doc = yield* Effect.try({
          try: () =>
            parseDocument(buffer.subarray(0, length).toString("utf8"), {
              schema: "core",
              uniqueKeys: true,
              strict: true,
            }),
          catch: yamlError,
        })
        if (doc.errors.length > 0 || doc.warnings.length > 0) {
          return yield* Effect.fail(yamlError())
        }
        return yield* Effect.try({
          try: () => {
            const parsed: unknown = doc.toJS({ maxAliasCount: 50 })
            return parsed
          },
          catch: yamlError,
        })
      }),
    (file) =>
      Effect.tryPromise({
        try: () => file.close(),
        catch: () => undefined,
      }).pipe(Effect.ignore),
  )
}
