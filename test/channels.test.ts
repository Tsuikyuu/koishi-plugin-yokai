import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import { Effect, Exit, Layer, Schema, Semaphore } from "effect"
import { Bot, Context, h, Universal, type Session } from "koishi"
import sqlite from "@koishijs/plugin-database-sqlite"
import { channelIdOf, type Channel, type ChannelKey } from "../src/channels/channel"
import { CharacterId } from "../src/characters/character"
import { CharacterPreset } from "../src/characters/preset"
import { CharacterCatalogStatic } from "../src/characters/static-catalog"
import { CharacterStickers } from "../src/characters/sticker-store"
import { ChannelMediaStore, type StoredMedia } from "../src/channels/media"
import { MessageAction } from "../src/channels/message-action"
import { ChannelPlatform } from "../src/channels/messaging"
import { createKoishiHistory, encodeAction, MaxRecoveredQuotes } from "../src/channels/koishi-history"
import { registerHistoryModel } from "../src/channels/register-history"
import { registerChannelModel } from "../src/channels/register-table"
import { ChannelRoleplay } from "../src/dialogue/dialogue"
import { ChannelRoleplayLive } from "../src/dialogue/execute"
import { triggerTargetFromHistory } from "../src/dialogue/match-trigger"
import { ChannelTriggersLive } from "../src/dialogue/next-reply/track-triggers"
import { messageXml } from "../src/dialogue/context/xml"
import { makeExtensionRegistry } from "../src/extensions/memory-registry"
import { ExtensionRegistry } from "../src/extensions/registry"
import { ModelGateway } from "../src/models/gateway"
import type { ModelInput, ModelOutput } from "../src/models/model"
import { databaseLayer } from "../src/runtime/database"
import { registerModels } from "../src/runtime/register-models"

interface Sent {
  readonly channelId: string
  readonly content: string
  readonly direct: boolean | undefined
  readonly guildId: string | undefined
  readonly referrer: unknown
}

// Bot<KoishiContext> hits an upstream invariant generic constraint under strict
// optional fields. Native registration gives us the framework's actual Bot type.
const addBot = (ctx: Context, id: string, sent: Sent[], disposers: Array<() => void>) => {
  let registered: Context["bots"][number] | undefined
  const fork = ctx.plugin((botContext) => {
    const created: unknown = Reflect.construct(Bot, [botContext, {}, "test-platform"])
    assert.ok(created instanceof Bot)
    const bot = botContext.bots.find((candidate) => candidate.sn === created.sn)
    assert.ok(bot)
    bot.user = { id, name: "Yokai" }
    bot.online()
    bot.sendMessage = async (channelId, content, referrer, options) => {
      sent.push({
        channelId,
        content: h.normalize(content).join(""),
        direct: options?.session?.isDirect,
        guildId: options?.session?.guildId,
        referrer,
      })
      return [`sent-${sent.length}`]
    }
    registered = bot
  })
  assert.ok(fork)
  disposers.push(() => fork.dispose())
  assert.ok(registered)
  return registered
}

const fixture = async () => {
  const app = new Context()
  app.plugin(sqlite, { path: ":memory:" })
  registerChannelModel(app)
  registerHistoryModel(app)
  const sent: Sent[] = []
  const disposers: Array<() => void> = []
  const bot = addBot(app, "bot", sent, disposers)
  let enabled = true
  const scope = app.intersect(() => enabled)
  await app.start()
  // Koishi 中间件在接收消息时建档并指定受理人；这里直接准备频道记录。
  const assign = (channelId: string) => app.database.createChannel("test-platform", channelId, { assignee: "bot" })
  // 文本历史不需要媒体目录；图片用例单独覆盖媒体存储。
  const media = {
    ingest: () => Effect.succeed(undefined),
    read: () => Effect.succeed(undefined),
  }
  const history = await Effect.runPromise(
    Effect.gen(function* () {
      const lock = yield* Semaphore.make(1)
      return yield* createKoishiHistory(scope, lock.withPermit, media)
    }),
  )
  const incoming = (id: string, direct = false, userId = "human", channelId = "room"): Session =>
    bot.session({
      type: "message",
      timestamp: 1000 + Number(id.replace(/\D/g, "") || "0"),
      user: { id: userId, name: "Human" },
      channel: { id: channelId, type: direct ? Universal.Channel.Type.DIRECT : Universal.Channel.Type.TEXT },
      ...(direct ? {} : { guild: { id: "guild" } }),
      message: { id, content: `Message ${id}` },
      referrer: { source: "native-referrer" },
    })
  return {
    app,
    bot,
    history,
    incoming,
    assign,
    sent,
    enable: (value: boolean) => {
      enabled = value
    },
    addBot: () => addBot(app, "bot", sent, disposers),
    close: async () => {
      for (const dispose of [...disposers].reverse()) dispose()
      await app.lifecycle.flush()
      await app.stop()
    },
  }
}

const action = Schema.decodeSync(MessageAction)({ type: "message", parts: [{ type: "text", text: "Hello" }] })
const channelFor = (key: ChannelKey): Channel => ({
  ...key,
  id: channelIdOf(key),
  presetId: Schema.decodeSync(CharacterId)("default"),
  state: { emotion: "calm", condition: "well", activity: "reading", short_memory: "" },
})

test("incoming history excludes duplicate events and the triggering participant message", async () => {
  const f = await fixture()
  try {
    const first = await Effect.runPromise(f.history.recordIncoming(f.incoming("m1")))
    assert.ok(first)
    const session = f.incoming("m2")
    const second = await Effect.runPromise(f.history.recordIncoming(session))
    assert.ok(second)
    const boundChannel = channelFor(second.key)
    const view = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ChannelPlatform).history(boundChannel, { beforeMessageId: second.incoming.id, limit: 50 })
      }).pipe(Effect.provide(f.history.channelPlatform(session))),
    )
    assert.deepEqual(
      view.messages.map((message) => message.id),
      ["m1"],
    )
    assert.equal(view.participants.find((person) => person.id === "human")?.name, "Human")
    assert.equal(view.bot.id, "bot")
    assert.equal(await Effect.runPromise(f.history.recordIncoming(session)), undefined)
    assert.equal((await f.app.database.get("yokai_history", {})).length, 2)
  } finally {
    await f.close()
  }
})

