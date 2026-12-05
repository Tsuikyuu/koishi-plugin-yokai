import { Effect, Layer, Schema, type Semaphore } from "effect"
import { $, type Context } from "koishi"
import { ScheduleNotFound, ScheduleStore, ScheduleStoreError } from "./store"
import { ScheduleId, ScheduleKind, ScheduleState, type ScheduleRun } from "./schedule"
import type {} from "./tables"

const Row = Schema.Struct({
  id: ScheduleId,
  kind: ScheduleKind,
  cron: Schema.String,
  at: Schema.NullOr(Schema.Date),
  timezone: Schema.String,
  payload: Schema.JsonObject,
  nextAt: Schema.NullOr(Schema.Date),
  state: ScheduleState,
  revision: Schema.Int,
})
const decodeRow = (data: unknown, operation: ScheduleStoreError["operation"]) =>
  Schema.decodeUnknownEffect(Row)(data).pipe(Effect.mapError(() => new ScheduleStoreError({ operation })))
const decodeRows = (data: unknown, operation: ScheduleStoreError["operation"]) =>
  Schema.decodeUnknownEffect(Schema.Array(Row))(data).pipe(Effect.mapError(() => new ScheduleStoreError({ operation })))

export const scheduleStoreLayer = (database: Context["database"], serialize: Semaphore.Semaphore["withPermit"]) =>
  Layer.succeed(
    ScheduleStore,
    ScheduleStore.of({
      create: Effect.fn("KoishiScheduleStore.create")(
        function* (input, nextAt) {
          const created = yield* Effect.tryPromise({
            try: () =>
              database.create("yokai_schedule", {
                ...input,
                id: crypto.randomUUID(),
                nextAt,
                state: "enabled",
                revision: 0,
              }),
            catch: () => new ScheduleStoreError({ operation: "create" }),
          })
          return yield* decodeRow(created, "create")
        },
        Effect.uninterruptible,
        serialize,
      ),
      update: Effect.fn("KoishiScheduleStore.update")(
        function* (id, input, nextAt, state) {
          const outcome = yield* Effect.tryPromise({
            try: async () => {
              let found = false
              let updated: unknown
              await database.withTransaction(async (transaction) => {
                const result = await transaction.set("yokai_schedule", { id }, (row) => ({
                  ...input,
                  nextAt,
                  state,
                  revision: $.add(row.revision, 1),
                }))
                if (result.matched === 0) return
                found = true
                const [row] = await transaction.get("yokai_schedule", { id })
                updated = row
              })
              return { found, updated }
            },
            catch: () => new ScheduleStoreError({ operation: "update" }),
          })
          if (!outcome.found) {
            return yield* Effect.fail(new ScheduleNotFound({ scheduleId: id }))
          }
          return yield* decodeRow(outcome.updated, "update")
        },
        Effect.uninterruptible,
        serialize,
      ),
      delete: Effect.fn("KoishiScheduleStore.delete")(
        function* (id) {
          const matched = yield* Effect.tryPromise({
            try: async () => {
              let removed = false
              await database.withTransaction(async (transaction) => {
                const result = await transaction.remove("yokai_schedule", { id })
                if (result.matched === 0) return
                await transaction.set("yokai_schedule_run", { scheduleId: id }, { scheduleId: null })
                removed = true
              })
              return removed
            },
            catch: () => new ScheduleStoreError({ operation: "delete" }),
          })
          if (!matched) {
            return yield* Effect.fail(new ScheduleNotFound({ scheduleId: id }))
          }
        },
        Effect.uninterruptible,
        serialize,
      ),
      cancel: Effect.fn("KoishiScheduleStore.cancel")(
        function* (id) {
          const result = yield* Effect.tryPromise({
            try: () =>
              database.set("yokai_schedule", { id }, (row) => ({
                nextAt: null,
                state: "paused",
                revision: $.add(row.revision, 1),
              })),
            catch: () => new ScheduleStoreError({ operation: "cancel" }),
          })
          if (result.matched === 0) {
            return yield* Effect.fail(new ScheduleNotFound({ scheduleId: id }))
          }
        },
        Effect.uninterruptible,
        serialize,
      ),
      get: Effect.fn("KoishiScheduleStore.get")(
        function* (id) {
          const [row] = yield* Effect.tryPromise({
            try: () => database.get("yokai_schedule", { id }),
            catch: () => new ScheduleStoreError({ operation: "get" }),
          })
          return row === undefined ? undefined : yield* decodeRow(row, "get")
        },
        Effect.uninterruptible,
        serialize,
      ),
      query: Effect.fn("KoishiScheduleStore.query")(
        function* (query) {
          const rawRows = yield* Effect.tryPromise({
            try: () =>
              database.get(
                "yokai_schedule",
                {
                  payload: query.payload,
                  ...(query.id === undefined ? {} : { id: query.id }),
                },
                { sort: { id: "asc" } },
              ),
            catch: () => new ScheduleStoreError({ operation: "query" }),
          })
          const rows = yield* decodeRows(rawRows, "query")
          const matching = rows.filter((row) =>
            JSON.stringify(row.payload)
              .toLowerCase()
              .includes((query.keyword ?? "").toLowerCase()),
          )
          return {
            tasks: matching.slice(query.offset, query.offset + query.limit),
            hasMore: matching.length > query.offset + query.limit,
          }
        },
        Effect.uninterruptible,
        serialize,
      ),
      listDue: Effect.fn("KoishiScheduleStore.listDue")(
        function* (now) {
          const rawRows = yield* Effect.tryPromise({
            try: () =>
              database.get(
                "yokai_schedule",
                { nextAt: { $lte: now, $exists: true } },
                { sort: { nextAt: "asc", id: "asc" } },
              ),
            catch: () => new ScheduleStoreError({ operation: "listDue" }),
          })
          return yield* decodeRows(rawRows, "listDue")
        },
        Effect.uninterruptible,
        serialize,
      ),
      claim: Effect.fn("KoishiScheduleStore.claim")(
        (snapshot, nextAt, now) =>
          Effect.tryPromise({
            try: async () => {
              const scheduledAt = snapshot.nextAt
              if (scheduledAt === null) return undefined
              const run: ScheduleRun = {
                id: crypto.randomUUID(),
                scheduleId: snapshot.id,
                payload: snapshot.payload,
                kind: snapshot.kind,
                cron: snapshot.cron,
                scheduledAt,
              }
              let claimed = false
              await database.withTransaction(async (transaction) => {
                const result = await transaction.set(
                  "yokai_schedule",
                  {
                    id: snapshot.id,
                    revision: snapshot.revision,
                    nextAt: { $lte: now, $exists: true },
                  },
                  { nextAt, state: nextAt === null ? "completed" : "enabled", revision: snapshot.revision + 1 },
                )
                if (result.matched === 0) return
                await transaction.create("yokai_schedule_run", {
                  id: run.id,
                  scheduleId: run.scheduleId,
                  payload: run.payload,
                  scheduledAt,
                  startedAt: now,
                  finishedAt: null,
                  status: "running",
                  outcome: null,
                })
                claimed = true
              })
              return claimed ? run : undefined
            },
            catch: () => new ScheduleStoreError({ operation: "claim" }),
          }),
        Effect.uninterruptible,
        serialize,
      ),
      finish: Effect.fn("KoishiScheduleStore.finish")(
        (id, outcome, now) =>
          Effect.tryPromise({
            try: async () => {
              await database.set("yokai_schedule_run", { id }, { status: outcome.status, outcome, finishedAt: now })
            },
            catch: () => new ScheduleStoreError({ operation: "finish" }),
          }),
        Effect.uninterruptible,
        serialize,
      ),
    }),
  )
