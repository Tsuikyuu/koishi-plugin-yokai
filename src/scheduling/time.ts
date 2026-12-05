import { Cron } from "croner"
import { Effect } from "effect"
import { InvalidSchedule } from "./schedule"

const invalidCron = () => new InvalidSchedule({ reason: "schedule 必须包含有效五段或六段 cron、时区和可达的下次时间" })

// 5 段沿用 Unix cron；6 段使用 EventBridge 字段顺序：分 时 日 月 周 年。
// 6 段必须用 ? 空出日或周，年份支持单个值、范围、列表和步进。
const normalize = (expression: string): { readonly pattern: string; readonly domAndDow: boolean } | undefined => {
  const fields = expression.trim().split(/\s+/u)
  if (fields.length === 5) return { pattern: `0 ${fields.join(" ")} *`, domAndDow: false }
  if (fields.length !== 6) return undefined
  if (fields[2] !== "?" && fields[4] !== "?") return undefined
  return { pattern: `0 ${fields.join(" ")}`, domAndDow: true }
}

// 返回 null 表示表达式在可搜索范围内没有下一次触发。
export const nextScheduleTime = (
  expression: string,
  timezone: string,
  now: Date,
): Effect.Effect<Date | null, InvalidSchedule> => {
  const normalized = normalize(expression)
  if (normalized === undefined) {
    return Effect.fail(invalidCron())
  }
  return Effect.try({
    try: () => {
      const job = new Cron(normalized.pattern, { timezone, mode: "7-part", domAndDow: normalized.domAndDow })
      try {
        return job.nextRun(now)
      } finally {
        job.stop()
      }
    },
    catch: invalidCron,
  })
}
