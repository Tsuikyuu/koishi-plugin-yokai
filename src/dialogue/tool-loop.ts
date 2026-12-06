import { createHash } from "node:crypto"
import { Cause, Duration, Effect, Exit, Option, Redacted, Schema } from "effect"
import { InvalidReply } from "./invalid-reply"
import { type Channel, type ChannelKey } from "../channels/channel"
import type { CharacterId } from "../characters/character"
import type {
  ExtensionAction,
  ExtensionTool,
  ExtensionToolCallRecord,
  ExtensionTriggerType,
  InboundImage,
  ToolCallContext,
  ToolCallOutput,
} from "../extensions/extension"
import {
  type ModelInput,
  type ModelMessage,
  type ModelTool,
  type ModelToolCall,
  type ModelUserPart,
} from "../models/model"
import { type NoteId } from "../notebook/note"
import { NotebookQueryArguments, notebookQueryTool } from "./tools/notebook-query"
import { ModelGateway } from "../models/gateway"
import { NotebookStore } from "../notebook/store"
import { WakeUpToolArguments, wakeUpTool } from "./tools/wake-up"
import { executeWakeUpTool } from "./tools/execute-wake-up"
import { escapeXml } from "./context/xml"
import { parseChannelResponse } from "./response/parse-xml"

export const MaxParseRewriteRetries = 2

export interface GenerateChannelResponseOptions {
  readonly extensionTools?: ReadonlyArray<ExtensionTool>
  readonly customActions?: ReadonlyArray<ExtensionAction>
  readonly toolContext?: {
    readonly characterId: CharacterId
    readonly channel: ChannelKey
    readonly direct: boolean
    readonly triggerType: ExtensionTriggerType
    readonly attachments: ReadonlyArray<InboundImage>
  }
}

const parseArguments = Schema.decodeUnknownEffect(Schema.fromJsonString(NotebookQueryArguments), {
  onExcessProperty: "error",
})

const parseWakeUp = Schema.decodeUnknownEffect(Schema.fromJsonString(WakeUpToolArguments), {
  onExcessProperty: "error",
})

type ParsedToolCall =
  | { readonly type: "wake-up"; readonly call: ModelToolCall; readonly args: typeof WakeUpToolArguments.Type }
  | {
      readonly type: "notebook"
      readonly call: ModelToolCall
      readonly queries: (typeof NotebookQueryArguments.Type)["queries"]
    }
  | { readonly type: "extension"; readonly call: ModelToolCall; readonly tool: ExtensionTool }

const previewText = (value: string, maxChars = 600): string =>
  value.length <= maxChars ? value : `${value.slice(0, maxChars)}...(共${value.length}字符)`

const formatParseReceipt = (reason: string): string =>
  [
    `<protocol-receipt status="rejected">`,
    `系统协议回执（非聊天参与者消息）：你上一次输出的回复未能通过 XML 响应协议解析（${escapeXml(reason)}），尚未发送任何消息或执行任何动作。`,
    `请保留原本的角色想法与动作内容，修正 XML 格式问题后，直接重新输出完整的 <response>...</response> XML（不要在角色发言中提及本次回执，不要输出 XML 外的任何正文或 Markdown 围栏）。`,
    `</protocol-receipt>`,
  ].join("\n")

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const decodeExtensionArguments = (raw: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string } => {
  if (raw.trim() === "") return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(raw) }
  } catch (error) {
    return { ok: false, reason: describeError(error) }
  }
}

