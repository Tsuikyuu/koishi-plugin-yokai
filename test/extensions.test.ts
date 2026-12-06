import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import test from "node:test"
import SQLite from "@koishijs/plugin-database-sqlite"
import { Context } from "koishi"
import { Deferred, Effect, Fiber, Layer, Schema, Semaphore } from "effect"
import type { ChannelKey } from "../src/channels/channel"
import { Message, MessageId, ParticipantId } from "../src/channels/message"
import { ChannelMediaStore } from "../src/channels/media"
import { ChannelPlatform, type ChannelHistory } from "../src/channels/messaging"
import type { ChannelOutboundAction } from "../src/channels/message-action"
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
