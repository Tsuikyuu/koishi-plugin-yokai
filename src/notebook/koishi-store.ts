import { Effect, Layer, Schema, type Semaphore } from "effect"
import type { Context } from "koishi"
import { NotebookStore, NotebookStoreError, NoteNotFound } from "./store"
import { ChannelId } from "../channels/channel"
import { NoteId, type Note } from "./note"
import type { NoteRecord } from "./tables"

const Row = Schema.Struct({
  id: NoteId,
  channelId: ChannelId,
  text: Schema.String,
  createdAt: Schema.Date,
  updatedAt: Schema.Date,
})
const Relation = Schema.Struct({
  sourceId: NoteId,
  targetId: NoteId,
  kind: Schema.Literals(["supplements", "corrects"]),
})
const decodeRow = Schema.decodeUnknownEffect(Row)
const decodeRelations = Schema.decodeUnknownEffect(Schema.Array(Relation))
const literalPattern = (text: string) => new RegExp(text.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))

const hydrate = (
  database: Context["database"],
  data: NoteRecord,
  operation: NotebookStoreError["operation"],
): Effect.Effect<Note, NotebookStoreError> =>
  Effect.gen(function* () {
    const storeError = () => new NotebookStoreError({ operation })
    const row = yield* decodeRow(data).pipe(Effect.mapError(storeError))
    const rawLinks = yield* Effect.tryPromise({
      try: () =>
        database.get("yokai_note_relation", {
          channelId: row.channelId,
          $or: [{ sourceId: row.id }, { targetId: row.id }],
        }),
      catch: storeError,
    })
    const links = yield* decodeRelations(rawLinks).pipe(Effect.mapError(storeError))
    const relations = yield* Effect.forEach(links, (link) =>
      Effect.gen(function* () {
        const direction = link.sourceId === row.id ? ("outgoing" as const) : ("incoming" as const)
        const noteId = direction === "outgoing" ? link.targetId : link.sourceId
        const [target] = yield* Effect.tryPromise({
          try: () => database.get("yokai_note", { id: noteId, channelId: row.channelId }),
          catch: storeError,
        })
        const note = yield* decodeRow(target).pipe(Effect.mapError(storeError))
        return { kind: link.kind, direction, note: { id: note.id, text: note.text, createdAt: note.createdAt } } as const
      }),
    )
    return {
      ...row,
      relations: [...relations].sort(
        (a, b) => a.note.createdAt.getTime() - b.note.createdAt.getTime() || a.note.id.localeCompare(b.note.id),
      ),
    }
  })

export const notebookStoreLayer = (database: Context["database"], serialize: Semaphore.Semaphore["withPermit"]) => {
  const get = (
    channelId: ChannelId,
    noteId: NoteId,
    operation: NotebookStoreError["operation"],
  ): Effect.Effect<Note, NoteNotFound | NotebookStoreError> =>
    Effect.gen(function* () {
      const [row] = yield* Effect.tryPromise({
        try: () => database.get("yokai_note", { id: noteId, channelId }),
        catch: () => new NotebookStoreError({ operation }),
      })
      if (row === undefined) {
        return yield* Effect.fail(new NoteNotFound({ channelId, noteId }))
      }
      return yield* hydrate(database, row, operation)
    })

  return Layer.succeed(
    NotebookStore,
    NotebookStore.of({
      get: Effect.fn("KoishiNotebookStore.get")(
        (channelId, noteId) => get(channelId, noteId, "get"),
        Effect.uninterruptible,
        serialize,
      ),
      add: Effect.fn("KoishiNotebookStore.add")(
        function* (channelId, text, links = []) {
          const id = yield* Schema.decodeUnknownEffect(NoteId)(crypto.randomUUID()).pipe(
            Effect.mapError(() => new NotebookStoreError({ operation: "add" })),
          )
          const now = new Date()
          const missingNoteId = yield* Effect.tryPromise({
            try: async () => {
              let missing: NoteId | undefined
              await database.withTransaction(async (transaction) => {
                for (const link of links) {
                  const [target] = await transaction.get("yokai_note", { id: link.noteId, channelId })
                  if (!target) {
                    missing = link.noteId
                    return
                  }
                }
                await transaction.create("yokai_note", {
                  id,
                  channelId,
                  text,
                  searchText: text.toLowerCase(),
                  createdAt: now,
                  updatedAt: now,
                })
                for (const link of links) {
                  await transaction.create("yokai_note_relation", {
                    channelId,
                    sourceId: id,
                    targetId: link.noteId,
                    kind: link.kind,
                  })
                }
              })
              return missing
            },
            catch: () => new NotebookStoreError({ operation: "add" }),
          })
          if (missingNoteId !== undefined) {
            return yield* Effect.fail(new NoteNotFound({ channelId, noteId: missingNoteId }))
          }
          return yield* get(channelId, id, "add")
        },
        Effect.uninterruptible,
        serialize,
      ),
      query: Effect.fn("KoishiNotebookStore.query")(
        function* (channelId, query) {
          const rows = yield* Effect.tryPromise({
            try: () =>
              database.get(
                "yokai_note",
                {
                  channelId,
                  ...(query.id === undefined ? {} : { id: query.id }),
                  ...(query.keyword ? { searchText: { $regex: literalPattern(query.keyword) } } : {}),
                },
                { sort: { createdAt: "desc", id: "desc" }, offset: query.offset, limit: query.limit + 1 },
              ),
            catch: () => new NotebookStoreError({ operation: "query" }),
          })
          const notes = yield* Effect.forEach(rows.slice(0, query.limit), (row) => hydrate(database, row, "query"))
          return {
            notes,
            hasMore: rows.length > query.limit,
          }
        },
        Effect.uninterruptible,
        serialize,
      ),
    }),
  )
}