// 工具按调用顺序执行；最终无工具回复若 XML 解析出错，附带协议回执打回重写（最多重试 2 次）。
export const generateChannelResponse = Effect.fn("generateChannelResponse")(function* (
  channel: Channel,
  context: ModelInput,
  initialNoteIds: ReadonlyArray<NoteId>,
  timezone: string,
  tryEnterCommit?: Effect.Effect<boolean>,
  webAccess?: boolean,
  options?: GenerateChannelResponseOptions,
) {
  const model = yield* ModelGateway
  const notebook = yield* NotebookStore
  const extensionTools = options?.extensionTools ?? []
  const extensionToolsByName = new Map(extensionTools.map((tool) => [tool.definition.name, tool]))
  const tools: readonly [ModelTool, ...ModelTool[]] = [
    notebookQueryTool,
    wakeUpTool,
    ...extensionTools.map((tool) => tool.definition),
  ]
  let input: ModelInput = {
    ...context,
    tools,
    ...(webAccess === true ? { webAccess: true } : {}),
  }
  let noteIds = initialNoteIds
  let toolRounds = 0
  let parseRetries = 0
  let nextGenImageIndex = 1
  const generatedAttachments: InboundImage[] = []
  const recordedToolCalls: ExtensionToolCallRecord[] = []

  const readInboundImage = (ref: string): InboundImage | undefined =>
    options?.toolContext?.attachments.find((item) => item.ref === ref) ??
    generatedAttachments.find((item) => item.ref === ref)

  const toolCallContext: ToolCallContext = {
    characterId: options?.toolContext?.characterId ?? channel.presetId,
    channel: options?.toolContext?.channel ?? { platform: channel.platform, channelId: channel.channelId },
    direct: options?.toolContext?.direct ?? false,
    triggerType: options?.toolContext?.triggerType ?? "message",
    readInboundImage,
  }

  while (true) {
    const output = yield* model.generate(input)
    if (output.toolCalls === undefined) {
      const parsed = yield* Effect.exit(parseChannelResponse(output.text, options?.customActions))
      if (Exit.isSuccess(parsed)) {
        return {
          text: output.text,
          response: parsed.value,
          noteIds,
          generatedAttachments,
          toolCalls: recordedToolCalls,
        }
      }
      const failure = Cause.findErrorOption(parsed.cause)
      if (Option.isNone(failure) || parseRetries >= MaxParseRewriteRetries) {
        yield* Effect.logDebug(`模型最终输出：\n${output.text}`)
        return yield* Effect.failCause(parsed.cause)
      }
      parseRetries += 1
      const error = failure.value
      yield* Effect.logDebug(
        `模型输出解析失败，打回重写（第 ${parseRetries}/${MaxParseRewriteRetries} 次，${error.message}）：\n${output.text}`,
      )
      const rejectedAssistant: ModelMessage = {
        role: "assistant",
        content: output.text,
        ...(output.continuation === undefined ? {} : { continuation: output.continuation }),
      }
      const receiptMessage: ModelMessage = {
        role: "user",
        content: formatParseReceipt(error.message),
      }
      input = {
        ...input,
        messages: [...input.messages, rejectedAssistant, receiptMessage],
      }
      continue
    }

    const round = toolRounds + 1
    const draftHint = output.text.trim() === "" ? "" : `，附带草稿=${output.text.length}字符`
    yield* Effect.logDebug(
      `第 ${round} 轮模型请求工具（共 ${output.toolCalls.length} 项${draftHint}）：${output.toolCalls.map((call) => `[${call.id}] ${call.name}(${previewText(call.arguments, 300)})`).join("; ")}`,
    )
    if (toolRounds === 8) {
      yield* Effect.logDebug("工具调用已达 8 轮上限，中止本轮生成")
      return yield* Effect.fail(new InvalidReply({ reason: "工具调用超过 8 轮" }))
    }
    toolRounds = round

    const calls = yield* Effect.forEach(output.toolCalls, (call): Effect.Effect<ParsedToolCall, InvalidReply> =>
      Effect.gen(function* () {
        if (call.name === "wake-up") {
          const args = yield* parseWakeUp(call.arguments).pipe(
            Effect.tapError(() =>
              Effect.logDebug(`工具参数校验失败：[${call.id}] wake-up -> ${previewText(call.arguments, 300)}`),
            ),
            Effect.mapError(() => new InvalidReply({ reason: "wake-up 工具参数无效" })),
          )
          return { type: "wake-up", call, args }
        }
        if (call.name === "notebook-query") {
          const args = yield* parseArguments(call.arguments).pipe(
            Effect.tapError(() =>
              Effect.logDebug(`工具参数校验失败：[${call.id}] notebook-query -> ${previewText(call.arguments, 300)}`),
            ),
            Effect.mapError(() => new InvalidReply({ reason: "记事本查询参数无效" })),
          )
          return { type: "notebook", call, queries: args.queries }
        }
        const extensionTool = extensionToolsByName.get(call.name)
        if (extensionTool !== undefined) {
          return { type: "extension", call, tool: extensionTool }
        }
        yield* Effect.logDebug(`模型请求了未注册的工具：[${call.id}] ${call.name}`)
        return yield* Effect.fail(new InvalidReply({ reason: "未知工具" }))
      }),
    )

    if (
      tryEnterCommit !== undefined &&
      calls.some(
        (item) =>
          (item.type === "wake-up" && item.args.operation !== "query") ||
          (item.type === "extension" && item.tool.write === true),
      )
    ) {
      const allowed = yield* tryEnterCommit
      if (!allowed) {
        yield* Effect.logDebug(`第 ${round} 轮工具含写操作但已被后续新消息抢占，放弃执行`)
        return undefined
      }
    }

    const roundGeneratedImages: InboundImage[] = []
    const results = yield* Effect.forEach(calls, (item) =>
      Effect.gen(function* () {
        if (item.type === "wake-up") {
          const [elapsed, value] = yield* Effect.timed(executeWakeUpTool(channel, timezone, item.args))
          const content = JSON.stringify(value)
          return {
            callId: item.call.id,
            content,
            noteIds: [],
            summary: `[${item.call.id}] wake-up[${item.args.operation}]（${Math.round(Duration.toMillis(elapsed))}ms） -> ${previewText(content)}`,
          }
        }
        if (item.type === "notebook") {
          const [elapsed, pages] = yield* Effect.timed(
            Effect.forEach(item.queries, (query) => notebook.query(channel.id, query), {
              concurrency: "unbounded",
            }),
          )
          const totalNotes = pages.reduce((sum, page) => sum + page.notes.length, 0)
          const content = JSON.stringify({ results: pages })
          return {
            callId: item.call.id,
            content,
            noteIds: pages.flatMap((page) =>
              page.notes.flatMap((note) => [note.id, ...note.relations.map((relation) => relation.note.id)]),
            ),
            summary: `[${item.call.id}] notebook-query（${item.queries.length}项查询，命中${totalNotes}条，${Math.round(Duration.toMillis(elapsed))}ms） -> ${previewText(content)}`,
          }
        }
        const decoded = decodeExtensionArguments(item.call.arguments)
        const [elapsed, toolOutput] = yield* Effect.timed(
          decoded.ok
            ? Effect.tryPromise({
                try: () => Promise.resolve(item.tool.execute(decoded.value, toolCallContext)),
                catch: (error) => error,
              }).pipe(
                Effect.catch((error) =>
                  Effect.succeed<ToolCallOutput>({
                    ok: false,
                    content: JSON.stringify({
                      ok: false,
                      error: "tool_execution_failed",
                      detail: describeError(error),
                    }),
                  }),
                ),
              )
            : Effect.succeed<ToolCallOutput>({
                ok: false,
                content: JSON.stringify({
                  ok: false,
                  error: "invalid_arguments",
                  detail: decoded.reason,
                }),
              }),
        )
        recordedToolCalls.push({
          name: item.tool.definition.name,
          ok: toolOutput.ok,
          content: toolOutput.content,
        })
        const addedRefs: string[] = []
        if (toolOutput.images !== undefined && toolOutput.images.length > 0) {
          for (const image of toolOutput.images) {
            if (image.bytes.byteLength === 0) continue
            const ref = `gen_${nextGenImageIndex++}`
            const sha256 = image.sha256 ?? createHash("sha256").update(image.bytes).digest("hex")
            const attachment: InboundImage = {
              ref,
              sha256,
              mimeType: image.mimeType,
              byteLength: image.bytes.byteLength,
              bytes: image.bytes,
            }
            generatedAttachments.push(attachment)
            roundGeneratedImages.push(attachment)
            addedRefs.push(ref)
          }
        }
        const imageHint = addedRefs.length > 0 ? `，产出图片=[${addedRefs.join(", ")}]` : ""
        return {
          callId: item.call.id,
          content: toolOutput.content,
          noteIds: [],
          summary: `[${item.call.id}] ${item.tool.definition.name}[ok=${toolOutput.ok}]（${Math.round(Duration.toMillis(elapsed))}ms${imageHint}） -> ${previewText(toolOutput.content)}`,
        }
      }),
    )

    yield* Effect.logDebug(`第 ${round} 轮工具执行完成：${results.map((result) => result.summary).join("; ")}`)
    noteIds = [...noteIds, ...results.flatMap((result) => result.noteIds)]
    const toolMessages: ReadonlyArray<ModelMessage> = results.map((result) => ({
      role: "tool",
      toolCallId: result.callId,
      content: result.content,
    }))
    const previewMessages: ReadonlyArray<ModelMessage> =
      roundGeneratedImages.length > 0 && model.capabilities.imageInput
        ? [
            {
              role: "user",
              content: roundGeneratedImages.flatMap((image): ReadonlyArray<ModelUserPart> => [
                { type: "text", text: `<attachment ref="${escapeXml(image.ref)}" source="tool" />` },
                {
                  type: "image",
                  sha256: image.sha256,
                  mimeType: image.mimeType,
                  byteLength: image.byteLength,
                  data: Redacted.make(Buffer.from(image.bytes).toString("base64")),
                },
              ]),
            },
          ]
        : []
    input = {
      ...input,
      messages: [
        ...input.messages,
        {
          role: "assistant",
          content: output.text,
          toolCalls: output.toolCalls,
          ...(output.continuation === undefined ? {} : { continuation: output.continuation }),
        },
        ...toolMessages,
        ...previewMessages,
      ],
    }
  }
})
