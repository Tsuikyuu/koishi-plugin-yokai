import { Array as Arr, Effect, Layer, Redacted, Schema } from "effect"
import { ModelGateway, type ModelCapabilities } from "../gateway"
import { ModelHttp } from "../http/client"
import { ModelError } from "../model"
import { DefaultBaseUrl } from "../provider"
import type { GeminiConfig } from "./config"
import { requestContents } from "./messages"
import { GenerateContentResponse, type ModelContent, type Part, StreamContentChunk } from "./protocol"

const invalid = () => new ModelError({ kind: "InvalidResponse" })
const incomplete = () => new ModelError({ kind: "IncompleteResponse" })
const decodeChunkJson = Schema.decodeUnknownEffect(Schema.fromJsonString(GenerateContentResponse))
const decodeContentChunk = Schema.decodeUnknownEffect(StreamContentChunk)

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const clip = (value: string, max = 240): string => (value.length <= max ? value : `${value.slice(0, max)}...`)

// 连续无签名的同类型文本分片合并为单个文本 part（收尾签名挂在同一文本块上）；已带签名或非文本 part 保持原粒度与顺序。
const appendStreamPart = (
  parts: ReadonlyArray<typeof Part.Type>,
  next: typeof Part.Type,
): Array<typeof Part.Type> => {
  const prev = parts[parts.length - 1]
  if (
    prev !== undefined &&
    "text" in prev &&
    "text" in next &&
    (prev.thought === true) === (next.thought === true) &&
    prev.thoughtSignature === undefined
  ) {
    const merged: typeof Part.Type = {
      text: prev.text + next.text,
      ...(prev.thought === undefined ? {} : { thought: prev.thought }),
      ...(next.thoughtSignature === undefined ? {} : { thoughtSignature: next.thoughtSignature }),
    }
    return [...parts.slice(0, -1), merged]
  }
  if (
    parts.length > 0 &&
    "text" in next &&
    next.text === "" &&
    next.thought === undefined &&
    next.thoughtSignature === undefined
  ) {
    return [...parts]
  }
  return [...parts, next]
}

const describeServerActivity = (
  parts: ReadonlyArray<(typeof ModelContent.Type)["parts"][number]>,
  groundingMetadata: unknown,
  urlContextMetadata: unknown,
): string | undefined => {
  const segments: string[] = []
  const responsesById = new Map<string, Readonly<Record<string, unknown>>>()
  for (const part of parts) {
    if ("toolResponse" in part && typeof part.toolResponse.id === "string") {
      responsesById.set(part.toolResponse.id, part.toolResponse)
    }
  }
  const serverCalls = parts.flatMap((part) => ("toolCall" in part ? [part.toolCall] : []))
  if (serverCalls.length > 0) {
    const formatted = serverCalls.map((call) => {
      const kind =
        typeof call.toolType === "string"
          ? call.toolType
          : typeof call.toolName === "string"
            ? call.toolName
            : "tool"
      const args = call.args === undefined ? "" : clip(JSON.stringify(call.args))
      const paired = typeof call.id === "string" ? responsesById.get(call.id) : undefined
      const outLen = paired?.response === undefined ? undefined : JSON.stringify(paired.response).length
      return `${kind}(${args})${outLen === undefined ? "" : ` -> ${outLen}字符`}`
    })
    segments.push(`服务端调用=[${formatted.join("; ")}]`)
  }
  if (isRecord(urlContextMetadata) && Array.isArray(urlContextMetadata.urlMetadata)) {
    const urls = urlContextMetadata.urlMetadata.flatMap((entry) => {
      if (!isRecord(entry) || typeof entry.retrievedUrl !== "string") return []
      const status =
        typeof entry.urlRetrievalStatus === "string"
          ? entry.urlRetrievalStatus.replace(/^URL_RETRIEVAL_STATUS_/, "")
          : "UNKNOWN"
      return [`${entry.retrievedUrl} (${status})`]
    })
    if (urls.length > 0) segments.push(`URL抓取=[${urls.join(", ")}]`)
  }
  if (isRecord(groundingMetadata)) {
    const queries = Array.isArray(groundingMetadata.webSearchQueries)
      ? groundingMetadata.webSearchQueries.filter((q): q is string => typeof q === "string" && q !== "")
      : []
    if (queries.length > 0) segments.push(`搜索词=${JSON.stringify(queries)}`)
    if (Array.isArray(groundingMetadata.groundingChunks) && groundingMetadata.groundingChunks.length > 0) {
      const titles = groundingMetadata.groundingChunks
        .flatMap((chunk) => {
          if (!isRecord(chunk) || !isRecord(chunk.web)) return []
          const label = typeof chunk.web.title === "string" && chunk.web.title !== "" ? chunk.web.title : chunk.web.uri
          return typeof label === "string" && label !== "" ? [clip(label, 60)] : []
        })
        .slice(0, 5)
      segments.push(
        `参考来源=${groundingMetadata.groundingChunks.length}条${titles.length === 0 ? "" : `（${titles.join(" | ")}）`}`,
      )
    }
  }
  return segments.length === 0 ? undefined : `Gemini 联网工具详情：${segments.join("，")}`
}