test("native sessions preserve private, guild and referrer metadata when delivering replies", async () => {
  const f = await fixture()
  try {
    const groupSession = f.incoming("group", false, "human", "same-id")
    const privateSession = f.incoming("private", true, "human", "private:human")
    const group = await Effect.runPromise(f.history.recordIncoming(groupSession))
    const direct = await Effect.runPromise(f.history.recordIncoming(privateSession))
    assert.ok(group && direct)
    await f.assign("private:human")
    for (const [session, event] of [
      [groupSession, group],
      [privateSession, direct],
    ] as const) {
      const boundChannel = channelFor(event.key)
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* (yield* ChannelPlatform).send(boundChannel, action)
        }).pipe(Effect.provide(f.history.channelPlatform(session))),
      )
    }
    assert.deepEqual(f.sent, [
      {
        channelId: "same-id",
        content: "Hello",
        direct: false,
        guildId: "guild",
        referrer: { source: "native-referrer" },
      },
      {
        channelId: "private:human",
        content: "Hello",
        direct: true,
        guildId: undefined,
        referrer: { source: "native-referrer" },
      },
    ])
    const restored = await Effect.runPromise(f.history.sessionFor(direct.key))
    assert.ok(restored)
    assert.equal(restored.isDirect, true)
    assert.equal(restored.channelId, "private:human")
    assert.deepEqual(restored.event.referrer, { source: "native-referrer" })
    assert.equal((await f.app.database.get("yokai_history", { direction: "outgoing" })).length, 2)
  } finally {
    await f.close()
  }
})

test("scheduled sessions use the Koishi assignee bot and Koishi filters", async () => {
  const f = await fixture()
  try {
    const received = await Effect.runPromise(f.history.recordIncoming(f.incoming("m1")))
    assert.ok(received)
    assert.equal(await Effect.runPromise(f.history.sessionFor(received.key)), undefined)
    await f.assign("room")
    assert.ok(await Effect.runPromise(f.history.sessionFor(received.key)))
    f.enable(false)
    assert.equal(await Effect.runPromise(f.history.sessionFor(received.key)), undefined)
    f.enable(true)
    await f.bot.dispose()
    assert.equal(await Effect.runPromise(f.history.sessionFor(received.key)), undefined)
    const replacement = f.addBot()
    const reconnected = await Effect.runPromise(f.history.sessionFor(received.key))
    assert.ok(reconnected)
    assert.equal(reconnected.bot.sn, replacement.sn)
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* ChannelPlatform).send(received.key, action)
      }).pipe(Effect.provide(f.history.channelPlatform(reconnected))),
    )
    assert.equal(f.sent.length, 1)
  } finally {
    await f.close()
  }
})

test("failed or unconfirmed native sends never enter participant history", async () => {
  const f = await fixture()
  try {
    const session = f.incoming("m1")
    const received = await Effect.runPromise(f.history.recordIncoming(session))
    assert.ok(received)
    const send = Effect.gen(function* () {
      yield* (yield* ChannelPlatform).send(received.key, action)
    }).pipe(Effect.provide(f.history.channelPlatform(session)))
    f.bot.sendMessage = async () => {
      throw new Error("transport failed")
    }
    assert.equal(Exit.isFailure(await Effect.runPromiseExit(send)), true)
    f.bot.sendMessage = async () => []
    assert.equal(Exit.isFailure(await Effect.runPromiseExit(send)), true)
    const rows = await f.app.database.get("yokai_history", {})
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.text, "Message m1")
  } finally {
    await f.close()
  }
})

test("message and scheduled contexts select the correct chronological participant window", async () => {
  const f = await fixture()
  try {
    for (let id = 0; id < 60; id++) await Effect.runPromise(f.history.recordIncoming(f.incoming(`m${id}`)))
    const session = f.incoming("m60")
    const received = await Effect.runPromise(f.history.recordIncoming(session))
    assert.ok(received)
    const [messageView, scheduledView] = await Effect.runPromise(
      Effect.gen(function* () {
        const platform = yield* ChannelPlatform
        return [
          yield* platform.history(received.key, { beforeMessageId: received.incoming.id, limit: 50 }),
          yield* platform.history(received.key, { beforeTime: 1040, limit: 50 }),
        ] as const
      }).pipe(Effect.provide(f.history.channelPlatform(session))),
    )
    assert.equal(messageView.messages.length, 50)
    assert.equal(messageView.messages[0]?.id, "m10")
    assert.equal(messageView.messages.at(-1)?.id, "m59")
    assert.equal(scheduledView.messages.length, 40)
    assert.equal(scheduledView.messages[0]?.id, "m0")
    assert.equal(scheduledView.messages.at(-1)?.id, "m39")
  } finally {
    await f.close()
  }
})

test("cancellation waits for a submitted native send to settle and prevents the following action", async () => {
  const f = await fixture()
  try {
    const session = f.incoming("m1")
    const received = await Effect.runPromise(f.history.recordIncoming(session))
    assert.ok(received)
    let deliver: ((ids: string[]) => void) | undefined
    const delivery = new Promise<string[]>((resolve) => {
      deliver = resolve
    })
    let notifyStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve
    })
    let calls = 0
    f.bot.sendMessage = () => {
      calls++
      notifyStarted?.()
      return delivery
    }
    const controller = new AbortController()
    const executing = Effect.runPromiseExit(
      Effect.gen(function* () {
        const platform = yield* ChannelPlatform
        yield* platform.send(received.key, action)
        yield* platform.send(received.key, action)
      }).pipe(Effect.provide(f.history.channelPlatform(session))),
      { signal: controller.signal },
    )
    await started
    controller.abort()
    assert.ok(deliver)
    deliver(["confirmed-first"])
    const exit = await executing
    assert.equal(Exit.isFailure(exit), true)
    assert.equal(calls, 1)
    const rows = await f.app.database.get("yokai_history", { direction: "outgoing" })
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.messageId, "confirmed-first")
  } finally {
    await f.close()
  }
})

