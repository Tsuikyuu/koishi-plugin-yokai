import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import SQLite from "@koishijs/plugin-database-sqlite"
import { Bot, Context, h, Universal } from "koishi"
import { Deferred, Effect, Fiber, Layer, Schema, Semaphore } from "effect"
import type { ChannelKey } from "../src/channels/channel"
import { createKoishiHistory } from "../src/channels/koishi-history"
import { Message, MessageId, ParticipantId } from "../src/channels/message"
import { ChannelMediaStore } from "../src/channels/media"
import { ChannelPlatform, type ChannelHistory } from "../src/channels/messaging"
import type { ChannelOutboundAction } from "../src/channels/message-action"
import { registerHistoryModel } from "../src/channels/register-history"
import { CharacterId } from "../src/characters/character"
import { CharacterPreset } from "../src/characters/preset"
import { CharacterCatalogStatic } from "../src/characters/static-catalog"
import { CharacterStickers } from "../src/characters/sticker-store"
import { makeChannelCoordinator, MaxExternalQueueDepth } from "../src/dialogue/channel-coordinator"
import { ChannelRoleplay } from "../src/dialogue/dialogue"
import { ChannelRoleplayLive } from "../src/dialogue/execute"
import { ChannelTriggersLive } from "../src/dialogue/next-reply/track-triggers"
import { decodeChannelResponse } from "../src/dialogue/response/parse-xml"
import type { ExtensionAction, ExtensionTool, TurnCommittedEvent } from "../src/extensions/extension"
import { makeExtensionRegistry, MaxChannelEvents } from "../src/extensions/memory-registry"
import { ExtensionRegistry } from "../src/extensions/registry"
import { makeModelRegistry } from "../src/models/memory-registry"
import { ModelGateway } from "../src/models/gateway"
import type { ModelInput, ModelOutput } from "../src/models/model"
import { databaseLayer } from "../src/runtime/database"
import { registerModels } from "../src/runtime/register-models"
import { YokaiKoishiService } from "../src/runtime/yokai-service"

const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4])
const generatedPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6])
const sha256Of = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const samplePreset = Schema.decodeSync(CharacterPreset)({
  version: 1,
  character: {
    id: "default",
    name: "测试角色",
    aliases: [],
    basicSetting: "普通群友",
    detailedSetting: "随和自然",
    scene: "日常群聊",
    style: "自然口语",
    guidance: [],
  },
  initialState: {
    emotion: "平静",
    condition: "精神不错",
    activity: "看消息",
    short_memory: "无",
  },
})

const imageActionSpec = (onExecute?: (ref: string, quote: string | undefined, bytes: Uint8Array) => void): ExtensionAction => ({
  name: "image",
  requiredAttributes: ["ref"],
  optionalAttributes: ["quote"],
  body: "empty",
  prompt: `<image ref="gen_1" quote="可选消息ID" />：把工具产出的图片发到当前频道`,
  outbound: true,
  validate: (action, ctx) => {
    const ref = action.attributes.ref
    if (ref === undefined || ctx.readAttachment(ref) === undefined) {
      return `图片引用 ${ref ?? ""} 不存在`
    }
    const quote = action.attributes.quote
    if (quote !== undefined && !ctx.messageIds.has(quote)) {
      return `引用消息 ${quote} 不在当前上下文中`
    }
    return undefined
  },
  execute: (action, ctx) => {
    const ref = action.attributes.ref ?? ""
    const attachment = ctx.readAttachment(ref)
    if (attachment === undefined) throw new Error(`missing attachment ${ref}`)
    onExecute?.(ref, action.attributes.quote, attachment.bytes)
  },
})

test("ExtensionRegistry enforces naming, scope isolation, and dispose cleanup", async () => {
  const registry = makeExtensionRegistry()
  const defaultId = Schema.decodeSync(CharacterId)("default")
  const otherId = Schema.decodeSync(CharacterId)("other")

  assert.throws(
    () =>
      registry.registerTools([
        {
          definition: { name: "wake-up", description: "dup", parameters: { type: "object" } },
          execute: () => ({ ok: true, content: "{}" }),
        },
      ]),
    /冲突/,
  )

  assert.throws(
    () =>
      registry.registerActions([
        {
          name: "message",
          prompt: "conflict",
          execute: () => {},
        },
      ]),
    /冲突/,
  )

  assert.throws(
    () =>
      registry.registerActions([
        {
          name: "BadTag",
          prompt: "invalid",
          execute: () => {},
        },
      ]),
    /无效/,
  )

  const disposeGlobal = registry.registerActions([imageActionSpec()])
  const disposeScoped = registry.registerTools(
    [
      {
        definition: { name: "chart", description: "make chart", parameters: { type: "object" } },
        execute: () => ({ ok: true, content: "{}" }),
      },
    ],
    { characterId: defaultId },
  )

  assert.throws(() => registry.registerActions([imageActionSpec()], { characterId: defaultId }), /已注册/)

  const defaultActions = await Effect.runPromise(registry.listActions(defaultId))
  const otherActions = await Effect.runPromise(registry.listActions(otherId))
  assert.equal(defaultActions.length, 1)
  assert.equal(otherActions.length, 1)

  const defaultTools = await Effect.runPromise(registry.listTools(defaultId))
  const otherTools = await Effect.runPromise(registry.listTools(otherId))
  assert.equal(defaultTools.length, 1)
  assert.equal(otherTools.length, 0)

  disposeGlobal()
  disposeScoped()

  assert.equal((await Effect.runPromise(registry.listActions(defaultId))).length, 0)
  assert.equal((await Effect.runPromise(registry.listTools(defaultId))).length, 0)
})

