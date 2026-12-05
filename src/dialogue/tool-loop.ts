import { Cause, Duration, Effect, Exit, Option, Schema } from "effect"
import { InvalidReply } from "./invalid-reply"
import { type Channel } from "../channels/channel"
import { type ModelInput, type ModelMessage, type ModelToolCall } from "../models/model"
import { type NoteId } from "../notebook/note"
import { NotebookQueryArguments, notebookQueryTool } from "./tools/notebook-query"
import { ModelGateway } from "../models/gateway"
import { NotebookStore } from "../notebook/store"
import { WakeUpToolArguments, wakeUpTool } from "./tools/wake-up"
import { executeWakeUpTool } from "./tools/execute-wake-up"
import { escapeXml } from "./context/xml"
import { parseChannelResponse } from "./response/parse-xml"

export const MaxParseRewriteRetries = 2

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

const previewText = (value: string, maxChars = 600): string =>
  value.length <= maxChars ? value : `${value.slice(0, maxChars)}...(共${value.length}字符)`

const formatParseReceipt = (reason: string): string =>
  [
    `<protocol-receipt status="rejected">`,
    `系统协议回执（非聊天参与者消息）：你上一次输出的回复未能通过 XML 响应协议解析（${escapeXml(reason)}），尚未发送任何消息或执行任何动作。`,
    `请保留原本的角色想法与动作内容，修正 XML 格式问题后，直接重新输出完整的 <response>...</response> XML（不要在角色发言中提及本次回执，不要输出 XML 外的任何正文或 Markdown 围栏）。`,
    `</protocol-receipt>`,
  ].join("\n")

// 工具按调用顺序执行；最终无工具回复若 XML 解析出错，附带协议回执打回重写（最多重试 2 次）。
export const generateChannelResponse = Effect.fn("generateChannelResponse")(function* (
  channel: Channel,
  context: ModelInput,
  initialNoteIds: ReadonlyArray<NoteId>,
  timezone: string,
  tryEnterCommit?: Effect.Effect<boolean>,
  webAccess?: boolean,
) {
  const model = yield* ModelGateway
  const notebook = yield* NotebookStore
  let input: ModelInput = {
    ...context,
    tools: [notebookQueryTool, wakeUpTool],
    ...(webAccess === true ? { webAccess: true } : {}),
  }
  let noteIds = initialNoteIds
  let toolRounds = 0
  let parseRetries = 0

  while (true) {
    const output = yield* model.generate(input)
    if (output.toolCalls === undefined) {
      const parsed = yield* Effect.exit(parseChannelResponse(output.text))
      if (Exit.isSuccess(parsed)) {
        return { text: output.text, response: parsed.value, noteIds }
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
        if (call.name !== "notebook-query") {
          yield* Effect.logDebug(`模型请求了未注册的工具：[${call.id}] ${call.name}`)
          return yield* Effect.fail(new InvalidReply({ reason: "未知工具" }))
        }
        const args = yield* parseArguments(call.arguments).pipe(
          Effect.tapError(() =>
            Effect.logDebug(`工具参数校验失败：[${call.id}] notebook-query -> ${previewText(call.arguments, 300)}`),
          ),
          Effect.mapError(() => new InvalidReply({ reason: "记事本查询参数无效" })),
        )
        return { type: "notebook", call, queries: args.queries }
      }),
    )

    if (
      tryEnterCommit !== undefined &&
      calls.some((item) => item.type === "wake-up" && item.args.operation !== "query")
    ) {
      const allowed = yield* tryEnterCommit
      if (!allowed) {
        yield* Effect.logDebug(`第 ${round} 轮工具含写操作但已被后续新消息抢占，放弃执行`)
        return undefined
      }
    }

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
      }),
    )

    yield* Effect.logDebug(`第 ${round} 轮工具执行完成：${results.map((result) => result.summary).join("; ")}`)
    noteIds = [...noteIds, ...results.flatMap((result) => result.noteIds)]
    const toolMessages: ReadonlyArray<ModelMessage> = results.map((result) => ({
      role: "tool",
      toolCallId: result.callId,
      content: result.content,
    }))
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
      ],
    }
  }
})