test("model text stays plain text while an explicit quote remains a native quote", () => {
  const quoted = Schema.decodeSync(MessageAction)({
    type: "message",
    parts: [
      {
        type: "text",
        text: '<at id="all"/> & <image src="https://example.invalid/secret"/>',
      },
    ],
    quote: 'quoted"id',
  })
  const elements = h.parse(h.normalize(encodeAction(quoted)).join(""))
  assert.deepEqual(
    elements.map((element) => element.type),
    ["quote", "text"],
  )
  const firstPart = quoted.parts[0]
  assert.ok(firstPart && firstPart.type === "text")
  assert.equal(elements[0]?.attrs.id, quoted.quote)
  assert.equal(elements[1]?.toString(true), firstPart.text)
})

test("empty channel backfills recent platform history once before recording the first incoming message", async () => {
  const f = await fixture()
  try {
    let listCalls = 0
    f.bot.getMessageList = async (channelId) => {
      listCalls++
      assert.equal(channelId, "room")
      return {
        data: [
          {
            id: "old-human",
            content: "大家早",
            timestamp: 900,
            user: { id: "alice", name: "Alice" },
            channel: { id: "room", type: Universal.Channel.Type.TEXT },
            guild: { id: "guild" },
          },
          {
            id: "old-bot",
            content: "早呀",
            timestamp: 950,
            user: { id: "bot", name: "Yokai" },
            channel: { id: "room", type: Universal.Channel.Type.TEXT },
            guild: { id: "guild" },
          },
          {
            id: "m1",
            content: "Message m1",
            timestamp: 1001,
            user: { id: "human", name: "Human" },
            channel: { id: "room", type: Universal.Channel.Type.TEXT },
            guild: { id: "guild" },
          },
        ],
      }
    }
    const triggerSession = f.incoming("m1")
    if (triggerSession.event.message) {
      triggerSession.event.message.quote = { id: "old-bot" }
    }
    const first = await Effect.runPromise(f.history.recordIncoming(triggerSession))
    assert.ok(first)
    assert.equal(first.quotedBot, true)
    assert.equal(listCalls, 1)

    const second = await Effect.runPromise(f.history.recordIncoming(f.incoming("m2")))
    assert.ok(second)
    assert.equal(listCalls, 1)

    const view = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ChannelPlatform).history(channelFor(first.key), {
          beforeMessageId: first.incoming.id,
          limit: 50,
        })
      }).pipe(Effect.provide(f.history.channelPlatform(triggerSession))),
    )
    assert.deepEqual(
      view.messages.map((message) => message.id),
      ["old-human", "old-bot"],
    )
    const rows = await f.app.database.get("yokai_history", {}, { sort: { id: "asc" } })
    assert.deepEqual(
      rows.map((row) => [row.messageId, row.direction]),
      [
        ["old-human", "incoming"],
        ["old-bot", "outgoing"],
        ["m1", "incoming"],
        ["m2", "incoming"],
      ],
    )
  } finally {
    await f.close()
  }
})

test("syncBot and invalidateBot backfill only missed messages across offline gaps without reordering older history", async () => {
  const f = await fixture()
  try {
    await f.app.database.createChannel("test-platform", "room", {
      assignee: "bot",
      guildId: "guild",
      yokaiPreset: "default",
    })
    await f.app.database.create("yokai_history", {
      platform: "test-platform",
      channelId: "room",
      direct: false,
      guildId: "guild",
      userId: "human",
      referrer: null,
      direction: "incoming",
      messageId: "m2",
      senderId: "human",
      senderName: "Human",
      time: new Date(2000),
      text: "已有消息 m2",
      parts: [{ type: "text", text: "已有消息 m2" }],
      quote: null,
    })

    // 模拟适配器逆序返回，同时包含比数据库已有记录更早的 m1 与离线新增的 m3、m4
    let remoteMessages: Universal.Message[] = [
      { id: "m4", content: "离线消息 4", timestamp: 4000, user: { id: "bob", name: "Bob" } },
      { id: "m3", content: "离线消息 3", timestamp: 3000, user: { id: "alice", name: "Alice" } },
      { id: "m2", content: "已有消息 m2", timestamp: 2000, user: { id: "human", name: "Human" } },
      { id: "m1", content: "更早消息 m1", timestamp: 1000, user: { id: "human", name: "Human" } },
    ]
    f.bot.getMessageList = async () => ({ data: remoteMessages })

    await Effect.runPromise(f.history.syncBot(f.bot))
    const afterFirstSync = await f.app.database.get("yokai_history", {}, { sort: { id: "asc" } })
    assert.deepEqual(
      afterFirstSync.map((row) => row.messageId),
      ["m2", "m3", "m4"],
    )

    // 机器人断线重连后再次产生离线消息 m5
    await Effect.runPromise(f.history.invalidateBot(f.bot))
    remoteMessages = [
      { id: "m5", content: "重连前消息 5", timestamp: 5000, user: { id: "bob", name: "Bob" } },
      ...remoteMessages,
    ]
    await Effect.runPromise(f.history.syncBot(f.bot))
    const afterReconnectSync = await f.app.database.get("yokai_history", {}, { sort: { id: "asc" } })
    assert.deepEqual(
      afterReconnectSync.map((row) => row.messageId),
      ["m2", "m3", "m4", "m5"],
    )
  } finally {
    await f.close()
  }
})

test("realtime incoming message arriving while syncBot is fetching is not swallowed", async () => {
  const f = await fixture()
  try {
    await f.app.database.createChannel("test-platform", "room", {
      assignee: "bot",
      guildId: "guild",
      yokaiPreset: "default",
    })
    let releaseFetch: (() => void) | undefined
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    let notifyEntered: (() => void) | undefined
    const entered = new Promise<void>((resolve) => {
      notifyEntered = resolve
    })
    f.bot.getMessageList = async () => {
      notifyEntered?.()
      await fetchGate
      return {
        data: [
          { id: "m-offline", content: "离线消息", timestamp: 1000, user: { id: "alice", name: "Alice" } },
          { id: "m9", content: "Message m9", timestamp: 1009, user: { id: "human", name: "Human" } },
        ],
      }
    }

    const syncing = Effect.runPromise(f.history.syncBot(f.bot))
    await entered
    const receiving = Effect.runPromise(f.history.recordIncoming(f.incoming("m9")))
    releaseFetch?.()
    const [, recorded] = await Promise.all([syncing, receiving])
    assert.ok(recorded)
    assert.equal(recorded.incoming.id, "m9")

    const rows = await f.app.database.get("yokai_history", {}, { sort: { id: "asc" } })
    assert.deepEqual(
      rows.map((row) => row.messageId),
      ["m-offline", "m9"],
    )
  } finally {
    await f.close()
  }
})