test("decodeChannelResponse parses declarative custom actions and rejects invalid attributes or bodies", () => {
  const specs: ReadonlyArray<ExtensionAction> = [
    imageActionSpec(),
    {
      name: "mood-log",
      requiredAttributes: ["tag"],
      body: "text",
      prompt: `<mood-log tag="...">记录心情</mood-log>`,
      execute: () => {},
    },
  ]

  const parsed = decodeChannelResponse(
    `<response><think>发图并记录</think><actions><image ref="gen_1" quote="m1" /><mood-log tag="happy"> 挺好 </mood-log></actions></response>`,
    specs,
  )
  assert.equal(parsed.actions.length, 2)
  assert.deepEqual(parsed.actions[0], {
    type: "custom",
    name: "image",
    attributes: { ref: "gen_1", quote: "m1" },
    text: "",
  })
  assert.deepEqual(parsed.actions[1], {
    type: "custom",
    name: "mood-log",
    attributes: { tag: "happy" },
    text: "挺好",
  })

  // 未声明的动作拒绝
  assert.throws(
    () => decodeChannelResponse(`<response><think>x</think><actions><image ref="gen_1" /></actions></response>`),
    /不支持的元素/,
  )
  // 缺少必填属性拒绝
  assert.throws(
    () => decodeChannelResponse(`<response><think>x</think><actions><image /></actions></response>`, specs),
    /缺少必填属性 ref/,
  )
  // 空元素包含正文拒绝
  assert.throws(
    () =>
      decodeChannelResponse(
        `<response><think>x</think><actions><image ref="gen_1">hello</image></actions></response>`,
        specs,
      ),
    /必须是空元素/,
  )
  // 文本动作正文为空拒绝
  assert.throws(
    () =>
      decodeChannelResponse(
        `<response><think>x</think><actions><mood-log tag="a">   </mood-log></actions></response>`,
        specs,
      ),
    /正文不能为空/,
  )
})

