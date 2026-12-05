import type { HTTP } from "koishi"
import { Effect, Layer, Redacted, Result } from "effect"
import { ModelError } from "../model"
import { ModelHttp, type ModelHttpRequest, type ModelHttpStreamRequest, type SseEvent } from "./client"
import { emptySseState, feedSseChunk } from "./sse"

type JsonOutcome = Result.Result<unknown, ModelError>
type SseOutcome = Result.Result<ReadonlyArray<SseEvent>, ModelError>

const authHeaders = (request: ModelHttpRequest): Record<string, string> =>
  request.auth === "x-goog-api-key"
    ? { "x-goog-api-key": Redacted.value(request.apiKey) }
    : { Authorization: `Bearer ${Redacted.value(request.apiKey)}` }

const statusError = (status: number) =>
  new ModelError({
    kind: status === 401 || status === 403 ? "Authentication" : status === 429 ? "RateLimit" : "Http",
    status,
  })

const fetchJson = (http: HTTP, request: ModelHttpRequest): Effect.Effect<unknown, ModelError> =>
  Effect.gen(function* () {
    const outcome = yield* Effect.tryPromise({
      try: async (signal): Promise<JsonOutcome> => {
        const response = await http<JsonOutcome>("GET", request.url, {
          signal,
          redirect: "error",
          headers: authHeaders(request),
          // 状态分类和正文解码由本边界完成，避免 HTTP 错误携带供应商正文。
          validateStatus: () => true,
          responseType: async (raw): Promise<JsonOutcome> => {
            if (!raw.ok) {
              await raw.body?.cancel()
              return Result.fail(statusError(raw.status))
            }
            try {
              return Result.succeed(await raw.json())
            } catch (error) {
              if (http.isError(error) && error.code === "ETIMEDOUT") {
                return Result.fail(new ModelError({ kind: "Timeout" }))
              }
              if (error instanceof Error && error.name === "AbortError") {
                return Result.fail(new ModelError({ kind: "Timeout" }))
              }
              return Result.fail(new ModelError({ kind: "InvalidResponse" }))
            }
          },
        })
        return response.data
      },
      catch: (error) =>
        new ModelError({ kind: http.isError(error) && error.code === "ETIMEDOUT" ? "Timeout" : "Transport" }),
    })
    return yield* Effect.fromResult(outcome)
  })

const fetchSse = (http: HTTP, request: ModelHttpStreamRequest): Effect.Effect<ReadonlyArray<SseEvent>, ModelError> =>
  Effect.gen(function* () {
    let timedOut = false
    const outcome = yield* Effect.tryPromise({
      try: async (signal): Promise<SseOutcome> => {
        const controller = new AbortController()
        const onOuterAbort = () => controller.abort(signal.reason)
        if (signal.aborted) {
          controller.abort(signal.reason)
        } else {
          signal.addEventListener("abort", onOuterAbort, { once: true })
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        const resetIdleTimer = () => {
          if (timer !== undefined) clearTimeout(timer)
          timer = setTimeout(() => {
            timedOut = true
            controller.abort()
          }, request.idleTimeoutMs)
        }
        resetIdleTimer()
        try {
          const response = await http<SseOutcome>("POST", request.url, {
            signal: controller.signal,
            redirect: "error",
            headers: {
              "Content-Type": "application/json",
              Accept: "text/event-stream",
              ...authHeaders(request),
            },
            data: request.body,
            // 状态分类和流式读取在同一 HTTP 生命周期内完成，统一受取消信号、空闲超时与 Koishi 全局超时保护。
            validateStatus: () => true,
            responseType: async (raw): Promise<SseOutcome> => {
              resetIdleTimer()
              if (!raw.ok) {
                await raw.body?.cancel()
                return Result.fail(statusError(raw.status))
              }
              const contentType = raw.headers.get("Content-Type")?.toLowerCase() ?? ""
              if (!contentType.includes("text/event-stream") || raw.body === null) {
                await raw.body?.cancel()
                return Result.fail(new ModelError({ kind: "InvalidResponse" }))
              }
              const reader = raw.body.getReader()
              const decoder = new TextDecoder()
              let state = emptySseState
              try {
                while (true) {
                  const { done, value } = await reader.read()
                  if (done) {
                    state = feedSseChunk(state, decoder.decode(), true)
                    return Result.succeed(state.events)
                  }
                  if (value.byteLength > 0) {
                    resetIdleTimer()
                    state = feedSseChunk(state, decoder.decode(value, { stream: true }), false)
                  }
                }
              } catch (error) {
                await reader.cancel().catch(() => {})
                if (timedOut || (http.isError(error) && error.code === "ETIMEDOUT")) {
                  return Result.fail(new ModelError({ kind: "Timeout" }))
                }
                if (error instanceof Error && error.name === "AbortError") {
                  return Result.fail(new ModelError({ kind: "Timeout" }))
                }
                return Result.fail(new ModelError({ kind: "Transport" }))
              }
            },
          })
          return response.data
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          signal.removeEventListener("abort", onOuterAbort)
        }
      },
      catch: (error) =>
        new ModelError({
          kind: timedOut || (http.isError(error) && error.code === "ETIMEDOUT") ? "Timeout" : "Transport",
        }),
    })
    return yield* Effect.fromResult(outcome)
  })

export const ModelHttpKoishi = (http: HTTP) =>
  Layer.succeed(
    ModelHttp,
    ModelHttp.of({
      getJson: Effect.fn("ModelHttpKoishi.getJson")((request: ModelHttpRequest) => fetchJson(http, request)),
      postSse: Effect.fn("ModelHttpKoishi.postSse")((request: ModelHttpStreamRequest) => fetchSse(http, request)),
    }),
  )
