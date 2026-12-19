import { Effect, Layer, Ref, Schema, Semaphore } from "effect"
import type { CharacterId } from "./character"
import type { CharacterPreset } from "./preset"
import { CharacterRoutine, CharacterRoutineError } from "./routine"
import { buildRoutineContext } from "./routine-prompt"
import { CharacterRoutines } from "./routines"
import type { ModelGateway } from "../models/gateway"
import type { ModelError } from "../models/model"

export interface RoutineGeneratorDeps {
  readonly loadPreset: (id: CharacterId) => Effect.Effect<CharacterPreset, CharacterRoutineError>
  readonly resolveGateway: () => Effect.Effect<ModelGateway["Service"], ModelError | CharacterRoutineError>
  readonly timezone: string
}

export const CharacterRoutinesLive = (deps: RoutineGeneratorDeps) =>
  Layer.effect(
    CharacterRoutines,
    Effect.gen(function* () {
      const routines = yield* Ref.make<ReadonlyMap<CharacterId, CharacterRoutine>>(new Map())
      const gate = yield* Semaphore.make(1)

      const generateFor = Effect.fn("CharacterRoutines.generate")(function* (id: CharacterId) {
        const preset = yield* deps.loadPreset(id)
        const model = yield* deps.resolveGateway().pipe(
          Effect.mapError((error) =>
            error._tag === "CharacterRoutineError"
              ? error
              : new CharacterRoutineError({ reason: `角色「${preset.character.name}」日程生成失败（模型错误：${error.kind}）` }),
          ),
        )
        return yield* Effect.gen(function* () {
          yield* Effect.logDebug(`正在生成角色 ${preset.character.id}（${preset.character.name}）日常时间表`)
          const output = yield* model.generate(buildRoutineContext(preset, deps.timezone)).pipe(
            Effect.mapError(
              (error) =>
                new CharacterRoutineError({
                  reason: `角色「${preset.character.name}」日程生成失败（模型错误：${error.kind}）`,
                }),
            ),
          )
          const reason = `角色「${preset.character.name}」的日程必须是连续覆盖 00:00–24:00 的分钟级 JSON 时间表`
          if (output.toolCalls !== undefined) return yield* Effect.fail(new CharacterRoutineError({ reason }))
          const routine = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(CharacterRoutine), {
            onExcessProperty: "error",
          })(output.text).pipe(Effect.mapError(() => new CharacterRoutineError({ reason })))
          yield* Effect.logDebug(`角色 ${preset.character.id} 日常时间表生成完成（${routine.entries.length} 个时段）`)
          return routine
        }).pipe(Effect.annotateLogs({ character: preset.character.id, trigger: "routine-init" }))
      })

      return CharacterRoutines.of({
        get: Effect.fn("CharacterRoutines.get")(function* (id) {
          const cached = (yield* Ref.get(routines)).get(id)
          if (cached !== undefined) return cached
          return yield* gate.withPermit(
            Effect.gen(function* () {
              const retry = (yield* Ref.get(routines)).get(id)
              if (retry !== undefined) return retry
              const generated = yield* generateFor(id)
              yield* Ref.update(routines, (current) => {
                const next = new Map(current)
                next.set(id, generated)
                return next
              })
              return generated
            }),
          )
        }),
        update: Effect.fn("CharacterRoutines.update")(function* (id, routine) {
          const updated = yield* Ref.modify(routines, (current) => {
            if (!current.has(id)) return [false, current] as const
            const next = new Map(current)
            next.set(id, routine)
            return [true, next] as const
          })
          if (!updated) {
            return yield* Effect.fail(new CharacterRoutineError({ reason: `角色「${id}」尚未生成日常时间表` }))
          }
        }),
      })
    }),
  )
