import { createHash } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Effect, Layer, Schema, type Semaphore } from "effect"
import type { Context } from "koishi"
import { CharacterId } from "./character"
import { MaxCharacterStickers, StickerId, type Sticker, type StickerAsset } from "./sticker"
import { CharacterStickers, StickerConflict, StickerNotFound, StickerStoreError } from "./sticker-store"
import type { StickerRecord } from "./sticker-tables"
import { ImageMimeType, MaxImageBytes, detectImageMimeType } from "../media/image"

const Sha256Pattern = /^[0-9a-f]{64}$/

const Row = Schema.Struct({
  characterId: CharacterId,
  id: StickerId,
  sha256: Schema.String.check(Schema.isPattern(Sha256Pattern)),
  mimeType: ImageMimeType,
  byteLength: Schema.Int.check(Schema.isGreaterThan(0)),
  summary: Schema.NonEmptyString,
  createdAt: Schema.Date,
  updatedAt: Schema.Date,
})
const decodeRow = Schema.decodeUnknownEffect(Row)

const toSticker = (
  record: StickerRecord,
  operation: StickerStoreError["operation"],
): Effect.Effect<Sticker, StickerStoreError> =>
  decodeRow(record).pipe(Effect.mapError(() => new StickerStoreError({ operation })))

const persistBytes = (directory: string, sha256: string, bytes: Uint8Array) =>
  Effect.tryPromise({
    try: async () => {
      const path = join(directory, sha256)
      const temporary = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(temporary, bytes, { mode: 0o600 })
      await rename(temporary, path)
    },
    catch: () => new StickerStoreError({ operation: "save" }),
  })

const cleanupUnreferencedFile = (database: Context["database"], directory: string, sha256: string) =>
  Effect.gen(function* () {
    const referenced = yield* Effect.tryPromise({
      try: () => database.get("yokai_sticker", { sha256 }, { fields: ["id"], limit: 1 }),
      catch: () => [{ id: "keep" }],
    }).pipe(Effect.orElseSucceed(() => [{ id: "keep" }]))
    if (referenced.length === 0) {
      yield* Effect.tryPromise({
        try: () => rm(join(directory, sha256), { force: true }),
        catch: () => undefined,
      }).pipe(Effect.ignore)
    }
  })

