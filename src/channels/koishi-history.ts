import { DateTime, Effect, Layer, Ref, Result, Schema, Semaphore } from "effect"
import { h, Universal, type Context, type Session } from "koishi"
import { Message, Participant, ParticipantId, messageText, type CustomPart, type MessagePart } from "./message"
import { cleanHttpUrl, parseShareElement } from "./share-card"
import { channelIdOf, type ChannelId, type ChannelKey } from "./channel"
import { type ChannelOutboundAction } from "./message-action"
import type { ChannelMediaStore } from "./media"
import { ChannelPlatform, ChannelPlatformError } from "./messaging"
import { KoishiHistoryError, type KoishiHistory } from "./history"
import type { HistoryRow } from "./history-table"
import type {} from "./table"

type BotInstance = Context["bots"][number]

const PlatformHistoryTimeoutMs = 15_000
const PlatformSendTimeoutMs = 30_000
export const MaxRecoveredQuotes = 10

const QuoteMetadataTags: ReadonlySet<string> = new Set(["quote", "user", "author", "member", "channel"])

interface ChannelSyncEntry {
  readonly lock: Semaphore.Semaphore
  readonly syncedToken: string | undefined
}

interface OnlineBotSnapshot {
  readonly sid: string
  readonly platform: string
  readonly selfId: string
  readonly userName: string | undefined
}

interface SyncHints {
  readonly beforeMessageId?: string | undefined
  readonly direct?: boolean | undefined
  readonly guildId?: string | undefined
  readonly referrer?: string | null | undefined
}

interface PreparedHistoryEntry {
  readonly messageId: string
  readonly direct: boolean
  readonly guildId: string | null
  readonly userId: string
  readonly referrer: string | null
  readonly direction: HistoryRow["direction"]
  readonly senderId: Participant["id"]
  readonly senderName: string
  readonly time: Date
  readonly text: string
  readonly parts: Message["parts"]
  readonly quote: string | null
}

export const keyOf = (session: Session): ChannelKey | undefined =>
  session.platform && session.channelId ? { platform: session.platform, channelId: session.channelId } : undefined

// 业务调用方也会传入 Channel，其 id/state 不是历史表字段。
const keyFields = ({ platform, channelId }: ChannelKey) => ({ platform, channelId })

export const encodeAction = (action: ChannelOutboundAction): h.Fragment => [
  ...(action.quote ? [h.quote(action.quote)] : []),
  ...(action.type === "sticker"
    ? [h.image(action.bytes, action.mimeType, { subType: "sticker" })]
    : action.parts.map((part) => (part.type === "text" ? h.text(part.text) : h.at(part.user)))),
]

export interface CustomElementParseContext {
  readonly platform: string
  readonly channelId: string
  readonly rawEvent?: unknown
}

export type CustomElementParser = (
  element: h,
  context: CustomElementParseContext,
) => CustomPart | undefined

interface ActiveCustomElementParser {
  readonly context: CustomElementParseContext
  readonly parse: CustomElementParser
}

// 把 Koishi 消息元素解析为有序片段；图片立即落盘并只保留元数据。
const contentParts = (
  media: ChannelMediaStore["Service"],
  elements: readonly h[],
  custom?: ActiveCustomElementParser,
) =>
  Effect.gen(function* () {
    const parts: MessagePart[] = []
    // 单条消息最多处理固定数量的图片；先占位，再并发落盘，保持原有顺序。
    const pending: Array<{ readonly index: number; readonly source: string; readonly kind: "image" | "sticker" }> = []
    let images = 0
    const walk = (nodes: readonly h[]): Effect.Effect<void> =>
      Effect.forEach(
        nodes,
        (element) =>
          Effect.gen(function* () {
            if (element.type === "quote") return
            if (element.type === "text") {
              const value = element.toString(true)
              if (value !== "") parts.push({ type: "text", text: value })
              return
            }
            if (element.type === "at") {
              const target = element.attrs.id
              if (typeof target !== "string" || target === "") return
              const name = element.attrs.name
              parts.push({
                type: "at",
                target,
                ...(typeof name === "string" && name !== "" ? { name } : {}),
              })
              return
            }
            if (element.type === "face") {
              // 行内小表情只保留语义，不递归下载适配器放在子元素中的兜底图片。
              const id = element.attrs.id
              const rawId = typeof id === "number" ? String(id) : typeof id === "string" ? id : ""
              const faceId = rawId.trim()
              if (faceId === "") return
              const rawName = typeof element.attrs.name === "string" ? element.attrs.name.trim() : ""
              parts.push({
                type: "face",
                id: faceId,
                ...(rawName !== "" ? { name: rawName } : {}),
              })
              return
            }
            if (element.type === "img" || element.type === "image") {
              const source = element.attrs.src ?? element.attrs.url
              const kind = element.attrs.subType === "sticker" ? "sticker" : "image"
              const index = parts.length
              parts.push({ type: "image", kind, unavailable: true })
              if (typeof source === "string" && source !== "" && images < 9) pending.push({ index, source, kind })
              images++
              return
            }
            if (element.type === "a") {
              const before = parts.length
              if (element.children.length > 0) yield* walk(element.children)
              const href = cleanHttpUrl(element.attrs.href)
              if (href !== undefined) {
                const label = parts
                  .slice(before)
                  .flatMap((part) => (part.type === "text" ? [part.text] : []))
                  .join("")
                  .trim()
                if (label === "") parts.push({ type: "text", text: href })
                else if (!label.includes(href)) parts.push({ type: "text", text: ` (${href})` })
              }
              return
            }
            if (custom !== undefined) {
              const parsed = custom.parse(element, custom.context)
              if (parsed !== undefined) {
                parts.push(parsed)
                return
              }
            }
            const shared = parseShareElement(element)
            if (shared !== undefined) {
              parts.push(shared)
              return
            }
            if (QuoteMetadataTags.has(element.type)) return
            if (element.children.length > 0) yield* walk(element.children)
          }),
        { discard: true },
      )
    yield* walk(elements)
    const stored = yield* Effect.forEach(
      pending,
      (item) => media.ingest(item.source).pipe(Effect.map((value) => ({ index: item.index, kind: item.kind, value }))),
      { concurrency: 3 },
    )
    for (const { index, kind, value } of stored) {
      if (value !== undefined) parts[index] = { type: "image", kind, ...value }
    }
    return parts
  })

const sessionElements = (session: Session): readonly h[] =>
  session.elements ?? h.parse(session.content ?? session.event.message?.content ?? "")

const isBlank = (parts: ReadonlyArray<MessagePart>) =>
  parts.length === 0 || parts.every((part) => part.type === "text" && part.text.trim() === "")

const messageFromRow = (row: HistoryRow) =>
  Schema.decodeUnknownEffect(Message)({
    id: row.messageId,
    sender: row.senderId,
    time: row.time.getTime(),
    parts: row.parts ?? [{ type: "text", text: row.text }],
    ...(row.quote ? { quote: row.quote } : {}),
  })

const getProp = (target: unknown, key: string): unknown =>
  typeof target === "object" && target !== null ? Reflect.get(target, key) : undefined

