import { constants } from "node:fs"
import { access, copyFile, lstat, mkdir, realpath } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { Effect, Result } from "effect"
import type { CharacterId } from "./character"
import { CharacterLoadError } from "./errors"

export const DefaultCharacterId = "default"
export const DefaultCharacterFilename = "default.yml"

const isInsideOrSame = (root: string, target: string) => {
  const part = relative(root, target)
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

const isNodeCode = (error: unknown, code: string): boolean =>
  typeof error === "object" && error !== null && "code" in error && error.code === code

// 兼容编译后产物（lib/index.js）与源码直跑（src/characters/default-preset.ts）两种目录层级定位内置 YAML。
const locateBuiltInPresetFile = (onMissing: () => CharacterLoadError): Effect.Effect<string, CharacterLoadError> =>
  Effect.gen(function* () {
    const candidates = [
      resolve(__dirname, "../presets", DefaultCharacterFilename),
      resolve(__dirname, "../../presets", DefaultCharacterFilename),
    ]
    for (const candidate of candidates) {
      const readable = yield* Effect.result(
        Effect.tryPromise({
          try: () => access(candidate, constants.R_OK),
          catch: onMissing,
        }),
      )
      if (Result.isSuccess(readable)) return candidate
    }
    return yield* Effect.fail(onMissing())
  })

// 当配置包含默认预设映射（default -> default.yml）且目标文件尚不存在时，复制内置 YAML 文件；已有文件保持不变。
export const ensureDefaultPresetFile = (
  dataDirectory: string,
  directory: string,
  presets: ReadonlyArray<readonly [CharacterId, string]>,
) => {
  const match = presets.find(([id, file]) => id === DefaultCharacterId && file === DefaultCharacterFilename)
  if (match === undefined) {
    return Effect.void
  }
  const [characterId] = match
  const provisionError = () =>
    new CharacterLoadError({
      characterId,
      path: directory,
      reason: "无法复制内置默认角色预设文件 default.yml",
    })
  return Effect.gen(function* () {
    const target = join(resolve(directory), DefaultCharacterFilename)
    const targetState = yield* Effect.tryPromise({
      try: () => lstat(target).then(() => "exists" as const),
      catch: (error) => (isNodeCode(error, "ENOENT") ? ("missing" as const) : provisionError()),
    }).pipe(
      Effect.catchIf(
        (reason): reason is "missing" => reason === "missing",
        () => Effect.succeed("missing" as const),
      ),
    )
    if (targetState === "exists") return
    const source = yield* locateBuiltInPresetFile(provisionError)
    yield* Effect.tryPromise({
      try: async () => {
        await mkdir(dataDirectory, { recursive: true })
        await mkdir(directory, { recursive: true })
      },
      catch: provisionError,
    })
    const [realData, realDir] = yield* Effect.tryPromise({
      try: () => Promise.all([realpath(dataDirectory), realpath(directory)]),
      catch: provisionError,
    })
    if (!isInsideOrSame(realData, realDir)) {
      return yield* Effect.fail(provisionError())
    }
    yield* Effect.tryPromise({
      try: () => copyFile(source, join(realDir, DefaultCharacterFilename), constants.COPYFILE_EXCL),
      catch: (error) => (isNodeCode(error, "EEXIST") ? ("exists" as const) : provisionError()),
    }).pipe(
      Effect.catchIf(
        (reason): reason is "exists" => reason === "exists",
        () => Effect.void,
      ),
    )
  })
}