export const stickerStoreLayer = (
  database: Context["database"],
  serialize: Semaphore.Semaphore["withPermit"],
  directory: string,
) =>
  Layer.succeed(
    CharacterStickers,
    CharacterStickers.of({
      list: Effect.fn("KoishiStickerStore.list")(
        function* (characterId) {
          const rows = yield* Effect.tryPromise({
            try: () =>
              database.get(
                "yokai_sticker",
                { characterId },
                { sort: { createdAt: "asc", id: "asc" } },
              ),
            catch: () => new StickerStoreError({ operation: "list" }),
          })
          return yield* Effect.forEach(rows, (row) => toSticker(row, "list"))
        },
        Effect.uninterruptible,
        serialize,
      ),
      load: Effect.fn("KoishiStickerStore.load")(
        function* (characterId, stickerId) {
          const [row] = yield* Effect.tryPromise({
            try: () => database.get("yokai_sticker", { characterId, id: stickerId }),
            catch: () => new StickerStoreError({ operation: "load" }),
          })
          if (row === undefined) {
            return yield* Effect.fail(new StickerNotFound({ characterId, stickerId }))
          }
          const sticker = yield* toSticker(row, "load")
          const raw = yield* Effect.tryPromise({
            try: () => readFile(join(directory, sticker.sha256)),
            catch: () => new StickerStoreError({ operation: "load", reason: "表情包图片文件缺失或不可读" }),
          })
          return { ...sticker, bytes: new Uint8Array(raw) }
        },
        Effect.uninterruptible,
        serialize,
      ),
      save: Effect.fn("KoishiStickerStore.save")(
        function* (input) {
          const summary = input.summary.trim()
          if (summary === "") {
            return yield* Effect.fail(new StickerStoreError({ operation: "save", reason: "表情包描述不能为空" }))
          }
          if (input.bytes.byteLength === 0 || input.bytes.byteLength > MaxImageBytes) {
            return yield* Effect.fail(new StickerStoreError({ operation: "save", reason: "图片大小超出限制" }))
          }
          const detected = detectImageMimeType(input.bytes)
          if (detected === undefined || detected !== input.mimeType) {
            return yield* Effect.fail(new StickerStoreError({ operation: "save", reason: "图片内容与声明格式不符" }))
          }
          const computed = createHash("sha256").update(input.bytes).digest("hex")
          if (computed !== input.sha256) {
            return yield* Effect.fail(new StickerStoreError({ operation: "save", reason: "图片哈希校验不一致" }))
          }
          yield* persistBytes(directory, computed, input.bytes)
          const now = new Date()
          const conflictReason = yield* Effect.tryPromise({
            try: async () => {
              let conflict: string | undefined
              await database.withTransaction(async (transaction) => {
                const existing = await transaction.get("yokai_sticker", { characterId: input.characterId })
                if (existing.some((row) => row.id === input.id)) {
                  conflict = `表情包 ID ${input.id} 已存在`
                  return
                }
                if (existing.some((row) => row.sha256 === computed)) {
                  conflict = "相同画面的表情包已存在"
                  return
                }
                if (existing.length >= MaxCharacterStickers) {
                  conflict = `角色表情包数量已达上限 ${MaxCharacterStickers}`
                  return
                }
                await transaction.create("yokai_sticker", {
                  characterId: input.characterId,
                  id: input.id,
                  sha256: computed,
                  mimeType: detected,
                  byteLength: input.bytes.byteLength,
                  summary,
                  createdAt: now,
                  updatedAt: now,
                })
              })
              return conflict
            },
            catch: () => new StickerStoreError({ operation: "save" }),
          }).pipe(
            Effect.tapError(() => cleanupUnreferencedFile(database, directory, computed)),
          )
          if (conflictReason !== undefined) {
            yield* cleanupUnreferencedFile(database, directory, computed)
            return yield* Effect.fail(new StickerConflict({ characterId: input.characterId, reason: conflictReason }))
          }
          const [created] = yield* Effect.tryPromise({
            try: () => database.get("yokai_sticker", { characterId: input.characterId, id: input.id }),
            catch: () => new StickerStoreError({ operation: "save" }),
          })
          if (created === undefined) {
            return yield* Effect.fail(new StickerStoreError({ operation: "save" }))
          }
          return yield* toSticker(created, "save")
        },
        Effect.uninterruptible,
        serialize,
      ),
      update: Effect.fn("KoishiStickerStore.update")(
        function* (characterId, stickerId, summary) {
          const trimmed = summary.trim()
          if (trimmed === "") {
            return yield* Effect.fail(new StickerStoreError({ operation: "update", reason: "表情包描述不能为空" }))
          }
          const now = new Date()
          const found = yield* Effect.tryPromise({
            try: async () => {
              let matched = false
              await database.withTransaction(async (transaction) => {
                const [existing] = await transaction.get("yokai_sticker", { characterId, id: stickerId })
                if (existing === undefined) return
                await transaction.set("yokai_sticker", { characterId, id: stickerId }, { summary: trimmed, updatedAt: now })
                matched = true
              })
              return matched
            },
            catch: () => new StickerStoreError({ operation: "update" }),
          })
          if (!found) {
            return yield* Effect.fail(new StickerNotFound({ characterId, stickerId }))
          }
          const [updated] = yield* Effect.tryPromise({
            try: () => database.get("yokai_sticker", { characterId, id: stickerId }),
            catch: () => new StickerStoreError({ operation: "update" }),
          })
          if (updated === undefined) {
            return yield* Effect.fail(new StickerStoreError({ operation: "update" }))
          }
          return yield* toSticker(updated, "update")
        },
        Effect.uninterruptible,
        serialize,
      ),
      remove: Effect.fn("KoishiStickerStore.remove")(
        function* (characterId, stickerId) {
          const outcome = yield* Effect.tryPromise({
            try: async () => {
              let found = false
              let orphanSha256: string | undefined
              await database.withTransaction(async (transaction) => {
                const [existing] = await transaction.get("yokai_sticker", { characterId, id: stickerId })
                if (existing === undefined) return
                found = true
                await transaction.remove("yokai_sticker", { characterId, id: stickerId })
                const remaining = await transaction.get(
                  "yokai_sticker",
                  { sha256: existing.sha256 },
                  { fields: ["id"], limit: 1 },
                )
                if (remaining.length === 0) orphanSha256 = existing.sha256
              })
              return { found, orphanSha256 }
            },
            catch: () => new StickerStoreError({ operation: "remove" }),
          })
          if (!outcome.found) {
            return yield* Effect.fail(new StickerNotFound({ characterId, stickerId }))
          }
          const orphanSha256 = outcome.orphanSha256
          if (orphanSha256 !== undefined) {
            yield* Effect.tryPromise({
              try: () => rm(join(directory, orphanSha256), { force: true }),
              catch: () => undefined,
            }).pipe(Effect.ignore)
          }
        },
        Effect.uninterruptible,
        serialize,
      ),
    }),
  )