test("ChannelRoleplayLive wires dynamic tools, soft errors, generated image preview, declarative actions, context injection, and onTurnCommitted", async () => {
  const ctx = new Context()
  ctx.plugin(SQLite, { path: ":memory:" })
  await ctx.start()
  registerModels(ctx)
  await ctx.database.prepared()

  try {
    await ctx.database.createChannel("test", "group-1", { assignee: "bot" })
    await ctx.database.createChannel("test", "dm-maintainer", { assignee: "bot" })
    const serialize = (await Effect.runPromise(Semaphore.make(1))).withPermit
    const registry = makeExtensionRegistry()
    const channelKey: ChannelKey = { platform: "test", channelId: "group-1" }
    const defaultId = Schema.decodeSync(CharacterId)("default")
    const botId = Schema.decodeSync(ParticipantId)("bot")
    const userId = Schema.decodeSync(ParticipantId)("u1")
    const msgId = Schema.decodeSync(MessageId)("m1")
    const inboundSha = sha256Of(pngBytes)

    const incoming = Schema.decodeSync(Message)({
      id: msgId,
      sender: userId,
      time: 1_700_000_000_000,
      parts: [
        { type: "text", text: "帮我画张图" },
        { type: "image", kind: "image", sha256: inboundSha, mimeType: "image/png", byteLength: pngBytes.byteLength },
      ],
    })

    const receivedInputs: ModelInput[] = []
    const sentActions: ChannelOutboundAction[] = []
    const executedImages: Array<{ ref: string; quote: string | undefined; bytes: Uint8Array }> = []
    const committedEvents: TurnCommittedEvent[] = []
    let readInboundSize: number | undefined

    const brokenTool: ExtensionTool = {
      definition: {
        name: "flaky-tool",
        description: "always throws",
        parameters: { type: "object", properties: {} },
      },
      execute: () => {
        throw new Error("boom")
      },
    }

    const renderTool: ExtensionTool = {
      definition: {
        name: "render-chart",
        description: "render chart from optional image",
        parameters: { type: "object", properties: { ref: { type: "string" } } },
      },
      execute: (args, toolCtx) => {
        assert.equal(toolCtx.characterId, defaultId)
        assert.deepEqual(toolCtx.channel, channelKey)
        assert.equal(toolCtx.direct, false)
        assert.equal(toolCtx.triggerType, "message")
        const ref = typeof args === "object" && args !== null && "ref" in args && typeof args.ref === "string" ? args.ref : ""
        readInboundSize = toolCtx.readInboundImage(ref)?.bytes.byteLength
        return {
          ok: true,
          content: JSON.stringify({ ok: true, caption: "done" }),
          images: [{ mimeType: "image/png", bytes: generatedPng }],
        }
      },
    }

    registry.registerTools([brokenTool, renderTool])
    registry.registerActions([
      imageActionSpec((ref, quote, bytes) => {
        executedImages.push({ ref, quote, bytes })
      }),
    ])
    registry.registerEvents([
      {
        name: "nudge",
        attributes: ["from", "to"],
        prompt: `<nudge time="..." from="发起者ID" to="目标ID">...</nudge>：群聊或私聊中的戳一戳互动`,
      },
      {
        name: "reaction",
        attributes: ["message_id", "user", "emoji"],
        prompt: `<reaction time="..." message_id="消息ID" user="用户ID" emoji="表情" />：群友给消息贴了表情`,
      },
    ])
    registry.recordEvent({
      channel: channelKey,
      name: "nudge",
      attributes: { from: userId, to: botId },
      text: "群友甲 拍了拍 测试角色",
      time: 1_699_999_999_500,
    })
    registry.recordEvent({
      channel: channelKey,
      name: "reaction",
      attributes: { message_id: "m0", user: userId, emoji: "👍" },
      time: 1_699_999_999_600,
    })
    registry.registerContext(() => [{ title: "技能目录", content: "<skills><skill id=\"chart\">画图</skill></skills>" }])
    registry.onTurnCommitted((event) => {
      committedEvents.push(event)
    })

    let callIndex = 0
    const mockModel = Layer.succeed(
      ModelGateway,
      ModelGateway.of({
        capabilities: { imageInput: true },
        generate: (input) => {
          receivedInputs.push(input)
          callIndex++
          if (callIndex === 1) {
            return Effect.succeed<ModelOutput>({
              text: "",
              toolCalls: [
                { id: "c1", name: "flaky-tool", arguments: "{}" },
                { id: "c2", name: "render-chart", arguments: JSON.stringify({ ref: "img_1" }) },
              ],
            })
          }
          return Effect.succeed<ModelOutput>({
            text: `<response><think>画好了</think><actions><message>给你画好啦</message><image ref="gen_1" quote="m1" /></actions></response>`,
          })
        },
      }),
    )

    const mockHistory: ChannelHistory = {
      bot: { id: botId, name: "测试角色" },
      participants: [
        { id: botId, name: "测试角色" },
        { id: userId, name: "群友甲" },
      ],
      messages: [
        Schema.decodeSync(Message)({
          id: "m0",
          sender: userId,
          time: 1_699_999_999_000,
          parts: [{ type: "text", text: "在吗" }],
        }),
        Schema.decodeSync(Message)({
          id: "m0_after",
          sender: userId,
          time: 1_699_999_999_800,
          parts: [{ type: "text", text: "快看下" }],
        }),
      ],
      direct: false,
    }

    const mockPlatform = Layer.succeed(
      ChannelPlatform,
      ChannelPlatform.of({
        history: () => Effect.succeed(mockHistory),
        send: (_key, action) =>
          Effect.sync(() => {
            sentActions.push(action)
          }),
      }),
    )

    const mockMedia = Layer.succeed(
      ChannelMediaStore,
      ChannelMediaStore.of({
        ingest: () => Effect.die("unused"),
        read: (sha) => Effect.succeed(sha === inboundSha ? pngBytes : undefined),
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
          databaseLayer(ctx.database, serialize),
          CharacterCatalogStatic([samplePreset]),
          ChannelTriggersLive,
          mockModel,
          mockPlatform,
          mockMedia,
          mockStickers,
          Layer.succeed(ExtensionRegistry, registry),
        ),
      ),
    )

    const result = await Effect.runPromise(
      Effect.flatMap(ChannelRoleplay, (roleplay) =>
        roleplay.reply({
          key: channelKey,
          presetId: defaultId,
          incoming,
          observed: { reason: "测试触发" },
        }),
      ).pipe(Effect.provide(roleplayLayer)),
    )

    assert.equal(result.actionsExecuted, 2)
    assert.equal(result.spoke, true)
    assert.equal(readInboundSize, pngBytes.byteLength)
    assert.equal(sentActions.length, 1)
    assert.equal(executedImages.length, 1)
    assert.equal(executedImages[0]?.ref, "gen_1")
    assert.equal(executedImages[0]?.quote, "m1")
    assert.deepEqual(executedImages[0]?.bytes, generatedPng)

    // System prompt stays static; User prompt includes <available-actions> and <skills>
    const firstInput = receivedInputs[0]
    assert.ok(firstInput !== undefined)
    const systemMsg = firstInput.messages.find((m) => m.role === "system")
    const userMsg = firstInput.messages.find((m) => m.role === "user")
    assert.ok(systemMsg !== undefined && typeof systemMsg.content === "string")
    assert.ok(!systemMsg.content.includes("<skills>"))
    assert.ok(!systemMsg.content.includes("<available-actions>"))
    assert.ok(!systemMsg.content.includes("<available-events>"))
    const userText =
      userMsg === undefined
        ? ""
        : typeof userMsg.content === "string"
          ? userMsg.content
          : userMsg.content
              .filter((part): part is { readonly type: "text"; readonly text: string } => part.type === "text")
              .map((part) => part.text)
              .join("\n")
    assert.ok(userText.includes("<available-actions>"))
    assert.ok(userText.includes("<available-events>"))
    assert.ok(userText.includes("<skills>"))
    // Channel events render as custom tags interleaved chronologically between m0 and m0_after inside <history>
    const m0Idx = userText.indexOf(`id="m0"`)
    const nudgeIdx = userText.indexOf(`<nudge time="1699999999500" from="u1" to="bot">群友甲 拍了拍 测试角色</nudge>`)
    const reactionIdx = userText.indexOf(`<reaction time="1699999999600" message_id="m0" user="u1" emoji="👍" />`)
    const m0AfterIdx = userText.indexOf(`id="m0_after"`)
    assert.ok(m0Idx > 0 && nudgeIdx > m0Idx && reactionIdx > nudgeIdx && m0AfterIdx > reactionIdx)

    // Second model call received soft error from flaky-tool AND multimodal gen_1 preview message
    const secondInput = receivedInputs[1]
    assert.ok(secondInput !== undefined)
    const toolMsgs = secondInput.messages.filter((m) => m.role === "tool")
    assert.equal(toolMsgs.length, 2)
    assert.ok(toolMsgs[0]?.content.includes(`"ok":false`))
    const previewMsg = secondInput.messages.at(-1)
    assert.ok(previewMsg !== undefined && previewMsg.role === "user" && Array.isArray(previewMsg.content))
    assert.ok(
      previewMsg.content.some(
        (part) => part.type === "text" && part.text === `<attachment ref="gen_1" source="tool" />`,
      ),
    )

    // onTurnCommitted fired with full tool call audit
    assert.equal(committedEvents.length, 1)
    assert.equal(committedEvents[0]?.triggerType, "message")
    assert.equal(committedEvents[0]?.toolCalls.length, 2)
    assert.equal(committedEvents[0]?.toolCalls[0]?.name, "flaky-tool")
    assert.equal(committedEvents[0]?.toolCalls[0]?.ok, false)
    assert.equal(committedEvents[0]?.toolCalls[1]?.name, "render-chart")
    assert.equal(committedEvents[0]?.toolCalls[1]?.ok, true)

    // Pre-commit validation failure blocks any message from being sent
    const sentBeforeInvalid = sentActions.length
    callIndex = 0
    const invalidModel = Layer.succeed(
      ModelGateway,
      ModelGateway.of({
        capabilities: { imageInput: true },
        generate: () =>
          Effect.succeed<ModelOutput>({
            text: `<response><think>引用不存在</think><actions><message>不会发出去</message><image ref="gen_999" /></actions></response>`,
          }),
      }),
    )
    const invalidLayer = ChannelRoleplayLive("Asia/Shanghai", undefined).pipe(
      Layer.provide(
        Layer.mergeAll(
          databaseLayer(ctx.database, serialize),
          CharacterCatalogStatic([samplePreset]),
          ChannelTriggersLive,
          invalidModel,
          mockPlatform,
          mockMedia,
          mockStickers,
          Layer.succeed(ExtensionRegistry, registry),
        ),
      ),
    )
    await assert.rejects(
      Effect.runPromise(
        Effect.flatMap(ChannelRoleplay, (roleplay) =>
          roleplay.external({
            channel: { platform: "test", channelId: "dm-maintainer" },
            reason: "需要帮忙",
            source: "agentbox",
            time: 1_700_000_001_000,
            autoBind: true,
            presetId: defaultId,
          }),
        ).pipe(Effect.provide(invalidLayer)),
      ),
      /不存在/,
    )
    assert.equal(sentActions.length, sentBeforeInvalid)

    // Runtime failure inside a custom action is isolated and does not block subsequent <message> delivery
    const sentBeforeFailingCustom = sentActions.length
    registry.registerActions([
      {
        name: "failing-op",
        prompt: `<failing-op />：测试运行期失败的扩展动作`,
        execute: () => {
          throw new Error("permission denied")
        },
      },
    ])
    const failingCustomModel = Layer.succeed(
      ModelGateway,
      ModelGateway.of({
        capabilities: { imageInput: true },
        generate: () =>
          Effect.succeed<ModelOutput>({
            text: `<response><think>试一下</think><actions><failing-op /><message>后面的消息仍正常发出</message></actions></response>`,
          }),
      }),
    )
    const failingCustomLayer = ChannelRoleplayLive("Asia/Shanghai", undefined).pipe(
      Layer.provide(
        Layer.mergeAll(
          databaseLayer(ctx.database, serialize),
          CharacterCatalogStatic([samplePreset]),
          ChannelTriggersLive,
          failingCustomModel,
          mockPlatform,
          mockMedia,
          mockStickers,
          Layer.succeed(ExtensionRegistry, registry),
        ),
      ),
    )
    const isolatedResult = await Effect.runPromise(
      Effect.flatMap(ChannelRoleplay, (roleplay) =>
        roleplay.external({
          channel: channelKey,
          reason: "测试扩展动作隔离",
          time: 1_700_000_002_000,
        }),
      ).pipe(Effect.provide(failingCustomLayer)),
    )
    assert.equal(isolatedResult.spoke, true)
    assert.equal(sentActions.length, sentBeforeFailingCustom + 1)
  } finally {
    await ctx.stop()
  }
})