test("incoming Milky light-app, OneBot json/share/xml cards and links are recorded as user messages with sanitized URLs", async () => {
  const f = await fixture()
  try {
    const sendElements = (id: string, elements: h[]) => {
      const session = f.bot.session({
        type: "message",
        timestamp: 2000 + Number(id.replace(/\D/g, "") || "0"),
        user: { id: "human", name: "Human" },
        channel: { id: "room", type: Universal.Channel.Type.TEXT },
        guild: { id: "guild" },
        message: { id, elements, content: elements.join("") },
      })
      session.elements = elements
      return f.history.recordIncoming(session)
    }

    const miniAppJson = JSON.stringify({
      app: "com.tencent.miniapp_01",
      prompt: "[QQ小程序]哔哩哔哩",
      meta: {
        detail_1: {
          title: "哔哩哔哩",
          desc: "【4K】年度混剪",
          qqdocurl: "https://b23.tv/abcdef",
        },
      },
    })
    const newsJsonWithPrivateScheme = JSON.stringify({
      app: "com.tencent.structmsg",
      prompt: "[分享]某篇专栏",
      meta: {
        news: {
          tag: "知乎",
          title: "如何评价新的架构设计",
          desc: "一文看懂核心取舍",
          jumpUrl: "mqqapi://card/show_pslcard?uin=123",
        },
      },
    })
    const xmlCard =
      '<?xml version="1.0" encoding="UTF-8"?><msg serviceID="1" url="//example.com/post?a=1&amp;b=2" brief="[分享]测试文章">' +
      '<item><title>XML 卡片标题</title><summary>XML 卡片摘要</summary></item><source name="公众号" /></msg>'

    const r1 = await Effect.runPromise(
      sendElements("c1", [h("milky:light-app", { appName: "com.tencent.miniapp_01", jsonPayload: miniAppJson })]),
    )
    const r2 = await Effect.runPromise(sendElements("c2", [h("json", { data: newsJsonWithPrivateScheme })]))
    const r3 = await Effect.runPromise(
      sendElements("c3", [h("share", { title: "GitHub 仓库", content: "开源项目简介", url: "https://github.com/koishijs/koishi" })]),
    )
    const r4 = await Effect.runPromise(sendElements("c4", [h("xml", { data: xmlCard })]))
    const r5 = await Effect.runPromise(
      sendElements("c5", [
        h.text("看看 "),
        h("a", { href: "https://koishi.chat/zh-CN/" }, [h.text("官方文档")]),
        h.text(" 和 "),
        h("a", { href: "javascript:alert(1)" }, [h.text("危险链接")]),
      ]),
    )

    assert.ok(r1 && r2 && r3 && r4 && r5)
    assert.deepEqual(r1.incoming.parts, [
      { type: "share", source: "哔哩哔哩", title: "【4K】年度混剪", url: "https://b23.tv/abcdef" },
    ])
    assert.deepEqual(r2.incoming.parts, [
      { type: "share", source: "知乎", title: "如何评价新的架构设计", summary: "一文看懂核心取舍" },
    ])
    assert.deepEqual(r3.incoming.parts, [
      { type: "share", title: "GitHub 仓库", summary: "开源项目简介", url: "https://github.com/koishijs/koishi" },
    ])
    assert.deepEqual(r4.incoming.parts, [
      {
        type: "share",
        source: "公众号",
        title: "XML 卡片标题",
        summary: "XML 卡片摘要",
        url: "https://example.com/post?a=1&b=2",
      },
    ])
    assert.equal(
      messageXml(r4.incoming),
      `<message id="c4" sender="human" time="${r4.incoming.time}"><share source="公众号" title="XML 卡片标题" url="https://example.com/post?a=1&amp;b=2">XML 卡片摘要</share></message>`,
    )
    assert.equal(
      messageXml(r5.incoming),
      `<message id="c5" sender="human" time="${r5.incoming.time}"><text>看看 </text><text>官方文档</text><text> (https://koishi.chat/zh-CN/)</text><text> 和 </text><text>危险链接</text></message>`,
    )
  } finally {
    await f.close()
  }
})

test("disconnecting during an in-flight history fetch does not skip backfill after reconnect", async () => {
  const f = await fixture()
  try {
    await f.app.database.createChannel("test-platform", "room", {
      assignee: "bot",
      guildId: "guild",
      yokaiPreset: "default",
    })
    let enteredFirstFetch: (() => void) | undefined
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirstFetch = resolve
    })
    let failFirstFetch: ((reason: Error) => void) | undefined
    const firstGate = new Promise<never>((_resolve, reject) => {
      failFirstFetch = reject
    })
    let calls = 0
    f.bot.getMessageList = async () => {
      calls++
      if (calls === 1) {
        enteredFirstFetch?.()
        return firstGate
      }
      return {
        data: [{ id: "m-reconnected", content: "重连补齐消息", timestamp: 2000, user: { id: "alice", name: "Alice" } }],
      }
    }

    const firstSync = Effect.runPromise(f.history.syncBot(f.bot))
    await firstEntered
    f.bot.offline()
    await Effect.runPromise(f.history.invalidateBot(f.bot))
    f.bot.online()
    failFirstFetch?.(new Error("socket closed"))
    await firstSync

    await Effect.runPromise(f.history.syncBot(f.bot))
    assert.equal(calls, 2)
    const rows = await f.app.database.get("yokai_history", {}, { sort: { id: "asc" } })
    assert.deepEqual(
      rows.map((row) => row.messageId),
      ["m-reconnected"],
    )
  } finally {
    await f.close()
  }
})

