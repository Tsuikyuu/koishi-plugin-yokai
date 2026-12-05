import { Effect, Layer, Schema, type Semaphore } from "effect"
import type { Context } from "koishi"
import { ChannelNotFound, ChannelStore, ChannelStoreError } from "./store"
import { channelIdOf, type Channel, type ChannelKey } from "./channel"
import { CharacterId } from "../characters/character"
import { CharacterState } from "../characters/state"
import type {} from "./table"

const Row = Schema.Struct({
  yokaiPreset: CharacterId,
  yokaiState: CharacterState,
})
const decodeRow = Schema.decodeUnknownEffect(Row)
const where = (key: ChannelKey) => ({ platform: key.platform, id: key.channelId })
const decodeChannel = (
  key: ChannelKey,
  data: unknown,
  operation: ChannelStoreError["operation"],
): Effect.Effect<Channel, ChannelStoreError> =>
  decodeRow(data).pipe(
    Effect.map((row) => ({
      platform: key.platform,
      channelId: key.channelId,
      id: channelIdOf(key),
      presetId: row.yokaiPreset,
      state: row.yokaiState,
    })),
    Effect.mapError(() => new ChannelStoreError({ operation })),
  )

export const channelStoreLayer = (database: Context["database"], serialize: Semaphore.Semaphore["withPermit"]) =>
  Layer.succeed(
    ChannelStore,
    ChannelStore.of({
      find: Effect.fn("KoishiChannelStore.find")(
        function* (key) {
          const [row] = yield* Effect.tryPromise({
            try: () => database.get("channel", where(key), ["yokaiPreset", "yokaiState"]),
            catch: () => new ChannelStoreError({ operation: "find" }),
          })
          return row?.yokaiPreset ? yield* decodeChannel(key, row, "find") : undefined
        },
        Effect.uninterruptible,
        serialize,
      ),
      bind: Effect.fn("KoishiChannelStore.bind")(
        function* (key, presetId, state) {
          const result = yield* Effect.tryPromise({
            try: () => database.set("channel", where(key), { yokaiPreset: presetId, yokaiState: state }),
            catch: () => new ChannelStoreError({ operation: "bind" }),
          })
          if (result.matched === 0) {
            return yield* Effect.fail(new ChannelNotFound({ channelId: channelIdOf(key) }))
          }
          return yield* decodeChannel(key, { yokaiPreset: presetId, yokaiState: state }, "bind")
        },
        Effect.uninterruptible,
        serialize,
      ),
      listPresetIds: Effect.fn("KoishiChannelStore.listPresetIds")(
        function* () {
          const rows = yield* Effect.tryPromise({
            try: () => database.get("channel", { yokaiPreset: { $ne: "" } }, ["yokaiPreset"]),
            catch: () => new ChannelStoreError({ operation: "listPresetIds" }),
          })
          const ids = yield* Effect.forEach(rows, (row) => Schema.decodeUnknownEffect(CharacterId)(row.yokaiPreset)).pipe(
            Effect.mapError(() => new ChannelStoreError({ operation: "listPresetIds" })),
          )
          return [...new Set(ids)]
        },
        Effect.uninterruptible,
        serialize,
      ),
      setState: Effect.fn("KoishiChannelStore.setState")(
        function* (key, state) {
          const result = yield* Effect.tryPromise({
            try: () => database.set("channel", where(key), { yokaiState: state }),
            catch: () => new ChannelStoreError({ operation: "setState" }),
          })
          if (result.matched === 0) {
            return yield* Effect.fail(new ChannelNotFound({ channelId: channelIdOf(key) }))
          }
        },
        Effect.uninterruptible,
        serialize,
      ),
    }),
  )