test("ChannelCoordinator.submitExternal queues behind active turns and enforces queue depth cap", async () => {
  const key: ChannelKey = { platform: "test", channelId: "c1" }
  const startedFirst = await Effect.runPromise(Deferred.make<void>())
  const releaseFirst = await Effect.runPromise(Deferred.make<void>())
  const executed: string[] = []

  const coordinator = await Effect.runPromise(
    makeChannelCoordinator<undefined>(
      { debounceMs: 0, maxDebounceMs: 0 },
      {
        runMessage: () => Effect.void,
        runProactive: () => Effect.void,
        runAmbient: () => Effect.void,
        runScheduled: () => Effect.void,
        runExternal: (job) =>
          Effect.gen(function* () {
            executed.push(job.reason)
            if (job.reason === "first") {
              yield* Deferred.succeed(startedFirst, void 0)
              yield* Deferred.await(releaseFirst)
            }
          }),
      },
      (effect) => Effect.forkDetach(effect),
    ),
  )

  const firstFiber = await Effect.runPromise(
    Effect.forkDetach(coordinator.submitExternal({ channel: key, reason: "first", time: 1 })),
  )
  await Effect.runPromise(Deferred.await(startedFirst))

  const queuedFibers: Array<Fiber.Fiber<boolean>> = []
  for (let i = 0; i < MaxExternalQueueDepth; i++) {
    queuedFibers.push(
      await Effect.runPromise(
        Effect.forkDetach(coordinator.submitExternal({ channel: key, reason: `queued-${i}`, time: i + 2 })),
      ),
    )
  }
  // Yield once so forked fibers enqueue into instantQueue
  await Effect.runPromise(Effect.sleep("10 millis"))

  const overflowAccepted = await Effect.runPromise(
    coordinator.submitExternal({ channel: key, reason: "overflow", time: 999 }),
  )
  assert.equal(overflowAccepted, false)

  await Effect.runPromise(Deferred.succeed(releaseFirst, void 0))
  assert.equal(await Effect.runPromise(Fiber.join(firstFiber)), true)
  for (const fiber of queuedFibers) {
    assert.equal(await Effect.runPromise(Fiber.join(fiber)), true)
  }
  assert.equal(executed.length, 1 + MaxExternalQueueDepth)
  assert.equal(executed[0], "first")
  assert.ok(!executed.includes("overflow"))
})