test("native send validates channel key, bot online state, and aborts hung sends on context disposal", async () => {
  const f = await fixture()
  try {
    const session = f.incoming("m1")
    const received = await Effect.runPromise(f.history.recordIncoming(session))
    assert.ok(received)

    // 频道标识与会话不一致时拒绝发送
    const wrongKey: ChannelKey = { platform: received.key.platform, channelId: "other-room" }
    const wrongKeyExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* (yield* ChannelPlatform).send(wrongKey, action)
      }).pipe(Effect.provide(f.history.channelPlatform(session))),
    )
    assert.equal(Exit.isFailure(wrongKeyExit), true)

    // 机器人离线时发送前直接失败，不调用底层 sendMessage
    let sendCalls = 0
    f.bot.sendMessage = async () => {
      sendCalls++
      return ["unexpected"]
    }
    f.bot.offline()
    const offlineExit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* (yield* ChannelPlatform).send(received.key, action)
      }).pipe(Effect.provide(f.history.channelPlatform(session))),
    )
    assert.equal(Exit.isFailure(offlineExit), true)
    assert.equal(sendCalls, 0)

    // 插件上下文卸载时立即释放挂起的底层 sendMessage，不永久阻塞
    f.bot.online()
    let subContext: Context | undefined
    const subFork = f.app.plugin((ctx) => {
      subContext = ctx
    })
    await f.app.lifecycle.flush()
    const activeSubContext = subContext
    assert.ok(activeSubContext)
    const subHistory = await Effect.runPromise(
      Effect.gen(function* () {
        const lock = yield* Semaphore.make(1)
        return yield* createKoishiHistory(
          activeSubContext,
          lock.withPermit,
          { ingest: () => Effect.succeed(undefined), read: () => Effect.succeed(undefined) },
        )
      }),
    )
    let notifyHung: (() => void) | undefined
    const hungStarted = new Promise<void>((resolve) => {
      notifyHung = resolve
    })
    f.bot.sendMessage = () => {
      notifyHung?.()
      return new Promise<string[]>(() => {})
    }
    const hungSend = Effect.runPromiseExit(
      Effect.gen(function* () {
        yield* (yield* ChannelPlatform).send(received.key, action)
      }).pipe(Effect.provide(subHistory.channelPlatform(session))),
    )
    await hungStarted
    subFork.dispose()
    await f.app.lifecycle.flush()
    const disposedExit = await hungSend
    assert.equal(Exit.isFailure(disposedExit), true)
  } finally {
    await f.close()
  }
})

const quoteTestPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 3, 2, 1])
const quoteTestSha = createHash("sha256").update(quoteTestPng).digest("hex")
const quoteTestPreset = Schema.decodeSync(CharacterPreset)({
  version: 1,
  character: {
    id: "default",
    name: "测试角色",
    aliases: [],
    basicSetting: "普通群友",
    detailedSetting: "随和自然",
    scene: "日常群聊",
    style: "简短自然",
    guidance: [],
  },
  initialState: {
    emotion: "平静",
    condition: "在线",
    activity: "看群",
    short_memory: "",
  },
})

const registerGenericForwardElement = (registry: ExtensionRegistry["Service"]) =>
  registry.registerElements([
    {
      name: "forward",
      matchTypes: ["ext:forward"],
      attributes: ["forward_id", "title", "summary"],
      prompt: `<forward forward_id="..." title="..." summary="...">预览</forward>：合并转发聊天记录`,
      parse: (el, parseCtx) => {
        const forwardId = typeof el.attrs.forwardId === "string" ? el.attrs.forwardId.trim() : ""
        if (forwardId === "") return undefined
        const attrs: Record<string, string> = { forward_id: forwardId }
        if (typeof el.attrs.title === "string" && el.attrs.title !== "") attrs.title = el.attrs.title
        if (typeof el.attrs.summary === "string" && el.attrs.summary !== "") attrs.summary = el.attrs.summary
        const elemPreview = Array.isArray(el.attrs.preview)
          ? el.attrs.preview.filter((item): item is string => typeof item === "string").join("\n")
          : typeof el.attrs.preview === "string"
            ? el.attrs.preview
            : undefined
        const rawPreview =
          typeof parseCtx.rawEvent === "object" &&
          parseCtx.rawEvent !== null &&
          "rawPreview" in parseCtx.rawEvent &&
          typeof parseCtx.rawEvent.rawPreview === "string"
            ? parseCtx.rawEvent.rawPreview
            : undefined
        const preview = elemPreview && elemPreview !== "" ? elemPreview : rawPreview
        return {
          attributes: attrs,
          ...(preview !== undefined && preview !== "" ? { text: preview } : {}),
        }
      },
    },
  ])