// 只抽取错误类型、系统错误码、HTTP 状态与平台说明；不写回包含 token 的请求 URL。
const describePlatformError = (error: unknown): string => {
  const parts: string[] = []
  if (error instanceof Error) parts.push(error.name)
  let current: unknown = error
  for (let depth = 0; depth < 4 && typeof current === "object" && current !== null; depth++) {
    const code = getProp(current, "code")
    if (typeof code === "string") {
      parts.push(code)
      break
    }
    current = getProp(current, "cause")
  }
  const response = getProp(error, "response")
  const status = getProp(response, "status")
  const data = getProp(response, "data")
  if (typeof status === "number") parts.push(`HTTP ${status}`)
  if (data !== undefined) parts.push(JSON.stringify(data).slice(0, 300))
  return parts.join(" ") || "未知错误"
}

const nonEmptyId = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined

const nonEmptyName = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined

const idOf = (item: Universal.Message): string | undefined => nonEmptyId(item.id ?? item.messageId)

const timeOf = (item: Universal.Message): number | undefined => {
  const raw = item.timestamp ?? item.createdAt
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : undefined
}

const quoteOf = (item: Universal.Message, elements: readonly h[]): string | undefined => {
  const directQuoteId = item.quote === undefined ? undefined : idOf(item.quote)
  if (directQuoteId !== undefined) return directQuoteId
  const quoteElement = elements.find((element) => element.type === "quote")
  return nonEmptyId(quoteElement?.attrs.id)
}

interface InboundQuoteSnapshot {
  readonly id: string
  readonly channelId: string | undefined
  readonly senderId: string | undefined
  readonly senderName: string | undefined
  readonly time: number | undefined
  readonly elements: readonly h[]
  readonly quote: string | undefined
}

const extractSessionQuote = (session: Session, outerElements: readonly h[]): InboundQuoteSnapshot | undefined => {
  const outerQuoteEl = outerElements.find((element) => element.type === "quote")
  const outerQuoteId = nonEmptyId(outerQuoteEl?.attrs.id)
  if (session.quote !== undefined) {
    const directQuoteId = idOf(session.quote)
    const id = directQuoteId ?? outerQuoteId
    if (id === undefined) return undefined
    const rawElements: readonly h[] =
      session.quote.elements ??
      (typeof session.quote.content === "string" && session.quote.content !== ""
        ? h.parse(session.quote.content)
        : directQuoteId === undefined && outerQuoteEl !== undefined
          ? outerQuoteEl.children
          : [])
    const userEl = rawElements.find((el) => el.type === "user" || el.type === "author")
    const memberEl = rawElements.find((el) => el.type === "member")
    const channelEl = rawElements.find((el) => el.type === "channel")
    const elements = rawElements.filter((el) => !QuoteMetadataTags.has(el.type))
    const senderId =
      nonEmptyId(session.quote.user?.id) ??
      nonEmptyId(session.quote.user?.userId) ??
      nonEmptyId(session.quote.member?.user?.id) ??
      nonEmptyId(session.quote.member?.user?.userId) ??
      nonEmptyId(userEl?.attrs.id) ??
      nonEmptyId(userEl?.attrs.userId)
    const senderName =
      nonEmptyName(session.quote.member?.nick) ??
      nonEmptyName(session.quote.member?.name) ??
      nonEmptyName(session.quote.user?.nick) ??
      nonEmptyName(session.quote.user?.name) ??
      nonEmptyName(session.quote.user?.nickname) ??
      nonEmptyName(session.quote.user?.username) ??
      nonEmptyName(memberEl?.attrs.nick) ??
      nonEmptyName(memberEl?.attrs.name) ??
      nonEmptyName(userEl?.attrs.nick) ??
      nonEmptyName(userEl?.attrs.name)
    return {
      id,
      channelId: nonEmptyId(session.quote.channel?.id) ?? nonEmptyId(channelEl?.attrs.id),
      senderId,
      senderName,
      time: timeOf(session.quote),
      elements,
      quote: quoteOf(session.quote, rawElements),
    }
  }
  if (outerQuoteEl === undefined || outerQuoteId === undefined) return undefined
  const userEl = outerQuoteEl.children.find((el) => el.type === "user" || el.type === "author")
  const memberEl = outerQuoteEl.children.find((el) => el.type === "member")
  const channelEl = outerQuoteEl.children.find((el) => el.type === "channel")
  const nestedQuoteEl = outerQuoteEl.children.find((el) => el.type === "quote")
  const rawTime = outerQuoteEl.attrs.timestamp ?? outerQuoteEl.attrs.time
  const parsedTime =
    typeof rawTime === "number"
      ? rawTime
      : typeof rawTime === "string" && rawTime.trim() !== ""
        ? Number(rawTime)
        : Number.NaN
  return {
    id: outerQuoteId,
    channelId: nonEmptyId(channelEl?.attrs.id),
    senderId: nonEmptyId(userEl?.attrs.id) ?? nonEmptyId(userEl?.attrs.userId),
    senderName:
      nonEmptyName(memberEl?.attrs.nick) ??
      nonEmptyName(memberEl?.attrs.name) ??
      nonEmptyName(userEl?.attrs.nick) ??
      nonEmptyName(userEl?.attrs.name),
    time: Number.isFinite(parsedTime) && parsedTime >= 0 ? Math.trunc(parsedTime) : undefined,
    elements: outerQuoteEl.children.filter((el) => !QuoteMetadataTags.has(el.type)),
    quote: nonEmptyId(nestedQuoteEl?.attrs.id),
  }
}

const hasKnownRowSender = (row: Pick<HistoryRow, "direction" | "userId">): boolean =>
  row.direction !== "quoted" || row.userId !== ""

// Satori 规定 getMessageList 返回旧到新升序；若个别适配器按新到旧返回则翻转为正序。
const normalizeChronological = (items: ReadonlyArray<Universal.Message>): ReadonlyArray<Universal.Message> => {
  if (items.length < 2) return items
  const first = items[0]
  const last = items[items.length - 1]
  const firstTime = first === undefined ? undefined : timeOf(first)
  const lastTime = last === undefined ? undefined : timeOf(last)
  return firstTime !== undefined && lastTime !== undefined && firstTime > lastTime ? [...items].reverse() : items
}

// 遇到当前正在实时入站处理的消息立即截断，交由实时流程入库与触发判断。
const truncateBeforeRealtime = (
  items: ReadonlyArray<Universal.Message>,
  channelId: ChannelId,
  beforeMessageId: string | undefined,
  realtimeKeys: ReadonlySet<string>,
): ReadonlyArray<Universal.Message> => {
  const result: Universal.Message[] = []
  for (const item of items) {
    const id = idOf(item)
    if (id !== undefined && (id === beforeMessageId || realtimeKeys.has(`${channelId}:${id}`))) {
      break
    }
    result.push(item)
  }
  return result
}

