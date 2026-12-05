import { Array as Arr, Effect, Layer, Redacted, Schema } from "effect"
import { ModelGateway, type ModelCapabilities } from "../gateway"
import { ModelError } from "../model"
import type { ReasoningEffort } from "../deepseek/config"
import type { ChatCompletionsConfig } from "./config"
import { ModelHttp } from "../http/client"
import { requestMessages } from "./messages"
import { CompletionChunk, ToolCalls } from "./protocol"

const invalid = () => new ModelError({ kind: "InvalidResponse" })
const incomplete = () => new ModelError({ kind: "IncompleteResponse" })
const decodeChunk = Schema.decodeUnknownEffect(Schema.fromJsonString(CompletionChunk))

export const ModelGatewayChatCompletions = (
  config: ChatCompletionsConfig & {
    readonly baseUrl: string
    readonly reasoningEffort?: ReasoningEffort
    readonly webTools?: ReadonlyArray<unknown>
  },
  // DeepSeek Flash 原生支持图片；具体模型由调用方按模型目录声明覆盖。
  capabilities: ModelCapabilities = { imageInput: true },
) =>
  Layer.effect(
    ModelGateway,
    Effect.gen(function* () {
      const http = yield* ModelHttp
      return ModelGateway.of({
        capabilities,
        generate: Effect.fn("ModelGatewayChatCompletions.generate")(function* (input) {
          const messages = yield* requestMessages(input)
          const wireTools = [
            ...(input.tools ?? []).map((tool) => ({ type: "function", function: tool })),
            ...(input.webAccess === true ? (config.webTools ?? []) : []),
          ]
          const events = yield* http.postSse({
            url: `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`,
            apiKey: config.apiKey,
            idleTimeoutMs: config.timeoutMs,
            body: {
              model: config.model,
              stream: true,
              ...(config.temperature === undefined ? {} : { temperature: config.temperature }),
              ...(config.topP === undefined ? {} : { top_p: config.topP }),
              ...(config.reasoningEffort === undefined ? {} : { reasoning_effort: config.reasoningEffort }),
              ...(config.maxOutputTokens === undefined ? {} : { max_tokens: config.maxOutputTokens }),
              ...(config.stopSequences?.length ? { stop: config.stopSequences } : {}),
              messages,
              ...(wireTools.length === 0 ? {} : { tools: wireTools }),
            },
          })
          if (events.length === 0) return yield* Effect.fail(invalid())
          let sawDone = false
          let finishReason: string | undefined
          let content = ""
          let hasContent = false
          let reasoningContent = ""
          let hasReasoning = false
          let refusal = ""
          let annotations: ReadonlyArray<unknown> = []
          const toolCallDrafts = new Map<
            number,
            { readonly id: string; readonly type: string; readonly name: string; readonly arguments: string }
          >()

          for (const event of events) {
            if (sawDone) return yield* Effect.fail(invalid())
            if (event.data === "[DONE]") {
              sawDone = true
              continue
            }
            const chunk = yield* decodeChunk(event.data).pipe(Effect.mapError(invalid))
            if (chunk.error != null) return yield* Effect.fail(incomplete())
            const [choice, ...extraChoices] = chunk.choices
            if (choice === undefined) continue
            if (extraChoices.length > 0) return yield* Effect.fail(invalid())
            if (choice.index !== undefined && choice.index !== 0) return yield* Effect.fail(invalid())
            const { delta } = choice
            if (delta.role != null && delta.role !== "assistant") return yield* Effect.fail(invalid())
            if (typeof delta.content === "string") {
              hasContent = true
              content += delta.content
            }
            if (typeof delta.reasoning_content === "string") {
              hasReasoning = true
              reasoningContent += delta.reasoning_content
            }
            if (typeof delta.refusal === "string") {
              refusal += delta.refusal
            }
            if (delta.annotations != null) {
              annotations = [...annotations, ...delta.annotations]
            }
            if (delta.tool_calls != null) {
              for (const call of delta.tool_calls) {
                if (!Number.isInteger(call.index) || call.index < 0) return yield* Effect.fail(invalid())
                const prev = toolCallDrafts.get(call.index) ?? { id: "", type: "", name: "", arguments: "" }
                if (call.id != null && call.id !== "" && prev.id !== "" && prev.id !== call.id) {
                  return yield* Effect.fail(invalid())
                }
                if (call.type != null && call.type !== "" && prev.type !== "" && prev.type !== call.type) {
                  return yield* Effect.fail(invalid())
                }
                toolCallDrafts.set(call.index, {
                  id: prev.id !== "" ? prev.id : (call.id ?? ""),
                  type: prev.type !== "" ? prev.type : (call.type ?? ""),
                  name: prev.name + (call.function?.name ?? ""),
                  arguments: prev.arguments + (call.function?.arguments ?? ""),
                })
              }
            }
            if (choice.finish_reason != null && choice.finish_reason !== "") {
              if (finishReason !== undefined) return yield* Effect.fail(invalid())
              finishReason = choice.finish_reason
            }
          }

          if (!sawDone || finishReason === undefined) return yield* Effect.fail(incomplete())
          const rawToolCalls: unknown[] = []
          for (let index = 0; index < toolCallDrafts.size; index++) {
            const draft = toolCallDrafts.get(index)
            if (draft === undefined) return yield* Effect.fail(invalid())
            rawToolCalls.push({
              id: draft.id,
              type: draft.type,
              function: { name: draft.name, arguments: draft.arguments },
            })
          }

          if (annotations.length > 0) {
            const sources = annotations
              .flatMap((entry) => {
                if (typeof entry !== "object" || entry === null) return []
                const citation = Reflect.get(entry, "url_citation")
                if (typeof citation === "object" && citation !== null) {
                  const title = Reflect.get(citation, "title")
                  const url = Reflect.get(citation, "url")
                  if (typeof title === "string" && title !== "" && typeof url === "string" && url !== "") {
                    return [`${title} (${url})`]
                  }
                  if (typeof url === "string" && url !== "") return [url]
                }
                return []
              })
              .slice(0, 5)
            yield* Effect.logDebug(
              `Chat Completions 服务端联网引用（共 ${annotations.length} 条）${sources.length === 0 ? "" : `：${sources.join(" | ")}`}`,
            )
          }
          // 思考模式带工具时须续接原始推理；仅保存在不透明字段中，不进入角色正文或调用记录。
          const continuation =
            input.tools === undefined || !hasReasoning
              ? {}
              : {
                  continuation: Redacted.make({
                    api: "chat-completions",
                    reasoning_content: reasoningContent,
                  }),
                }
          if (finishReason === "tool_calls" && input.tools !== undefined) {
            const calls = yield* Schema.decodeUnknownEffect(ToolCalls)(rawToolCalls).pipe(Effect.mapError(invalid))
            const tools = input.tools
            if (
              new Set(calls.map((call) => call.id)).size !== calls.length ||
              calls.some((call) => !tools.some((tool) => tool.name === call.function.name))
            ) {
              return yield* Effect.fail(invalid())
            }
            return {
              text: content,
              ...continuation,
              toolCalls: Arr.map(calls, (call) => ({
                id: call.id,
                name: call.function.name,
                arguments: call.function.arguments,
              })),
            }
          }
          if (finishReason !== "stop" || rawToolCalls.length !== 0) {
            return yield* Effect.fail(incomplete())
          }
          // 图片未通过内容审核时正文被剥离，按未完成响应处理，不把拒答说明当角色发言。
          if (refusal !== "") {
            return yield* Effect.fail(incomplete())
          }
          if (!hasContent || content.trim() === "") {
            return yield* Effect.fail(invalid())
          }
          return { text: content, ...continuation }
        }),
      })
    }),
  )