test("out-of-window quoted messages are recovered from yokai_history with custom elements, images, and participants without overwriting existing rows", async () => {
  const app = new Context()
  app.plugin(sqlite, { path: ":memory:" })
  registerModels(app)
  registerHistoryModel(app)
  const sent: Sent[] = []
  const disposers: Array<() => void> = []
  const bot = addBot(app, "bot", sent, disposers)
  await app.start()
  await app.database.prepared()

  try {
    await app.database.createChannel("test-platform", "room", { assignee: "bot" })
    const registry = makeExtensionRegistry()
    registerGenericForwardElement(registry)
    const lock = await Effect.runPromise(Semaphore.make(1))
    const storedMedia: StoredMedia = {
      sha256: quoteTestSha,
      mimeType: "image/png",
      byteLength: quoteTestPng.byteLength,
    }
    const media: ChannelMediaStore["Service"] = {
      ingest: (src) => Effect.succeed(src.includes("early.png") ? storedMedia : undefined),
      read: (sha) => Effect.succeed(sha === quoteTestSha ? quoteTestPng : undefined),
    }
    const history = await Effect.runPromise(
      createKoishiHistory(app, lock.withPermit, media, (el, ctx) => registry.parseElement(el, ctx)),
    )

    // 第 0 条消息：包含自定义 <forward> 元素与图片（附带实时 rawEvent 预览）
    const earlyElements = [
      h("ext:forward", { forwardId: "fwd-early-0", title: "群聊的聊天记录", summary: "查看2条转发消息" }),
      h.image("https://example.invalid/early.png"),
    ]
    const earlySession = bot.session({
      type: "message",
      timestamp: 1_000,
      user: { id: "alice", name: "Alice" },
      channel: { id: "room", type: Universal.Channel.Type.TEXT },
      guild: { id: "guild" },
      message: { id: "m0", elements: earlyElements, content: earlyElements.join("") },
    })
    earlySession.elements = earlyElements
    earlySession.event._data = { rawPreview: "甲: 第一句\n乙: 第二句" }
    const recordedEarly = await Effect.runPromise(history.recordIncoming(earlySession))
    assert.ok(recordedEarly)

    // 紧接着写入 55 条普通聊天消息，将 m0 挤出默认 50 条的 <history> 滑窗
    for (let i = 1; i <= 55; i++) {
      const filler = bot.session({
        type: "message",
        timestamp: 1_000 + i * 10,
        user: { id: "bob", name: "Bob" },
        channel: { id: "room", type: Universal.Channel.Type.TEXT },
        guild: { id: "guild" },
        message: { id: `m${i}`, content: `普通消息 ${i}` },
      })
      await Effect.runPromise(history.recordIncoming(filler))
    }

    // 触发消息 m56 引用滑窗外的 m0；即便 session.quote 仅携带不含预览的简略内容，也不应覆盖库内已有的完整记录
    const triggerElements = [h.at("bot"), h.text(" 帮我看看上面那条转发和图")]
    const triggerSession = bot.session({
      type: "message",
      timestamp: 2_000,
      user: { id: "carol", name: "Carol" },
      channel: { id: "room", type: Universal.Channel.Type.TEXT },
      guild: { id: "guild" },
      message: {
        id: "m56",
        elements: triggerElements,
        content: triggerElements.join(""),
        quote: {
          id: "m0",
          content: "简略降级文本（不应覆盖库内完整记录）",
        },
      },
    })
    triggerSession.elements = triggerElements
    const recordedTrigger = await Effect.runPromise(history.recordIncoming(triggerSession))
    assert.ok(recordedTrigger)
    assert.equal(recordedTrigger.quotedBot, false)

    const view = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ChannelPlatform).history(channelFor(recordedTrigger.key), {
          beforeMessageId: recordedTrigger.incoming.id,
          limit: 50,
        })
      }).pipe(Effect.provide(history.channelPlatform(triggerSession))),
    )
    assert.equal(view.messages.length, 50)
    assert.equal(view.messages[0]?.id, "m6")
    assert.equal(view.messages.at(-1)?.id, "m55")
    assert.equal(view.quotedMessages?.length, 1)
    assert.equal(view.quotedMessages?.[0]?.id, "m0")
    assert.equal(view.participants.find((p) => p.id === "alice")?.name, "Alice")

    // 执行完整对话回合：校验 <quoted> 中出现 <forward> 与关联附图，且模型输出允许直接 quote="m0" 及 @alice
    const capturedInputs: ModelInput[] = []
    const mockModel = Layer.succeed(
      ModelGateway,
      ModelGateway.of({
        capabilities: { imageInput: true },
        generate: (input) => {
          capturedInputs.push(input)
          return Effect.succeed<ModelOutput>({
            text: `<response><think>看到了早期转发和图片</think><actions><message quote="m0"><at user="alice" /> 这条记录我看到啦</message></actions></response>`,
          })
        },
      }),
    )
    const mockStickers = Layer.succeed(
      CharacterStickers,
      CharacterStickers.of({
        list: () => Effect.succeed([]),
        load: () => Effect.die("unused"),
        save: () => Effect.die("unused"),
        update: () => Effect.die("unused"),
        remove: () => Effect.die("unused"),
      }),
    )
    const roleplayLayer = ChannelRoleplayLive("Asia/Shanghai", undefined).pipe(
      Layer.provide(
        Layer.mergeAll(
          databaseLayer(app.database, lock.withPermit),
          CharacterCatalogStatic([quoteTestPreset]),
          ChannelTriggersLive,
          mockModel,
          history.channelPlatform(triggerSession),
          Layer.succeed(ChannelMediaStore, media),
          mockStickers,
          Layer.succeed(ExtensionRegistry, registry),
        ),
      ),
    )

    const turnResult = await Effect.runPromise(
      Effect.flatMap(ChannelRoleplay, (roleplay) =>
        roleplay.reply({
          key: recordedTrigger.key,
          presetId: Schema.decodeSync(CharacterId)("default"),
          incoming: [recordedTrigger.incoming],
          observed: { reason: "测试跨滑窗引用恢复" },
        }),
      ).pipe(Effect.provide(roleplayLayer)),
    )
    assert.equal(turnResult.actionsExecuted, 1)
    assert.equal(sent.length, 1)

    const userMsg = capturedInputs[0]?.messages.find((m) => m.role === "user")
    assert.ok(userMsg !== undefined && Array.isArray(userMsg.content))
    const promptText = userMsg.content
      .filter((part): part is { readonly type: "text"; readonly text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n")
    assert.ok(promptText.includes("# 被引用的较早消息"))
    assert.ok(
      promptText.includes(
        `<quoted><message id="m0" sender="alice" time="1000"><forward forward_id="fwd-early-0" title="群聊的聊天记录" summary="查看2条转发消息">甲: 第一句\n乙: 第二句</forward><image kind="image" attached="true" ref="img_1" /></message></quoted>`,
      ),
    )
    assert.ok(promptText.includes(`<attachment ref="img_1" message_id="m0" sender="alice" />`))
    assert.ok(!promptText.includes("简略降级文本"))
  } finally {
    for (const dispose of [...disposers].reverse()) dispose()
    await app.lifecycle.flush()
    await app.stop()
  }
})