// 仅选取数据库最新记录之后的新增消息（或空频道的全部近期消息），保持自增主键与时间正序一致。
const selectMissingMessages = (
  candidates: ReadonlyArray<Universal.Message>,
  latest: HistoryRow | undefined,
  existingIds: ReadonlySet<string>,
): ReadonlyArray<Universal.Message> => {
  let slice = candidates
  if (latest !== undefined) {
    let lastKnownIndex = -1
    for (let index = candidates.length - 1; index >= 0; index--) {
      const item = candidates[index]
      const id = item === undefined ? undefined : idOf(item)
      if (id !== undefined && existingIds.has(id)) {
        lastKnownIndex = index
        break
      }
    }
    if (lastKnownIndex >= 0) {
      slice = candidates.slice(lastKnownIndex + 1)
    } else {
      const floorMs = Math.floor(latest.time.getTime() / 1000) * 1000
      slice = candidates.filter((item) => {
        const timestamp = timeOf(item)
        return timestamp !== undefined && timestamp >= floorMs
      })
    }
  }
  const seen = new Set<string>(existingIds)
  const deduplicated: Universal.Message[] = []
  for (const item of slice) {
    const id = idOf(item)
    if (id === undefined || seen.has(id)) continue
    seen.add(id)
    deduplicated.push(item)
  }
  return deduplicated
}

const sameChannel = (left: ChannelKey, right: ChannelKey): boolean =>
  left.platform === right.platform && left.channelId === right.channelId

const readOnlineBot = (bot: BotInstance): Effect.Effect<OnlineBotSnapshot | undefined> =>
  Effect.sync(() =>
    bot.status === Universal.Status.ONLINE && bot.sid && bot.platform && bot.selfId
      ? {
          sid: bot.sid,
          platform: bot.platform,
          selfId: bot.selfId,
          userName: bot.user?.name,
        }
      : undefined,
  )

const fetchRecentMessages = (bot: BotInstance, channelId: string) => {
  const method: unknown = Reflect.get(bot, "getMessageList")
  if (typeof method !== "function") return undefined
  return () => bot.getMessageList(channelId)
}

