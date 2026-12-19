import { Schema } from "effect"
import { CharacterId } from "../characters/character"

const NonEmpty = Schema.String.check(Schema.isNonEmpty())
const TimeZone = NonEmpty.check(
  Schema.makeFilter((timeZone) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone })
      return true
    } catch {
      return false
    }
  }),
)

const PositiveNumber = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0))
const NonNegativeNumber = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))
const ProbabilityCeiling = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThan(0),
  Schema.isLessThanOrEqualTo(1),
)

export const ProactiveProbeConfig = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  cooldownSeconds: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  maxBackoffShift: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 16 }))),
  halfLifeSeconds: Schema.optionalKey(PositiveNumber),
  activeWindowSeconds: Schema.optionalKey(PositiveNumber),
  idleResetSeconds: Schema.optionalKey(NonNegativeNumber),
  midpointHeat: Schema.optionalKey(PositiveNumber),
  steepness: Schema.optionalKey(PositiveNumber),
  maxProbability: Schema.optionalKey(ProbabilityCeiling),
  soloDelta: Schema.optionalKey(NonNegativeNumber),
  duoDelta: Schema.optionalKey(NonNegativeNumber),
  crowdDelta: Schema.optionalKey(NonNegativeNumber),
  soloImageBonus: Schema.optionalKey(NonNegativeNumber),
  groupImageBonus: Schema.optionalKey(NonNegativeNumber),
  echoBonus: Schema.optionalKey(NonNegativeNumber),
})
export type ProactiveProbeConfig = typeof ProactiveProbeConfig.Type

export const ModelId = NonEmpty.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]*\/[^\s/]+(?:\/[^\s/]+)*$/))

export const AppConfig = Schema.Struct({
  version: Schema.Literal(1),
  debug: Schema.optionalKey(Schema.Boolean),
  timezone: Schema.optionalKey(TimeZone),
  models: Schema.Struct({
    default: Schema.optional(Schema.Union([Schema.Literal(""), ModelId])),
  }),
  characters: Schema.Struct({
    directory: NonEmpty,
    presets: Schema.Record(CharacterId, NonEmpty),
  }),
  roleplay: Schema.Struct({
    character: CharacterId,
    routineEnabled: Schema.optionalKey(Schema.Boolean),
    webAccess: Schema.optionalKey(Schema.Boolean),
    triggerOnAt: Schema.optionalKey(Schema.Boolean),
    triggerOnQuote: Schema.optionalKey(Schema.Boolean),
    triggerOnName: Schema.optionalKey(Schema.Boolean),
    triggerOnNamePrefix: Schema.optionalKey(Schema.Boolean),
    debounceMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    maxDebounceMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    proactive: Schema.optionalKey(ProactiveProbeConfig),
  }),
})
export type AppConfig = typeof AppConfig.Type