test("pre-startup messages absent from yokai_history fall back to session.quote decoded elements across immediate and subsequent turns", async () => {
  const app = new Context()
  app.plugin(sqlite, { path: ":memory:" })
  registerModels(app)
  registerHistoryModel(app)
  const sent: Sent[] = []
  const disposers: Array<() => void> = []
  const bot = addBot(app, "bot", sent, disposers)
  await app.start()
  await app.database.prepared()

  try {
    await app.database.createChannel("test-platform", "room", { assignee: "bot" })
    const registry = makeExtensionRegistry()
    registerGenericForwardElement(registry)
    const lock = await Effect.runPromise(Semaphore.make(1))
    const storedMedia: StoredMedia = {
      sha256: quoteTestSha,
      mimeType: "image/png",
      byteLength: quoteTestPng.byteLength,
    }
    const media: ChannelMediaStore["Service"] = {
      ingest: (src) => Effect.succeed(src.includes("pre.png") ? storedMedia : undefined),
      read: (sha) => Effect.succeed(sha === quoteTestSha ? quoteTestPng : undefined),
    }
    const history = await Effect.runPromise(
      createKoishiHistory(app, lock.withPermit, media, (el, ctx) => registry.parseElement(el, ctx)),
    )

    // 1. 引用机器人启动前由群友发送的合并转发 + 文本 + 图片（不在 yokai_history 中，通过 session.quote 提供已解码元素）
    const preElements = [
      h.text("入群前记录："),
      h("ext:forward", {
        forwardId: "fwd-pre-startup",
        title: "项目讨论记录",
        summary: "查看3条转发消息",
        preview: ["群友A: 先看方案", "群友B: 没问题"],
      }),
      h.image("https://example.invalid/pre.png"),
    ]
    const askElements = [h.at("bot"), h.text(" 总结一下这条转发")]
    const askSession = bot.session({
      type: "message",
      timestamp: 5_000,
      user: { id: "bob", name: "Bob" },
      channel: { id: "room", type: Universal.Channel.Type.TEXT },
      guild: { id: "guild" },
      message: {
        id: "m-ask",
        elements: askElements,
        content: askElements.join(""),
        quote: {
          id: "m-pre-1",
          timestamp: 500,
          user: { id: "veteran", name: "老群友" },
          elements: preElements,
          content: preElements.join(""),
        },
      },
    })
    askSession.elements = askElements
    // 当前触发消息上的 rawEvent 不得串入被引用消息的自定义元素解析上下文
    askSession.event._data = { rawPreview: "不应串入引用消息的预览" }

    const recordedAsk = await Effect.runPromise(history.recordIncoming(askSession))
    assert.ok(recordedAsk)
    assert.equal(recordedAsk.quotedBot, false)

    // 当轮上下文：m-pre-1 出现在 quotedMessages 中，而不污染近期 <history> 时间线
    const firstView = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ChannelPlatform).history(channelFor(recordedAsk.key), {
          beforeMessageId: recordedAsk.incoming.id,
          limit: 50,
        })
      }).pipe(Effect.provide(history.channelPlatform(askSession))),
    )
    assert.deepEqual(firstView.messages, [])
    assert.equal(firstView.quotedMessages?.length, 1)
    assert.equal(firstView.quotedMessages?.[0]?.id, "m-pre-1")
    assert.equal(firstView.participants.find((p) => p.id === "veteran")?.name, "老群友")
    assert.deepEqual(firstView.quotedMessages?.[0]?.parts, [
      { type: "text", text: "入群前记录：" },
      {
        type: "custom",
        name: "forward",
        attributes: { forward_id: "fwd-pre-startup", title: "项目讨论记录", summary: "查看3条转发消息" },
        text: "群友A: 先看方案\n群友B: 没问题",
      },
      {
        type: "image",
        kind: "image",
        sha256: quoteTestSha,
        mimeType: "image/png",
        byteLength: quoteTestPng.byteLength,
      },
    ])

    // 后续回合：另一人追问且不再携带 session.quote，但因滑窗内的 m-ask 仍引用 m-pre-1，依然能从库内恢复 m-pre-1，且 m-pre-1 不会混入主时间线 messages
    const followSession = bot.session({
      type: "message",
      timestamp: 6_000,
      user: { id: "carol", name: "Carol" },
      channel: { id: "room", type: Universal.Channel.Type.TEXT },
      guild: { id: "guild" },
      message: { id: "m-follow", content: "我也想知道" },
    })
    const recordedFollow = await Effect.runPromise(history.recordIncoming(followSession))
    assert.ok(recordedFollow)
    const secondView = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ChannelPlatform).history(channelFor(recordedFollow.key), {
          beforeMessageId: recordedFollow.incoming.id,
          limit: 50,
        })
      }).pipe(Effect.provide(history.channelPlatform(followSession))),
    )
    assert.deepEqual(
      secondView.messages.map((m) => m.id),
      ["m-ask"],
    )
    assert.deepEqual(
      secondView.quotedMessages?.map((m) => m.id),
      ["m-pre-1"],
    )

    // 2. 残缺元数据边界：session.quote 缺失 user 与 timestamp 时仍能保留消息内容，不把 unknown 混入 participants，且 quotedBot 为 false
    const partialSession = bot.session({
      type: "message",
      timestamp: 7_000,
      user: { id: "bob", name: "Bob" },
      channel: { id: "room", type: Universal.Channel.Type.TEXT },
      guild: { id: "guild" },
      message: {
        id: "m-partial-quote",
        content: "这条没作者和时间的引用呢",
        quote: {
          id: "m-pre-anon",
          elements: [h("ext:forward", { forwardId: "fwd-anon", summary: "查看1条转发消息" })],
        },
      },
    })
    const recordedPartial = await Effect.runPromise(history.recordIncoming(partialSession))
    assert.ok(recordedPartial)
    assert.equal(recordedPartial.quotedBot, false)
    const partialView = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ChannelPlatform).history(channelFor(recordedPartial.key), {
          beforeMessageId: recordedPartial.incoming.id,
          limit: 50,
        })
      }).pipe(Effect.provide(history.channelPlatform(partialSession))),
    )
    const anonQuoted = partialView.quotedMessages?.find((m) => m.id === "m-pre-anon")
    assert.ok(anonQuoted !== undefined)
    assert.equal(anonQuoted.time, 0)
    assert.equal(anonQuoted.sender, "unknown")
    assert.equal(
      partialView.participants.some((p) => p.id === "unknown"),
      false,
    )

    // 3. 引用机器人入库前的自身旧消息：quotedBot 判定保持准确（recordIncoming、history 与 triggerTargetFromHistory 一致为 true）
    const quoteBotSession = bot.session({
      type: "message",
      timestamp: 8_000,
      user: { id: "bob", name: "Bob" },
      channel: { id: "room", type: Universal.Channel.Type.TEXT },
      guild: { id: "guild" },
      message: {
        id: "m-quote-pre-bot",
        content: "你之前是这么说的吧",
        quote: {
          id: "m-pre-bot",
          timestamp: 400,
          user: { id: "bot", name: "Yokai" },
          content: "这是我重启前发的话",
        },
      },
    })
    const recordedQuoteBot = await Effect.runPromise(history.recordIncoming(quoteBotSession))
    assert.ok(recordedQuoteBot)
    assert.equal(recordedQuoteBot.quotedBot, true)
    const quoteBotView = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ChannelPlatform).history(channelFor(recordedQuoteBot.key), {
          beforeMessageId: recordedQuoteBot.incoming.id,
          limit: 50,
        })
      }).pipe(Effect.provide(history.channelPlatform(quoteBotSession))),
    )
    assert.equal(quoteBotView.quotedBot, true)
    assert.equal(triggerTargetFromHistory(recordedQuoteBot.incoming, quoteBotView).quotedBot, true)
  } finally {
    for (const dispose of [...disposers].reverse()) dispose()
    await app.lifecycle.flush()
    await app.stop()
  }
})