export const createKoishiHistory = (
  ctx: Context,
  serialize: Semaphore.Semaphore["withPermit"],
  media: ChannelMediaStore["Service"],
  parseCustomElement?: CustomElementParser,
): Effect.Effect<KoishiHistory> =>
  Effect.gen(function* () {
    const syncStates = yield* Ref.make<ReadonlyMap<ChannelId, ChannelSyncEntry>>(new Map())
    const botEpochs = yield* Ref.make<ReadonlyMap<string, number>>(new Map())
    const pendingRealtime = yield* Ref.make<ReadonlySet<string>>(new Set())
    let contextDisposed = false
    yield* Effect.sync(() => {
      ctx.on("dispose", () => {
        contextDisposed = true
      })
    })

    const runPlatformPromise = <A, E>(options: {
      readonly run: () => Promise<A>
      readonly timeoutMs: number
      readonly mapError: (error: unknown) => E
    }): Effect.Effect<A, E> =>
      Effect.tryPromise({
        try: (signal) =>
          new Promise<A>((resolve, reject) => {
            if (contextDisposed) {
              reject({ code: "ECANCELED" })
              return
            }
            if (signal.aborted) {
              reject({ code: "ABORT_ERR" })
              return
            }
            let settled = false
            const timer = setTimeout(() => {
              finish(() => reject({ code: "ETIMEDOUT" }))
            }, options.timeoutMs)
            const disposeHook = ctx.on("dispose", () => {
              contextDisposed = true
              finish(() => reject({ code: "ECANCELED" }))
            })
            const onAbort = () => {
              finish(() => reject({ code: "ABORT_ERR" }))
            }
            const finish = (done: () => void) => {
              if (settled) return
              settled = true
              clearTimeout(timer)
              disposeHook()
              signal.removeEventListener("abort", onAbort)
              done()
            }
            signal.addEventListener("abort", onAbort, { once: true })
            try {
              options.run().then(
                (value) => finish(() => resolve(value)),
                (error: unknown) => finish(() => reject(error)),
              )
            } catch (error) {
              finish(() => reject(error))
            }
          }),
        catch: options.mapError,
      })

    const createFilteredSession = (
      bot: BotInstance,
      buildEvent: (nowMs: number) => Partial<Universal.Event>,
    ): Effect.Effect<Session | undefined> =>
      Effect.gen(function* () {
        const now = yield* DateTime.nowAsDate
        return yield* Effect.sync(() => {
          const session = bot.session(buildEvent(now.getTime()))
          return ctx.filter(session) ? session : undefined
        })
      })

    const commitSynced = (
      bot: BotInstance,
      channelId: ChannelId,
      entry: ChannelSyncEntry,
      sid: string,
      expectedEpoch: number,
    ) =>
      Effect.gen(function* () {
        const stillOnline = yield* readOnlineBot(bot)
        const latestEpoch = (yield* Ref.get(botEpochs)).get(sid) ?? 0
        if (!stillOnline || stillOnline.sid !== sid || latestEpoch !== expectedEpoch) return
        yield* Ref.update(syncStates, (all) =>
          new Map(all).set(channelId, { lock: entry.lock, syncedToken: `${sid}#${expectedEpoch}` }),
        )
      })

    const ensureSynced = Effect.fn("KoishiHistory.ensureSynced")(function* (
      bot: BotInstance,
      key: ChannelKey,
      hints?: SyncHints,
    ) {
      const initialBot = yield* readOnlineBot(bot)
      if (!initialBot) return
      const epoch = (yield* Ref.get(botEpochs)).get(initialBot.sid) ?? 0
      const token = `${initialBot.sid}#${epoch}`
      const id = channelIdOf(key)
      const entry = yield* Ref.modify(
        syncStates,
        (all): readonly [ChannelSyncEntry, ReadonlyMap<ChannelId, ChannelSyncEntry>] => {
          const existing = all.get(id)
          if (existing !== undefined) return [existing, all]
          const created: ChannelSyncEntry = { lock: Semaphore.makeUnsafe(1), syncedToken: undefined }
          return [created, new Map(all).set(id, created)]
        },
      )
      if (entry.syncedToken === token) return

      yield* entry.lock.withPermits(1)(
        Effect.gen(function* () {
          const activeBot = yield* readOnlineBot(bot)
          const currentEpoch = (yield* Ref.get(botEpochs)).get(initialBot.sid) ?? 0
          if (!activeBot || activeBot.sid !== initialBot.sid || currentEpoch !== epoch) return
          const latestState = (yield* Ref.get(syncStates)).get(id) ?? entry
          if (latestState.syncedToken === token) return
          const loadList = yield* Effect.sync(() => fetchRecentMessages(bot, key.channelId))
          if (loadList === undefined) {
            yield* commitSynced(bot, id, latestState, initialBot.sid, epoch)
            return
          }
          const fetched = yield* Effect.result(
            runPlatformPromise({
              run: loadList,
              timeoutMs: PlatformHistoryTimeoutMs,
              mapError: (error) => describePlatformError(error),
            }),
          )
          if (Result.isFailure(fetched)) {
            yield* Effect.logWarning(`拉取近期历史消息失败（${fetched.failure}），跳过本次补齐`)
            yield* commitSynced(bot, id, latestState, initialBot.sid, epoch)
            return
          }
          const rawItems = fetched.success?.data ?? []
          if (rawItems.length === 0) {
            yield* commitSynced(bot, id, latestState, initialBot.sid, epoch)
            return
          }
          const ordered = normalizeChronological(rawItems)
          const realtimeBeforeFetch = yield* Ref.get(pendingRealtime)
          const candidates = truncateBeforeRealtime(ordered, id, hints?.beforeMessageId, realtimeBeforeFetch)
          if (candidates.length === 0) {
            yield* commitSynced(bot, id, latestState, initialBot.sid, epoch)
            return
          }
          const candidateIds = candidates.flatMap((item) => {
            const messageId = idOf(item)
            return messageId === undefined ? [] : [messageId]
          })
          const { channelRow, latest, recentBoundaryRows, existingIds } = yield* Effect.tryPromise({
            try: async () => {
              const channelRow = await ctx.database.getChannel(key.platform, key.channelId, ["assignee", "guildId"])
              const recentRows = await ctx.database.get(
                "yokai_history",
                { ...keyFields(key), direction: { $ne: "quoted" } },
                { sort: { id: "desc" }, limit: 10 },
              )
              const latest = recentRows[0]
              const floorMs = latest === undefined ? undefined : Math.floor(latest.time.getTime() / 1000) * 1000
              const recentBoundaryRows =
                floorMs === undefined
                  ? []
                  : recentRows.filter((row) => Math.floor(row.time.getTime() / 1000) * 1000 >= floorMs)
              const existingRows =
                candidateIds.length === 0
                  ? []
                  : await ctx.database.get(
                      "yokai_history",
                      { ...keyFields(key), messageId: { $in: candidateIds } },
                      { fields: ["messageId"] },
                    )
              return {
                channelRow,
                latest,
                recentBoundaryRows,
                existingIds: new Set(existingRows.map((row) => row.messageId)),
              }
            },
            catch: () => new KoishiHistoryError({ operation: "sync" }),
          }).pipe(Effect.uninterruptible, serialize)

          const matchedKnownId = candidates.some((item) => {
            const candidateId = idOf(item)
            return candidateId !== undefined && existingIds.has(candidateId)
          })
          const boundarySignatures = matchedKnownId
            ? new Set<string>()
            : new Set(
                recentBoundaryRows.map(
                  (row) => `${Math.floor(row.time.getTime() / 1000) * 1000}\n${row.senderId}\n${row.text}`,
                ),
              )
          const missing = selectMissingMessages(candidates, latest, existingIds)
          if (missing.length === 0) {
            yield* commitSynced(bot, id, latestState, initialBot.sid, epoch)
            return
          }

          // 在数据库锁外解析元素与缓存图片，避免网络 I/O 阻塞其他频道读写。
          const prepared: PreparedHistoryEntry[] = []
          for (const item of missing) {
            const rawId = idOf(item)
            const senderRaw = item.user?.id
            const timestamp = timeOf(item)
            if (rawId === undefined || senderRaw === undefined || senderRaw === "" || timestamp === undefined) {
              continue
            }
            const elements = item.elements ?? h.parse(item.content ?? "")
            const customParser =
              parseCustomElement === undefined
                ? undefined
                : { context: { platform: key.platform, channelId: key.channelId }, parse: parseCustomElement }
            const parts = yield* contentParts(media, elements, customParser)
            if (isBlank(parts)) continue
            const quoteRaw = quoteOf(item, elements)
            const decodedMessage = yield* Effect.result(
              Schema.decodeUnknownEffect(Message)({
                id: rawId,
                sender: senderRaw,
                time: timestamp,
                parts,
                ...(quoteRaw !== undefined ? { quote: quoteRaw } : {}),
              }),
            )
            if (Result.isFailure(decodedMessage)) continue
            const fromSelf = senderRaw === activeBot.selfId
            const displayName =
              item.member?.nick ||
              item.member?.name ||
              item.user?.nick ||
              item.user?.name ||
              (fromSelf ? activeBot.userName : undefined) ||
              senderRaw
            const decodedParticipant = yield* Effect.result(
              Schema.decodeUnknownEffect(Participant)({
                id: senderRaw,
                name: displayName,
              }),
            )
            if (Result.isFailure(decodedParticipant)) continue
            const fallbackDirect = latest !== undefined ? latest.direct : (channelRow?.guildId ?? "") === ""
            const direct =
              hints?.direct ??
              (item.channel !== undefined ? item.channel.type === Universal.Channel.Type.DIRECT : fallbackDirect)
            const guildCandidate =
              item.guild?.id || hints?.guildId || channelRow?.guildId || latest?.guildId || undefined
            const guildId = direct ? null : (guildCandidate ?? null)
            const referrer = hints?.referrer !== undefined ? hints.referrer : (latest?.referrer ?? null)
            const text = messageText(decodedMessage.success)
            const secFloorMs = Math.floor(decodedMessage.success.time / 1000) * 1000
            if (boundarySignatures.has(`${secFloorMs}\n${decodedParticipant.success.id}\n${text}`)) {
              continue
            }
            prepared.push({
              messageId: decodedMessage.success.id,
              direct,
              guildId,
              userId: decodedParticipant.success.id,
              referrer,
              direction: fromSelf ? "outgoing" : "incoming",
              senderId: decodedParticipant.success.id,
              senderName: decodedParticipant.success.name,
              time: new Date(decodedMessage.success.time),
              text,
              parts: decodedMessage.success.parts,
              quote: decodedMessage.success.quote ?? null,
            })
          }

          if (prepared.length === 0) {
            yield* commitSynced(bot, id, latestState, initialBot.sid, epoch)
            return
          }

          const realtimeBeforeWrite = yield* Ref.get(pendingRealtime)
          const inserted = yield* Effect.tryPromise({
            try: async () => {
              const stopAt = prepared.findIndex((entry) => realtimeBeforeWrite.has(`${id}:${entry.messageId}`))
              const allowed = stopAt >= 0 ? prepared.slice(0, stopAt) : prepared
              if (allowed.length === 0) return 0
              const existing = await ctx.database.get(
                "yokai_history",
                { ...keyFields(key), messageId: { $in: allowed.map((entry) => entry.messageId) } },
                { fields: ["messageId"] },
              )
              const seen = new Set(existing.map((row) => row.messageId))
              let count = 0
              for (const entry of allowed) {
                if (seen.has(entry.messageId)) continue
                await ctx.database.create("yokai_history", {
                  platform: key.platform,
                  channelId: key.channelId,
                  direct: entry.direct,
                  guildId: entry.guildId,
                  userId: entry.userId,
                  referrer: entry.referrer,
                  direction: entry.direction,
                  messageId: entry.messageId,
                  senderId: entry.senderId,
                  senderName: entry.senderName,
                  time: entry.time,
                  text: entry.text,
                  parts: entry.parts,
                  quote: entry.quote,
                })
                count++
              }
              return count
            },
            catch: () => new KoishiHistoryError({ operation: "sync" }),
          }).pipe(Effect.uninterruptible, serialize)

          if (inserted > 0) {
            yield* Effect.logDebug(`已从平台补齐近期历史消息 ${inserted} 条`)
          }
          yield* commitSynced(bot, id, latestState, initialBot.sid, epoch)
        }),
      )
    })

    const record = Effect.fn("KoishiHistory.record")(
      function* (session: Session, message: Message, participant: Participant, direction: HistoryRow["direction"]) {
        const channelId = session.channelId
        const userId = session.userId
        if (!channelId || !userId) {
          return yield* Effect.fail(new KoishiHistoryError({ operation: "record" }))
        }
        yield* Effect.tryPromise({
          try: () =>
            ctx.database.create("yokai_history", {
              platform: session.platform,
              channelId,
              direct: session.isDirect,
              guildId: session.guildId || null,
              userId,
              referrer: session.event.referrer == null ? null : (JSON.stringify(session.event.referrer) ?? null),
              direction,
              messageId: message.id,
              senderId: participant.id,
              senderName: participant.name,
              time: new Date(message.time),
              text: messageText(message),
              parts: message.parts,
              quote: message.quote ?? null,
            }),
          catch: () => new KoishiHistoryError({ operation: "record" }),
        })
      },
      Effect.uninterruptible,
      serialize,
    )

    interface PreparedFallbackQuote {
      readonly entry: PreparedHistoryEntry
      readonly message: Message
      readonly participant: Participant | undefined
    }

    const prepareQuoteFallback = (
      session: Session,
      key: ChannelKey,
      snapshot: InboundQuoteSnapshot,
    ): Effect.Effect<PreparedFallbackQuote | undefined> =>
      Effect.gen(function* () {
        if (snapshot.channelId !== undefined && snapshot.channelId !== key.channelId) return undefined
        if (snapshot.elements.length === 0) return undefined
        const quoteCustomParser =
          parseCustomElement === undefined
            ? undefined
            : {
                context: { platform: key.platform, channelId: key.channelId },
                parse: parseCustomElement,
              }
        const quoteParts = yield* contentParts(media, snapshot.elements, quoteCustomParser)
        if (isBlank(quoteParts)) return undefined
        const actualSenderId = snapshot.senderId
        const fallbackSenderId = session.selfId === "unknown" ? "unknown-sender" : "unknown"
        const resolvedSenderId = actualSenderId ?? fallbackSenderId
        const fromSelf = actualSenderId !== undefined && actualSenderId === session.selfId
        const botDisplayName = yield* Effect.sync(() => session.bot.user?.name)
        const resolvedSenderName =
          snapshot.senderName ?? (fromSelf ? botDisplayName : undefined) ?? resolvedSenderId
        const decodedMessage = yield* Effect.result(
          Schema.decodeUnknownEffect(Message)({
            id: snapshot.id,
            sender: resolvedSenderId,
            time: snapshot.time ?? 0,
            parts: quoteParts,
            ...(snapshot.quote !== undefined && snapshot.quote !== snapshot.id ? { quote: snapshot.quote } : {}),
          }),
        )
        if (Result.isFailure(decodedMessage)) return undefined
        const decodedParticipant = yield* Effect.result(
          Schema.decodeUnknownEffect(Participant)({
            id: resolvedSenderId,
            name: resolvedSenderName,
          }),
        )
        if (Result.isFailure(decodedParticipant)) return undefined
        const text = messageText(decodedMessage.success)
        return {
          message: decodedMessage.success,
          participant: actualSenderId === undefined ? undefined : decodedParticipant.success,
          entry: {
            messageId: decodedMessage.success.id,
            direct: session.isDirect,
            guildId: session.guildId || null,
            userId: actualSenderId ?? "",
            referrer: null,
            direction: "quoted",
            senderId: decodedParticipant.success.id,
            senderName: decodedParticipant.success.name,
            time: new Date(decodedMessage.success.time),
            text,
            parts: decodedMessage.success.parts,
            quote: decodedMessage.success.quote ?? null,
          },
        }
      })

    const recordIncoming: KoishiHistory["recordIncoming"] = Effect.fn("KoishiHistory.recordIncoming")(
      function* (session) {
        const key = keyOf(session)
        const realtimeTag =
          key !== undefined && session.messageId ? `${channelIdOf(key)}:${session.messageId}` : undefined
        if (realtimeTag !== undefined) {
          yield* Ref.update(pendingRealtime, (current) => new Set([...current, realtimeTag]))
        }
        return yield* Effect.gen(function* () {
          const elements = sessionElements(session)
          const customParser =
            parseCustomElement === undefined || key === undefined
              ? undefined
              : {
                  context: {
                    platform: key.platform,
                    channelId: key.channelId,
                    ...(session.event._data !== undefined ? { rawEvent: session.event._data } : {}),
                  },
                  parse: parseCustomElement,
                }
          const parts = yield* contentParts(media, elements, customParser)
          if (isBlank(parts)) {
            yield* Effect.logDebug("消息无可识别内容，不写入历史")
            return
          }
          if (!key || !session.userId) return yield* Effect.fail(new KoishiHistoryError({ operation: "record" }))
          yield* ensureSynced(session.bot, key, {
            ...(session.messageId ? { beforeMessageId: session.messageId } : {}),
            direct: session.isDirect,
            ...(session.guildId ? { guildId: session.guildId } : {}),
            referrer: session.event.referrer == null ? null : (JSON.stringify(session.event.referrer) ?? null),
          })
          const quoteSnapshot = extractSessionQuote(session, elements)
          const sameQuoteChannel =
            quoteSnapshot !== undefined &&
            (quoteSnapshot.channelId === undefined || quoteSnapshot.channelId === key.channelId)
          const quoteId = sameQuoteChannel ? quoteSnapshot.id : undefined
          const incoming = yield* Schema.decodeUnknownEffect(Message)({
            id: session.messageId,
            sender: session.userId,
            time: session.timestamp,
            parts,
            ...(quoteId !== undefined && quoteId !== session.messageId ? { quote: quoteId } : {}),
          }).pipe(Effect.mapError(() => new KoishiHistoryError({ operation: "record" })))
          const participant = yield* Schema.decodeUnknownEffect(Participant)({
            id: session.userId,
            name: session.event.member?.nick || session.event.user?.name || session.userId,
          }).pipe(Effect.mapError(() => new KoishiHistoryError({ operation: "record" })))
          const botId = yield* Schema.decodeUnknownEffect(ParticipantId)(session.selfId).pipe(
            Effect.mapError(() => new KoishiHistoryError({ operation: "record" })),
          )
          const where = keyFields(key)
          const precheck = yield* Effect.tryPromise({
            try: async () => {
              const existing = await ctx.database.get(
                "yokai_history",
                { ...where, messageId: incoming.id },
                { fields: ["id"], limit: 1 },
              )
              if (existing.length > 0) return { isDuplicate: true, existingQuote: undefined } as const
              const [existingQuote] =
                incoming.quote === undefined
                  ? []
                  : await ctx.database.get(
                      "yokai_history",
                      { ...where, messageId: incoming.quote },
                      { fields: ["senderId", "userId", "direction"], limit: 1 },
                    )
              return { isDuplicate: false, existingQuote } as const
            },
            catch: () => new KoishiHistoryError({ operation: "record" }),
          }).pipe(Effect.uninterruptible, serialize)
          if (precheck.isDuplicate) {
            yield* Effect.logDebug(`消息 ${incoming.id} 已在历史中，视为重复事件`)
            return
          }
          const preparedQuote =
            incoming.quote !== undefined && precheck.existingQuote === undefined && quoteSnapshot !== undefined
              ? yield* prepareQuoteFallback(session, key, quoteSnapshot)
              : undefined
          const channelId = session.channelId
          const userId = session.userId
          if (!channelId || !userId) {
            return yield* Effect.fail(new KoishiHistoryError({ operation: "record" }))
          }
          const committed = yield* Effect.tryPromise({
            try: async () => {
              const existing = await ctx.database.get(
                "yokai_history",
                { ...where, messageId: incoming.id },
                { fields: ["id"], limit: 1 },
              )
              if (existing.length > 0) return { isDuplicate: true, raceQuote: undefined } as const
              let raceQuote: Pick<HistoryRow, "senderId" | "userId" | "direction"> | undefined
              if (preparedQuote !== undefined) {
                const [already] = await ctx.database.get(
                  "yokai_history",
                  { ...where, messageId: preparedQuote.entry.messageId },
                  { fields: ["senderId", "userId", "direction"], limit: 1 },
                )
                if (already !== undefined) {
                  raceQuote = already
                } else {
                  await ctx.database.create("yokai_history", {
                    platform: key.platform,
                    channelId,
                    direct: preparedQuote.entry.direct,
                    guildId: preparedQuote.entry.guildId,
                    userId: preparedQuote.entry.userId,
                    referrer: preparedQuote.entry.referrer,
                    direction: preparedQuote.entry.direction,
                    messageId: preparedQuote.entry.messageId,
                    senderId: preparedQuote.entry.senderId,
                    senderName: preparedQuote.entry.senderName,
                    time: preparedQuote.entry.time,
                    text: preparedQuote.entry.text,
                    parts: preparedQuote.entry.parts,
                    quote: preparedQuote.entry.quote,
                  })
                }
              }
              await ctx.database.create("yokai_history", {
                platform: session.platform,
                channelId,
                direct: session.isDirect,
                guildId: session.guildId || null,
                userId,
                referrer: session.event.referrer == null ? null : (JSON.stringify(session.event.referrer) ?? null),
                direction: "incoming",
                messageId: incoming.id,
                senderId: participant.id,
                senderName: participant.name,
                time: new Date(incoming.time),
                text: messageText(incoming),
                parts: incoming.parts,
                quote: incoming.quote ?? null,
              })
              return { isDuplicate: false, raceQuote } as const
            },
            catch: () => new KoishiHistoryError({ operation: "record" }),
          }).pipe(Effect.uninterruptible, serialize)
          if (committed.isDuplicate) {
            yield* Effect.logDebug(`消息 ${incoming.id} 已在历史中，视为重复事件`)
            return
          }
          const resolvedExistingQuote = precheck.existingQuote ?? committed.raceQuote
          const dbQuoteSenderId =
            resolvedExistingQuote !== undefined && hasKnownRowSender(resolvedExistingQuote)
              ? resolvedExistingQuote.senderId
              : undefined
          const quotedSenderId = dbQuoteSenderId ?? (sameQuoteChannel ? quoteSnapshot?.senderId : undefined)
          return {
            key,
            incoming,
            senderName: participant.name,
            botId,
            direct: session.isDirect,
            quotedBot: quotedSenderId === session.selfId,
          }
        }).pipe(
          Effect.ensuring(
            realtimeTag === undefined
              ? Effect.void
              : Ref.update(pendingRealtime, (current) => {
                  const next = new Set(current)
                  next.delete(realtimeTag)
                  return next
                }),
          ),
        )
      },
    )

    // 与 Koishi 广播一致：由频道受理人选择机器人，再由插件过滤器决定是否参与。
    const sessionFor: KoishiHistory["sessionFor"] = Effect.fn("KoishiHistory.sessionFor")(function* (key, options) {
      const channel = yield* Effect.tryPromise({
        try: () => ctx.database.getChannel(key.platform, key.channelId, ["assignee", "guildId"]),
        catch: () => new KoishiHistoryError({ operation: "session" }),
      }).pipe(Effect.uninterruptible, serialize)
      let bot = yield* Effect.sync(() =>
        channel?.assignee ? ctx.bots[`${key.platform}:${channel.assignee}`] : undefined,
      )
      if (!bot && options?.allowDirectInit === true) {
        const candidates = yield* Effect.sync(() =>
          ctx.bots.filter((item) => item.platform === key.platform && item.status === Universal.Status.ONLINE),
        )
        for (const candidate of candidates) {
          const online = yield* readOnlineBot(candidate)
          if (!online) continue
          const probe = yield* createFilteredSession(candidate, (nowMs) => ({
            type: "message",
            timestamp: nowMs,
            channel: { id: key.channelId, type: Universal.Channel.Type.DIRECT },
            user: { id: online.selfId },
          }))
          if (probe !== undefined) {
            bot = candidate
            break
          }
        }
      }
      if (!bot) return
      const onlineBot = yield* readOnlineBot(bot)
      if (onlineBot) {
        const direct = (channel?.guildId ?? "") === ""
        const probe = yield* createFilteredSession(bot, (nowMs) => ({
          type: "message",
          timestamp: nowMs,
          channel: { id: key.channelId, type: direct ? Universal.Channel.Type.DIRECT : Universal.Channel.Type.TEXT },
          ...(channel?.guildId ? { guild: { id: channel.guildId } } : {}),
          user: { id: onlineBot.selfId },
        }))
        if (probe !== undefined) {
          yield* ensureSynced(bot, key, {
            direct,
            ...(channel?.guildId ? { guildId: channel.guildId } : {}),
          }).pipe(Effect.mapError(() => new KoishiHistoryError({ operation: "session" })))
        }
      }
      const row = yield* Effect.tryPromise({
        try: async () => {
          const [latestIncoming] = await ctx.database.get(
            "yokai_history",
            { ...keyFields(key), direction: "incoming" },
            { sort: { id: "desc" }, limit: 1 },
          )
          return latestIncoming
        },
        catch: () => new KoishiHistoryError({ operation: "session" }),
      }).pipe(Effect.uninterruptible, serialize)
      if (!row) {
        if (options?.allowDirectInit === true && onlineBot) {
          return yield* createFilteredSession(bot, (nowMs) => ({
            type: "message",
            timestamp: nowMs,
            channel: { id: key.channelId, type: Universal.Channel.Type.DIRECT },
            user: { id: onlineBot.selfId },
          }))
        }
        return
      }
      const referrer = yield* Effect.try({
        try: (): unknown => (row.referrer === null ? undefined : JSON.parse(row.referrer)),
        catch: () => new KoishiHistoryError({ operation: "session" }),
      })
      return yield* createFilteredSession(bot, (nowMs) => ({
        type: "message",
        timestamp: nowMs,
        channel: { id: row.channelId, type: row.direct ? Universal.Channel.Type.DIRECT : Universal.Channel.Type.TEXT },
        user: { id: row.userId },
        ...(row.guildId ? { guild: { id: row.guildId } } : {}),
        referrer,
      }))
    })

    const syncBot: KoishiHistory["syncBot"] = Effect.fn("KoishiHistory.syncBot")(function* (bot) {
      const onlineBot = yield* readOnlineBot(bot)
      if (!onlineBot) return
      const { platform, selfId } = onlineBot
      const boundChannels = yield* Effect.tryPromise({
        try: () =>
          ctx.database.get(
            "channel",
            { platform, assignee: selfId, yokaiPreset: { $ne: "" } },
            ["id", "guildId"],
          ),
        catch: () => new KoishiHistoryError({ operation: "sync" }),
      }).pipe(Effect.uninterruptible, serialize)
      for (const row of boundChannels) {
        if (!row.id) continue
        const direct = row.guildId === ""
        const probe = yield* createFilteredSession(bot, (nowMs) => ({
          type: "message",
          timestamp: nowMs,
          channel: { id: row.id, type: direct ? Universal.Channel.Type.DIRECT : Universal.Channel.Type.TEXT },
          ...(row.guildId ? { guild: { id: row.guildId } } : {}),
          user: { id: selfId },
        }))
        if (probe === undefined) continue
        const key: ChannelKey = { platform, channelId: row.id }
        yield* ensureSynced(bot, key, {
          direct,
          ...(row.guildId ? { guildId: row.guildId } : {}),
        }).pipe(Effect.annotateLogs({ channel: channelIdOf(key), trigger: "sync" }))
      }
    })

    const invalidateBot: KoishiHistory["invalidateBot"] = (bot) =>
      Effect.gen(function* () {
        const sid = yield* Effect.sync(() => bot.sid)
        if (!sid) return
        yield* Ref.update(botEpochs, (all) => new Map(all).set(sid, (all.get(sid) ?? 0) + 1))
        yield* Ref.update(syncStates, (all) => {
          let changed = false
          const next = new Map<ChannelId, ChannelSyncEntry>()
          for (const [id, entry] of all) {
            if (entry.syncedToken?.startsWith(`${sid}#`)) {
              changed = true
              next.set(id, { lock: entry.lock, syncedToken: undefined })
            } else {
              next.set(id, entry)
            }
          }
          return changed ? next : all
        })
      })

    const channelPlatform: KoishiHistory["channelPlatform"] = (session) =>
      Layer.succeed(
        ChannelPlatform,
        ChannelPlatform.of({
          history: Effect.fn("KoishiHistory.history")(function* (key, query) {
            const sessionKey = keyOf(session)
            if (!sessionKey || !sameChannel(sessionKey, key)) {
              return yield* Effect.fail(new ChannelPlatformError({ operation: "history", detail: "会话与目标频道不匹配" }))
            }
            const where = keyFields(key)
            const queried = yield* Effect.tryPromise({
              try: async () => {
                let rows: HistoryRow[]
                let incomingRows: ReadonlyArray<HistoryRow>
                if ("beforeMessageId" in query) {
                  const [incoming] = await ctx.database.get(
                    "yokai_history",
                    { ...where, messageId: query.beforeMessageId },
                    { limit: 1 },
                  )
                  if (!incoming) return undefined
                  rows = await ctx.database.get(
                    "yokai_history",
                    { ...where, direction: { $ne: "quoted" }, id: { $lt: incoming.id } },
                    { sort: { id: "desc" }, limit: Math.min(query.limit, 50) },
                  )
                  const batchIds = query.incomingIds ?? [query.beforeMessageId]
                  incomingRows =
                    batchIds.length <= 1
                      ? [incoming]
                      : await ctx.database.get("yokai_history", { ...where, messageId: { $in: [...batchIds] } })
                } else {
                  rows = await ctx.database.get(
                    "yokai_history",
                    { ...where, direction: { $ne: "quoted" }, time: { $lt: new Date(query.beforeTime) } },
                    { sort: { id: "desc" }, limit: Math.min(query.limit, 50) },
                  )
                  incomingRows = []
                }
                const presentIds = new Set<string>([
                  ...rows.map((row) => row.messageId),
                  ...incomingRows.map((row) => row.messageId),
                ])
                const orderedSources = [
                  ...[...incomingRows].sort((left, right) => right.id - left.id),
                  ...rows,
                ]
                const candidateQuoteIds: string[] = []
                const seenQuoteIds = new Set<string>()
                for (const source of orderedSources) {
                  const quoteId = source.quote
                  if (quoteId === null || quoteId === "" || presentIds.has(quoteId) || seenQuoteIds.has(quoteId)) {
                    continue
                  }
                  seenQuoteIds.add(quoteId)
                  candidateQuoteIds.push(quoteId)
                }
                const fetchedQuotes =
                  candidateQuoteIds.length === 0
                    ? []
                    : await ctx.database.get(
                        "yokai_history",
                        { ...where, messageId: { $in: candidateQuoteIds } },
                      )
                return {
                  rows,
                  incomingRows,
                  candidateQuoteIds,
                  fetchedQuotes,
                }
              },
              catch: () => new ChannelPlatformError({ operation: "history" }),
            }).pipe(Effect.uninterruptible, serialize)
            if (queried === undefined) {
              return yield* Effect.fail(new ChannelPlatformError({ operation: "history" }))
            }
            const { rows, incomingRows, candidateQuoteIds, fetchedQuotes } = queried
            const fetchedQuotesById = new Map(fetchedQuotes.map((row) => [row.messageId, row]))
            const quoteSnapshot = extractSessionQuote(session, sessionElements(session))
            const sameQuoteChannel =
              quoteSnapshot !== undefined &&
              (quoteSnapshot.channelId === undefined || quoteSnapshot.channelId === key.channelId)
            const liveFallback =
              sameQuoteChannel &&
              quoteSnapshot !== undefined &&
              candidateQuoteIds.includes(quoteSnapshot.id) &&
              !fetchedQuotesById.has(quoteSnapshot.id)
                ? yield* prepareQuoteFallback(session, key, quoteSnapshot)
                : undefined

            type SelectedQuote =
              | { readonly kind: "row"; readonly row: HistoryRow }
              | { readonly kind: "fallback"; readonly fallback: PreparedFallbackQuote }
            const selectedQuotes: SelectedQuote[] = []
            for (const quoteId of candidateQuoteIds) {
              if (selectedQuotes.length >= MaxRecoveredQuotes) break
              const row = fetchedQuotesById.get(quoteId)
              if (row !== undefined) {
                selectedQuotes.push({ kind: "row", row })
              } else if (liveFallback !== undefined && liveFallback.message.id === quoteId) {
                selectedQuotes.push({ kind: "fallback", fallback: liveFallback })
              }
            }
            selectedQuotes.sort((left, right) => {
              const leftTime = left.kind === "row" ? left.row.time.getTime() : left.fallback.message.time
              const rightTime = right.kind === "row" ? right.row.time.getTime() : right.fallback.message.time
              if (leftTime !== rightTime) return leftTime - rightTime
              const leftOrder = left.kind === "row" ? left.row.id : Number.MAX_SAFE_INTEGER
              const rightOrder = right.kind === "row" ? right.row.id : Number.MAX_SAFE_INTEGER
              return leftOrder - rightOrder
            })

            const messages = yield* Effect.forEach([...rows].reverse(), (row) =>
              messageFromRow(row).pipe(Effect.mapError(() => new ChannelPlatformError({ operation: "history" }))),
            )
            const quotedMessages = yield* Effect.forEach(selectedQuotes, (item) =>
              item.kind === "row"
                ? messageFromRow(item.row).pipe(Effect.mapError(() => new ChannelPlatformError({ operation: "history" })))
                : Effect.succeed(item.fallback.message),
            )
            const botName = yield* Effect.sync(() => session.bot.user?.name || session.selfId)
            const bot = yield* Schema.decodeUnknownEffect(Participant)({
              id: session.selfId,
              name: botName,
            }).pipe(Effect.mapError(() => new ChannelPlatformError({ operation: "history" })))
            const quotedParticipantRows = selectedQuotes.flatMap((item) =>
              item.kind === "row" && hasKnownRowSender(item.row) ? [item.row] : [],
            )
            const fallbackParticipants = selectedQuotes.flatMap((item) =>
              item.kind === "fallback" && item.fallback.participant !== undefined ? [item.fallback.participant] : [],
            )
            const timelineParticipantRows = [
              ...quotedParticipantRows,
              ...[...rows].reverse(),
              ...[...incomingRows].sort((left, right) => left.id - right.id),
            ]
            const decodedParticipants = yield* Effect.forEach(timelineParticipantRows, (row) =>
              Schema.decodeUnknownEffect(Participant)({
                id: row.senderId,
                name: row.senderName,
              }).pipe(Effect.mapError(() => new ChannelPlatformError({ operation: "history" }))),
            )
            const participants = [...fallbackParticipants, ...decodedParticipants]

            let quotedBot: boolean | undefined
            if ("beforeMessageId" in query) {
              const byId = new Map<string, HistoryRow>([
                ...rows.map((row): readonly [string, HistoryRow] => [row.messageId, row]),
                ...incomingRows.map((row): readonly [string, HistoryRow] => [row.messageId, row]),
                ...fetchedQuotes.map((row): readonly [string, HistoryRow] => [row.messageId, row]),
              ])
              const resolvedSenderIds: string[] = []
              for (const incRow of incomingRows) {
                if (incRow.quote === null || incRow.quote === "") continue
                const targetRow = byId.get(incRow.quote)
                const rowSender =
                  targetRow !== undefined && hasKnownRowSender(targetRow) ? targetRow.senderId : undefined
                const fallbackSender =
                  sameQuoteChannel && quoteSnapshot?.id === incRow.quote ? quoteSnapshot.senderId : undefined
                const resolved = rowSender ?? fallbackSender
                if (resolved !== undefined) resolvedSenderIds.push(resolved)
              }
              if (resolvedSenderIds.length > 0) {
                quotedBot = resolvedSenderIds.some((senderId) => senderId === session.selfId)
              }
            }

            return {
              bot,
              participants: [...new Map([...participants, bot].map((p) => [p.id, p])).values()],
              messages,
              ...(quotedMessages.length > 0 ? { quotedMessages } : {}),
              direct: session.isDirect,
              ...(quotedBot === undefined ? {} : { quotedBot }),
            }
          }),
          // 原生发送无法中途撤销：等待当前发送与历史写入落定后再响应回合级中断，插件卸载或超时则立即中止释放。
          send: Effect.fn("KoishiHistory.send")(function* (key, action) {
            const sessionKey = keyOf(session)
            if (!sessionKey || !sameChannel(sessionKey, key)) {
              return yield* Effect.fail(new ChannelPlatformError({ operation: "send", detail: "会话与目标频道不匹配" }))
            }
            const onlineBot = yield* readOnlineBot(session.bot)
            if (!onlineBot) {
              return yield* Effect.fail(new ChannelPlatformError({ operation: "send", detail: "机器人当前不在线" }))
            }
            const fragment = encodeAction(action)
            const ids = yield* runPlatformPromise({
              run: () => session.bot.sendMessage(key.channelId, fragment, session.event.referrer, { session }),
              timeoutMs: PlatformSendTimeoutMs,
              mapError: (error) => new ChannelPlatformError({ operation: "send", detail: describePlatformError(error) }),
            })
            const firstId = ids[0]
            if (typeof firstId !== "string" || firstId === "") {
              return yield* Effect.fail(
                new ChannelPlatformError({ operation: "send", detail: "平台未返回已确认的消息 ID" }),
              )
            }
            const sentAt = (yield* DateTime.nowAsDate).getTime()
            const message = yield* Schema.decodeUnknownEffect(Message)(
              action.type === "sticker"
                ? {
                    id: firstId,
                    sender: onlineBot.selfId,
                    time: sentAt,
                    parts: [
                      {
                        type: "image",
                        kind: "sticker",
                        sha256: action.sha256,
                        mimeType: action.mimeType,
                        byteLength: action.byteLength,
                        summary: action.summary,
                        stickerId: action.stickerId,
                      },
                    ],
                    ...(action.quote ? { quote: action.quote } : {}),
                  }
                : {
                    id: firstId,
                    sender: onlineBot.selfId,
                    time: sentAt,
                    parts: action.parts.map((part) =>
                      part.type === "text" ? part : { type: "at" as const, target: part.user },
                    ),
                    ...(action.quote ? { quote: action.quote } : {}),
                  },
            ).pipe(Effect.mapError(() => new ChannelPlatformError({ operation: "send" })))
            const participant = yield* Schema.decodeUnknownEffect(Participant)({
              id: onlineBot.selfId,
              name: onlineBot.userName || onlineBot.selfId,
            }).pipe(Effect.mapError(() => new ChannelPlatformError({ operation: "send" })))
            yield* record(session, message, participant, "outgoing").pipe(
              Effect.mapError(() => new ChannelPlatformError({ operation: "send" })),
            )
            const quoteTag = action.quote ? `（引用 ${action.quote}）` : ""
            yield* Effect.logDebug(
              action.type === "sticker"
                ? `已发送表情包 [${action.stickerId}]${quoteTag} -> ID ${ids.join(", ")}`
                : `已发送消息${quoteTag} -> ID ${ids.join(", ")}：${messageText(message)}`,
            )
          }, Effect.uninterruptible),
        }),
      )
    return { recordIncoming, sessionFor, syncBot, invalidateBot, channelPlatform }
  })