test("YokaiKoishiService exposes ctx.yokai and auto-disposes registrations when child plugin unloads", async () => {
  const ctx = new Context()
  await ctx.start()
  try {
    const registry = makeExtensionRegistry()
    const defaultId = Schema.decodeSync(CharacterId)("default")
    ctx.plugin(YokaiKoishiService, {
      registry,
      models: makeModelRegistry(),
      emitEvent: async (event) => {
        registry.recordEvent(event)
        return true
      },
      submitTrigger: async () => true,
      getCharacterPreset: async () => samplePreset,
      generateWithCharacter: async () => ({ text: "ok" }),
    })

    const fork = ctx.plugin({
      inject: ["yokai"],
      apply: (child) => {
        child.yokai.registerActions([imageActionSpec()])
        child.yokai.registerEvents([{ name: "nudge", prompt: "<nudge />：戳一戳互动" }])
        child.yokai.registerTools([
          {
            definition: { name: "ping", description: "ping", parameters: { type: "object" } },
            execute: () => ({ ok: true, content: "{}" }),
          },
        ])
      },
    })

    assert.equal((await Effect.runPromise(registry.listActions(defaultId))).length, 1)
    assert.equal((await Effect.runPromise(registry.listEvents(defaultId))).length, 1)
    assert.equal((await Effect.runPromise(registry.listTools(defaultId))).length, 1)

    await ctx.yokai.emitEvent({
      channel: { platform: "milky", channelId: "12345" },
      name: "nudge",
      text: "有人拍了拍你",
      time: 1000,
    })
    assert.equal(
      (await Effect.runPromise(registry.listChannelEvents({ platform: "milky", channelId: "12345" }, defaultId))).length,
      1,
    )

    await fork.dispose()

    assert.equal((await Effect.runPromise(registry.listActions(defaultId))).length, 0)
    assert.equal((await Effect.runPromise(registry.listEvents(defaultId))).length, 0)
    assert.equal((await Effect.runPromise(registry.listTools(defaultId))).length, 0)
    assert.equal(
      (await Effect.runPromise(registry.listChannelEvents({ platform: "milky", channelId: "12345" }, defaultId))).length,
      0,
    )
  } finally {
    await ctx.stop()
  }
})

test("ExtensionRegistry.registerEvents validates custom tag declarations, rejects undeclared events/attributes, and bounds per-channel window", async () => {
  const registry = makeExtensionRegistry()
  const defaultId = Schema.decodeSync(CharacterId)("default")
  const channel: ChannelKey = { platform: "milky", channelId: "999" }

  assert.throws(() => registry.registerEvents([{ name: "BadTag", prompt: "x" }]), /无效/)
  assert.throws(() => registry.registerEvents([{ name: "message", prompt: "x" }]), /冲突/)
  assert.throws(() => registry.registerEvents([{ name: "nudge", attributes: ["time"], prompt: "x" }]), /保留字段/)
  assert.throws(() => registry.registerEvents([{ name: "nudge", prompt: "   " }]), /非空说明/)
  assert.throws(() => registry.recordEvent({ channel, name: "nudge", text: "hi" }), /未声明/)

  const dispose = registry.registerEvents([{ name: "nudge", attributes: ["from", "to"], prompt: "<nudge />：戳一戳" }])
  assert.throws(() => registry.registerEvents([{ name: "nudge", prompt: "dup" }]), /已注册/)
  assert.throws(
    () => registry.recordEvent({ channel, name: "nudge", attributes: { extra: "1" }, text: "hi" }),
    /未声明属性/,
  )
  assert.throws(
    () => registry.recordEvent({ channel, name: "nudge", attributes: { time: "1" }, text: "hi" }),
    /保留字段/,
  )

  for (let i = 0; i < MaxChannelEvents + 5; i++) {
    registry.recordEvent({ channel, name: "nudge", attributes: { from: "u1" }, text: `nudge-${i}`, time: 1000 + i })
  }
  const events = await Effect.runPromise(registry.listChannelEvents(channel, defaultId))
  assert.equal(events.length, MaxChannelEvents)
  assert.equal(events[0]?.text, "nudge-5")
  assert.equal(events.at(-1)?.text, `nudge-${MaxChannelEvents + 4}`)

  dispose()
  assert.equal((await Effect.runPromise(registry.listChannelEvents(channel, defaultId))).length, 0)
})