test("quote recovery deduplicates repeated references, bounds recovered count, skips in-window or missing IDs, and isolates channels", async () => {
  const f = await fixture()
  try {
    // 频道 room-other 存在同 ID 的机密消息，不得跨频道串入 room
    const secretSession = f.bot.session({
      type: "message",
      timestamp: 900,
      user: { id: "mallory", name: "Mallory" },
      channel: { id: "room-other", type: Universal.Channel.Type.TEXT },
      guild: { id: "guild-other" },
      message: { id: "shared-id", content: "其他频道的私密内容" },
    })
    await Effect.runPromise(f.history.recordIncoming(secretSession))

    // 在 room 中先写入 15 条早期消息 e0..e14，再用 55 条消息把它们全部推到 50 条滑窗之外
    for (let i = 0; i < 15; i++) {
      await Effect.runPromise(f.history.recordIncoming(f.incoming(`e${i}`)))
    }
    for (let i = 0; i < 40; i++) {
      await Effect.runPromise(f.history.recordIncoming(f.incoming(`w${i}`)))
    }
    // 滑窗内多条消息分别引用滑窗外的 e0..e12（其中 e1 被多条消息重复引用），以及一条不存在的 missing-id、一条其它频道 ID shared-id、一条已在滑窗内的 w35
    const quoteTargets = [
      "e0",
      "e1",
      "e1",
      "e2",
      "e3",
      "e4",
      "e5",
      "e6",
      "e7",
      "e8",
      "e9",
      "e10",
      "e11",
      "missing-id",
      "shared-id",
      "w35",
    ]
    for (const [idx, targetId] of quoteTargets.entries()) {
      const s = f.incoming(`q${idx}`)
      if (s.event.message) {
        s.event.message.quote = { id: targetId }
      }
      await Effect.runPromise(f.history.recordIncoming(s))
    }

    // 额外验证空白 quote id、缺失 id 的 session.quote 以及显式跨频道 session.quote 均被安全忽略
    const malformed1 = f.incoming("m-blank-quote")
    if (malformed1.event.message) {
      malformed1.event.message.quote = { id: "   ", content: "空白ID不应入库" }
    }
    const recordedBlank = await Effect.runPromise(f.history.recordIncoming(malformed1))
    assert.ok(recordedBlank)
    assert.equal(recordedBlank.incoming.quote, undefined)

    const malformed2 = f.incoming("m-cross-channel-quote")
    if (malformed2.event.message) {
      malformed2.event.message.quote = {
        id: "cross-msg",
        channel: { id: "room-other", type: Universal.Channel.Type.TEXT },
        content: "跨频道引用对象不应写入当前频道",
      }
    }
    const recordedCross = await Effect.runPromise(f.history.recordIncoming(malformed2))
    assert.ok(recordedCross)
    assert.equal(recordedCross.incoming.quote, undefined)
    assert.equal((await f.app.database.get("yokai_history", { channelId: "room", messageId: "cross-msg" })).length, 0)

    // 触发消息同时引用 e1（与滑窗内重复引用同一早期消息）
    const trigger = f.incoming("m-trigger")
    if (trigger.event.message) {
      trigger.event.message.quote = { id: "e1" }
    }
    const recordedTrigger = await Effect.runPromise(f.history.recordIncoming(trigger))
    assert.ok(recordedTrigger)

    const view = await Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* ChannelPlatform).history(channelFor(recordedTrigger.key), {
          beforeMessageId: recordedTrigger.incoming.id,
          limit: 50,
        })
      }).pipe(Effect.provide(f.history.channelPlatform(trigger))),
    )

    assert.equal(view.messages.length, 50)
    const recoveredIds: ReadonlyArray<string> = (view.quotedMessages ?? []).map((m) => m.id)
    // 严格限制最多恢复 MaxRecoveredQuotes 条，无重复项，按时间正序排列，包含触发消息引用的 e1，且绝不包含其它频道的 shared-id、不存在的 missing-id 或已在滑窗内的 w35
    assert.equal(recoveredIds.length, MaxRecoveredQuotes)
    assert.equal(new Set(recoveredIds).size, MaxRecoveredQuotes)
    assert.ok(recoveredIds.includes("e1"))
    assert.ok(!recoveredIds.includes("shared-id"))
    assert.ok(!recoveredIds.includes("missing-id"))
    assert.ok(!recoveredIds.includes("w35"))
    const recoveredTimes = (view.quotedMessages ?? []).map((m) => m.time)
    assert.deepEqual(
      recoveredTimes,
      [...recoveredTimes].sort((a, b) => a - b),
    )
  } finally {
    await f.close()
  }
})