export const ModelGatewayGemini = (
  config: GeminiConfig,
  capabilities: ModelCapabilities = { imageInput: true },
) =>
  Layer.effect(
    ModelGateway,
    Effect.gen(function* () {
      const http = yield* ModelHttp
      const baseUrl = (config.baseUrl ?? DefaultBaseUrl.gemini).replace(/\/+$/, "")
      const model = config.model.replace(/^models\//, "")
      return ModelGateway.of({
        capabilities,
        generate: Effect.fn("ModelGatewayGemini.generate")(function* (input) {
          const contents = yield* requestContents(input)
          const instructions = input.messages
            .filter((message) => message.role === "system")
            .map((message) => ({ text: message.content }))
          const wireTools = [
            ...(input.tools === undefined
              ? []
              : [
                  {
                    functionDeclarations: input.tools.map((tool) => ({
                      name: tool.name,
                      description: tool.description,
                      parametersJsonSchema: tool.parameters,
                    })),
                  },
                ]),
            ...(input.webAccess === true ? [{ googleSearch: {} }, { urlContext: {} }] : []),
          ]
          const events = yield* http.postSse({
            url: `${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
            apiKey: config.apiKey,
            auth: "x-goog-api-key",
            idleTimeoutMs: config.timeoutMs,
            body: {
              contents,
              ...(instructions.length === 0 ? {} : { systemInstruction: { parts: instructions } }),
              generationConfig: {
                ...(config.thinkingLevel === undefined
                  ? {}
                  : { thinkingConfig: { thinkingLevel: config.thinkingLevel.toUpperCase() } }),
                ...(config.maxOutputTokens === undefined ? {} : { maxOutputTokens: config.maxOutputTokens }),
                ...(config.stopSequences?.length ? { stopSequences: config.stopSequences } : {}),
                ...(config.seed === undefined ? {} : { seed: config.seed }),
                ...(config.presencePenalty === undefined ? {} : { presencePenalty: config.presencePenalty }),
                ...(config.frequencyPenalty === undefined ? {} : { frequencyPenalty: config.frequencyPenalty }),
              },
              ...(config.safetySettings?.length ? { safetySettings: config.safetySettings } : {}),
              ...(wireTools.length === 0 ? {} : { tools: wireTools }),
              ...(input.webAccess === true && input.tools !== undefined
                ? { toolConfig: { includeServerSideToolInvocations: true } }
                : {}),
            },
          })
          if (events.length === 0) return yield* Effect.fail(invalid())
          let finishReason: string | undefined
          let groundingMetadata: unknown
          let urlContextMetadata: unknown
          let parts: Array<typeof Part.Type> = []
          for (const event of events) {
            const chunk = yield* decodeChunkJson(event.data).pipe(Effect.mapError(invalid))
            const blocked = chunk.promptFeedback?.blockReason
            if (blocked !== undefined && blocked !== "BLOCK_REASON_UNSPECIFIED") {
              return yield* Effect.fail(incomplete())
            }
            const candidate = chunk.candidates?.[0]
            if (chunk.candidates?.length !== 1 || candidate === undefined) {
              return yield* Effect.fail(invalid())
            }
            if (candidate.finishReason !== undefined) {
              if (finishReason !== undefined) return yield* Effect.fail(invalid())
              if (candidate.finishReason !== "STOP") return yield* Effect.fail(incomplete())
              finishReason = candidate.finishReason
            }
            if (candidate.groundingMetadata !== undefined) groundingMetadata = candidate.groundingMetadata
            if (candidate.urlContextMetadata !== undefined) urlContextMetadata = candidate.urlContextMetadata
            if (candidate.content !== undefined) {
              const decoded = yield* decodeContentChunk(candidate.content).pipe(Effect.mapError(invalid))
              for (const part of decoded.parts ?? []) {
                parts = appendStreamPart(parts, part)
              }
            }
          }
          if (finishReason !== "STOP") return yield* Effect.fail(incomplete())
          if (!Arr.isArrayNonEmpty(parts)) return yield* Effect.fail(invalid())
          const content: typeof ModelContent.Type = { role: "model", parts }
          const visible = content.parts.filter((part) => part.thought !== true)
          const serverSummary = describeServerActivity(visible, groundingMetadata, urlContextMetadata)
          if (serverSummary !== undefined) yield* Effect.logDebug(serverSummary)
          const text = visible.flatMap((part) => ("text" in part ? [part.text] : [])).join("")
          const calls = visible.flatMap((part) => ("functionCall" in part ? [part.functionCall] : []))
          if (Arr.isArrayNonEmpty(calls)) {
            if (input.tools === undefined) return yield* Effect.fail(incomplete())
            const tools = input.tools
            const toolCalls = Arr.map(calls, (call, index) => ({
              // Gemini 可省略调用 ID；本地 ID 只供工具循环关联结果，不回传给供应商。
              id: call.id ?? `gemini-${input.messages.length}-${index}`,
              name: call.name,
              arguments: JSON.stringify(call.args ?? {}),
            }))
            if (
              new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length ||
              toolCalls.some((call) => !tools.some((tool) => tool.name === call.name))
            ) {
              return yield* Effect.fail(invalid())
            }
            return {
              text,
              toolCalls,
              continuation: Redacted.make({ api: "gemini-generate-content", content }),
            }
          }
          if (text.trim() === "") return yield* Effect.fail(invalid())
          return { text }
        }),
      })
    }),
  )