test("ExtensionRegistry.registerElements validates tag rules, parses inbound and history custom elements, renders XML inside <message>, and auto-disposes", async () => {
  const registry = makeExtensionRegistry()
  const defaultId = Schema.decodeSync(CharacterId)("default")

  assert.throws(
    () => registry.registerElements([{ name: "BadTag", prompt: "x", parse: () => ({}) }]),
    /无效/,
  )
  for (const reserved of ["text", "at", "image", "sticker", "share"]) {
    assert.throws(
      () => registry.registerElements([{ name: reserved, prompt: "x", parse: () => ({}) }]),
      /冲突/,
    )
  }
  assert.throws(
    () => registry.registerElements([{ name: "forward", prompt: "   ", parse: () => ({}) }]),
    /非空说明/,
  )
  assert.throws(
    () => registry.registerElements([{ name: "forward", platform: "  ", prompt: "x", parse: () => ({}) }]),
    /platform/,
  )
  assert.throws(
    () => registry.registerElements([{ name: "forward", matchTypes: [], prompt: "x", parse: () => ({}) }]),
    /matchTypes/,
  )
  assert.throws(
    () => registry.registerElements([{ name: "forward", attributes: ["BadAttr"], prompt: "x", parse: () => ({}) }]),
    /属性名无效/,
  )

  // Undeclared attribute returned at runtime is rejected; throwing parser is safely skipped
  const disposeThrowing = registry.registerElements([
    {
      name: "broken-el",
      platform: "milky",
      matchTypes: ["milky:forward"],
      attributes: ["forward_id"],
      prompt: "<broken-el />",
      parse: (el) => {
        if (el.attrs.boom === "1") throw new Error("parse boom")
        return { attributes: { undeclared: "1" } }
      },
    },
  ])

  const disposeForward = registry.registerElements([
    {
      name: "forward",
      platform: "milky",
      matchTypes: ["milky:forward"],
      attributes: ["forward_id", "title", "summary"],
      prompt: `<forward forward_id="..." title="..." summary="...">预览</forward>：合并转发聊天记录`,
      parse: (el, parseCtx) => {
        const forwardId = typeof el.attrs.forwardId === "string" ? el.attrs.forwardId : ""
        if (forwardId === "") return undefined
        const attrs: Record<string, string> = { forward_id: forwardId }
        if (typeof el.attrs.title === "string" && el.attrs.title !== "") attrs.title = el.attrs.title
        if (typeof el.attrs.summary === "string" && el.attrs.summary !== "") attrs.summary = el.attrs.summary
        const preview =
          typeof parseCtx.rawEvent === "object" &&
          parseCtx.rawEvent !== null &&
          "previewText" in parseCtx.rawEvent &&
          typeof parseCtx.rawEvent.previewText === "string"
            ? parseCtx.rawEvent.previewText
            : undefined
        return {
          attributes: attrs,
          ...(preview !== undefined ? { text: preview } : {}),
        }
      },
    },
  ])

  assert.throws(
    () => registry.registerElements([{ name: "forward", prompt: "dup", parse: () => ({}) }]),
    /已注册/,
  )

  const forwardNode = h("milky:forward", {
    forwardId: "fwd-100",
    title: "群聊的聊天记录",
    summary: "查看2条转发消息",
    boom: "1",
  })
  // Non-matching platform is ignored
  assert.equal(registry.parseElement(forwardNode, { platform: "onebot", channelId: "888" }), undefined)
  // Broken parser throws -> falls through to valid forward parser
  assert.deepEqual(
    registry.parseElement(forwardNode, {
      platform: "milky",
      channelId: "888",
      rawEvent: { previewText: "张三: 你好\n李四: 在的" },
    }),
    {
      type: "custom",
      name: "forward",
      attributes: { forward_id: "fwd-100", title: "群聊的聊天记录", summary: "查看2条转发消息" },
      text: "张三: 你好\n李四: 在的",
    },
  )

  // End-to-end: standalone <milky:forward> ingested via KoishiHistory (both getMessageList sync and recordIncoming)
  const ctx = new Context()
  ctx.plugin(SQLite, { path: ":memory:" })
  let registeredBot: Context["bots"][number] | undefined
  ctx.plugin((botCtx) => {
    const created: unknown = Reflect.construct(Bot, [botCtx, {}, "milky"])
    assert.ok(created instanceof Bot)
    const bot = botCtx.bots.find((candidate) => candidate.sn === created.sn)
    assert.ok(bot)
    bot.user = { id: "10001", name: "测试角色" }
    bot.online()
    bot.getMessageList = async () => ({
      data: [
        {
          id: "m-hist-fwd",
          timestamp: 1_700_000_000_000,
          user: { id: "20001", name: "群友甲" },
          channel: { id: "888", type: Universal.Channel.Type.TEXT },
          guild: { id: "888" },
          elements: [h("milky:forward", { forwardId: "fwd-hist", title: "历史记录", summary: "查看1条转发消息" })],
        },
      ],
    })
    registeredBot = bot
  })
  await ctx.start()
  registerModels(ctx)
  registerHistoryModel(ctx)
  await ctx.database.prepared()

  try {
    assert.ok(registeredBot !== undefined)
    await ctx.database.createChannel("milky", "888", { assignee: "10001" })
    const lock = await Effect.runPromise(Semaphore.make(1))
    const media = {
      ingest: () => Effect.succeed(undefined),
      read: () => Effect.succeed(undefined),
    }
    const koishiHistory = await Effect.runPromise(
      createKoishiHistory(ctx, lock.withPermit, media, (el, parseCtx) => registry.parseElement(el, parseCtx)),
    )

    const session = registeredBot.session({
      type: "message",
      timestamp: 1_700_000_005_000,
      user: { id: "20002", name: "群友乙" },
      channel: { id: "888", type: Universal.Channel.Type.TEXT },
      guild: { id: "888" },
      message: {
        id: "m-live-fwd",
        elements: [h("milky:forward", { forwardId: "fwd-live", title: "群聊的聊天记录", summary: "查看2条转发消息" })],
      },
    })
    session.event._data = { previewText: "甲: 第一句\n乙: 第二句" }

    const received = await Effect.runPromise(koishiHistory.recordIncoming(session))
    assert.ok(received !== undefined)
    assert.equal(received.incoming.parts.length, 1)

    const capturedInputs: ModelInput[] = []
    const mockModel = Layer.succeed(
      ModelGateway,
      ModelGateway.of({
        capabilities: { imageInput: true },
        generate: (input) => {
          capturedInputs.push(input)
          return Effect.succeed<ModelOutput>({
            text: `<response><think>看到了转发</think><actions><message>收到转发啦</message></actions></response>`,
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
    registeredBot.sendMessage = async () => ["sent-1"]

    const roleplayLayer = ChannelRoleplayLive("Asia/Shanghai", undefined).pipe(
      Layer.provide(
        Layer.mergeAll(
          databaseLayer(ctx.database, lock.withPermit),
          CharacterCatalogStatic([samplePreset]),
          ChannelTriggersLive,
          mockModel,
          koishiHistory.channelPlatform(session),
          Layer.succeed(ChannelMediaStore, media),
          mockStickers,
          Layer.succeed(ExtensionRegistry, registry),
        ),
      ),
    )

    await Effect.runPromise(
      Effect.flatMap(ChannelRoleplay, (roleplay) =>
        roleplay.reply({
          key: { platform: "milky", channelId: "888" },
          presetId: defaultId,
          incoming: [received.incoming],
          observed: { reason: "测试合并转发" },
        }),
      ).pipe(Effect.provide(roleplayLayer)),
    )

    const userMsg = capturedInputs[0]?.messages.find((m) => m.role === "user")
    const userPrompt = typeof userMsg?.content === "string" ? userMsg.content : ""
    assert.ok(userPrompt.includes("<available-elements>"))
    assert.ok(
      userPrompt.includes(`<forward forward_id="fwd-hist" title="历史记录" summary="查看1条转发消息" />`),
    )
    assert.ok(
      userPrompt.includes(
        `<forward forward_id="fwd-live" title="群聊的聊天记录" summary="查看2条转发消息">甲: 第一句\n乙: 第二句</forward>`,
      ),
    )

    // Service auto-dispose cleans up registerElements when child plugin unloads
    ctx.plugin(YokaiKoishiService, {
      registry,
      models: makeModelRegistry(),
      emitEvent: async () => true,
      submitTrigger: async () => true,
      getCharacterPreset: async () => samplePreset,
      generateWithCharacter: async () => ({ text: "ok" }),
    })
    const childFork = ctx.plugin({
      inject: ["yokai"],
      apply: (child) => {
        child.yokai.registerElements([
          {
            name: "voice-note",
            prompt: "<voice-note />：语音条",
            parse: () => ({}),
          },
        ])
      },
    })
    assert.equal((await Effect.runPromise(registry.listElements(defaultId))).length, 3)
    await childFork.dispose()
    assert.equal((await Effect.runPromise(registry.listElements(defaultId))).length, 2)
  } finally {
    disposeThrowing()
    disposeForward()
    await ctx.stop()
  }
})

test("ChannelCoordinator debounced external wakes match @ debounce, coalescing, max-wait cap, and preemption semantics", async () => {
  const key: ChannelKey = { platform: "test", channelId: "room-debounce" }
  const presetId = Schema.decodeSync(CharacterId)("default")
  const actorA = Schema.decodeSync(ParticipantId)("u1")
  const actorB = Schema.decodeSync(ParticipantId)("u2")
  const bystanderId = Schema.decodeSync(ParticipantId)("u3")

  const mkMessage = (id: string, sender: ParticipantId, text: string, time: number): Message =>
    Schema.decodeSync(Message)({
      id,
      sender,
      time,
      parts: [{ type: "text", text }],
    })

  type ExecutedTurn =
    | { readonly kind: "message"; readonly ids: ReadonlyArray<string>; readonly reason: string | undefined }
    | { readonly kind: "external"; readonly reason: string; readonly time: number }
    | { readonly kind: "proactive"; readonly reason: string }

  const executed: ExecutedTurn[] = []
  let holdExternal: {
    readonly started: Deferred.Deferred<void>
    readonly release: Deferred.Deferred<void>
    readonly enterCommitOnRelease: boolean
  } | undefined

  const coordinator = await Effect.runPromise(
    makeChannelCoordinator<string>(
      { debounceMs: 80, maxDebounceMs: 220 },
      {
        runMessage: (batch, tryEnterCommit) =>
          Effect.gen(function* () {
            const allowed = yield* tryEnterCommit
            if (!allowed) return
            executed.push({
              kind: "message",
              ids: batch.messages.map((m) => m.id),
              reason: batch.reason,
            })
          }),
        runProactive: () => Effect.void,
        runAmbient: () => Effect.void,
        runScheduled: () => Effect.void,
        runExternal: (job, tryEnterCommit) =>
          Effect.gen(function* () {
            const gate = holdExternal
            if (gate !== undefined) {
              holdExternal = undefined
              yield* Deferred.succeed(gate.started, void 0)
              yield* Deferred.await(gate.release)
              if (gate.enterCommitOnRelease && tryEnterCommit !== undefined) {
                const allowed = yield* tryEnterCommit
                if (!allowed) return
              }
            } else if (tryEnterCommit !== undefined) {
              const allowed = yield* tryEnterCommit
              if (!allowed) return
            }
            executed.push({ kind: "external", reason: job.reason, time: job.time })
          }),
      },
      (effect) => Effect.forkDetach(effect),
    ),
  )

  // 1. 连续防抖事件在窗口内合并为单次外部唤醒，无关路人消息不劫持为 message 批次也不延长防抖，且触发时间推进至实际开火时刻
  const startedAt = Date.now()
  const f1 = await Effect.runPromise(
    Effect.forkDetach(
      coordinator.submitExternal({
        channel: key,
        reason: "u1 拍了拍 bot",
        source: "event:nudge",
        time: startedAt,
        debounce: true,
        actor: actorA,
      }),
    ),
  )
  await Effect.runPromise(Effect.sleep("25 millis"))
  assert.equal(executed.length, 0)
  // 路人无 @ 发言返回 false，不升级为 message 回合
  const bystanderMerged = await Effect.runPromise(
    coordinator.submitMessage({
      key,
      presetId,
      context: "ctx-bystander",
      message: mkMessage("m-bystander", bystanderId, "路过闲聊", Date.now()),
      triggered: false,
      now: Date.now(),
    }),
  )
  assert.equal(bystanderMerged, false)

  const f2 = await Effect.runPromise(
    Effect.forkDetach(
      coordinator.submitExternal({
        channel: key,
        reason: "u2 拍了拍 bot",
        source: "event:nudge",
        time: Date.now(),
        debounce: true,
        actor: actorB,
      }),
    ),
  )
  assert.equal(await Effect.runPromise(Fiber.join(f1)), true)
  assert.equal(await Effect.runPromise(Fiber.join(f2)), true)
  const elapsedMs = Date.now() - startedAt
  assert.ok(elapsedMs >= 90)
  assert.equal(executed.length, 1)
  assert.equal(executed[0]?.kind, "external")
  if (executed[0]?.kind === "external") {
    assert.equal(executed[0].reason, "u1 拍了拍 bot；u2 拍了拍 bot")
    assert.ok(executed[0].time >= startedAt + 80)
  }

  // 2. 用户先触发防抖事件（带 actor），紧接着在窗口内追发不带 @ 的普通消息：自动合并为单次 message 回合且保留事件原因
  const pokeFiber = await Effect.runPromise(
    Effect.forkDetach(
      coordinator.submitExternal({
        channel: key,
        reason: "u1 拍了拍 bot",
        source: "event:nudge",
        time: Date.now(),
        debounce: true,
        actor: actorA,
      }),
    ),
  )
  await Effect.runPromise(Effect.sleep("25 millis"))
  const followMsgFiber = await Effect.runPromise(
    Effect.forkDetach(
      coordinator.submitMessage({
        key,
        presetId,
        context: "ctx-u1",
        message: mkMessage("m-after-poke", actorA, "在吗帮个忙", Date.now()),
        triggered: false,
        now: Date.now(),
      }),
    ),
  )
  assert.equal(await Effect.runPromise(Fiber.join(pokeFiber)), true)
  assert.equal(await Effect.runPromise(Fiber.join(followMsgFiber)), true)
  assert.equal(executed.length, 2)
  assert.deepEqual(executed[1], {
    kind: "message",
    ids: ["m-after-poke"],
    reason: "u1 拍了拍 bot",
  })

  // 3. 用户先 @ 触发消息防抖，随后在窗口内又发来防抖事件：合并进同一次 message 回合，不重复触发第二次回合
  const atFiber = await Effect.runPromise(
    Effect.forkDetach(
      coordinator.submitMessage({
        key,
        presetId,
        context: "ctx-at",
        message: mkMessage("m-at", actorA, "@bot 看看", Date.now()),
        triggered: true,
        now: Date.now(),
      }),
    ),
  )
  await Effect.runPromise(Effect.sleep("25 millis"))
  const pokeAfterAt = await Effect.runPromise(
    Effect.forkDetach(
      coordinator.submitExternal({
        channel: key,
        reason: "u1 拍了拍 bot",
        source: "event:nudge",
        time: Date.now(),
        debounce: true,
        actor: actorA,
      }),
    ),
  )
  assert.equal(await Effect.runPromise(Fiber.join(atFiber)), true)
  assert.equal(await Effect.runPromise(Fiber.join(pokeAfterAt)), true)
  assert.equal(executed.length, 3)
  assert.deepEqual(executed[2], {
    kind: "message",
    ids: ["m-at"],
    reason: "u1 拍了拍 bot",
  })

  // 4. 防抖外部事件进入思考但尚未提交时，发起人追发消息立即抢占旧推理并合并为单次 message 回合
  const gateStarted = await Effect.runPromise(Deferred.make<void>())
  const gateRelease = await Effect.runPromise(Deferred.make<void>())
  holdExternal = { started: gateStarted, release: gateRelease, enterCommitOnRelease: true }

  const thinkingPoke = await Effect.runPromise(
    Effect.forkDetach(
      coordinator.submitExternal({
        channel: key,
        reason: "u1 拍了拍 bot",
        source: "event:nudge",
        time: Date.now(),
        debounce: true,
        actor: actorA,
      }),
    ),
  )
  await Effect.runPromise(Deferred.await(gateStarted))
  const preemptingMsg = await Effect.runPromise(
    Effect.forkDetach(
      coordinator.submitMessage({
        key,
        presetId,
        context: "ctx-preempt",
        message: mkMessage("m-preempt", actorA, "别急我还没说完", Date.now()),
        triggered: false,
        now: Date.now(),
      }),
    ),
  )
  assert.equal(await Effect.runPromise(Fiber.join(thinkingPoke)), true)
  assert.equal(await Effect.runPromise(Fiber.join(preemptingMsg)), true)
  assert.equal(executed.length, 4)
  assert.deepEqual(executed[3], {
    kind: "message",
    ids: ["m-preempt"],
    reason: "u1 拍了拍 bot",
  })
})
