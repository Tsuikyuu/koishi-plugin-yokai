import type { HTTP } from "koishi"
import { Effect, Layer, Redacted } from "effect"
import { ModelError } from "../model"
import { ModelHttp, type ModelHttpRequest, type ModelHttpStreamRequest, type SseEvent } from "./client"
import { emptySseState, feedSseChunk } from "./sse"

const authHeaders = (request: ModelHttpRequest): Record<string, string> =>
  request.auth === "x-goog-api-key"
    ? { "x-goog-api-key": Redacted.value(request.apiKey) }
    : { Authorization: `Bearer ${Redacted.value(request.apiKey)}` }

const statusError = (status: number) =>
  new ModelError({
    kind: status === 401 || status === 403 ? "Authentication" : status === 429 ? "RateLimit" : "Http",
    status,
  })

const fetchJson = (http: HTTP, request: ModelHttpRequest) =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await http<unknown>("GET", request.url, {
        signal,
        redirect: "error",
        headers: authHeaders(request),
        // 状态分类和正文解码由本边界完成，避免 HTTP 错误携带供应商正文。
        validateStatus: () => true,
        responseType: async (raw): Promise<unknown> => {
          if (!raw.ok) {
            await raw.body?.cancel()
            throw statusError(raw.status)
          }
          try {
            return await raw.json()
          } catch (error) {
            if (http.isError(error) && error.code === "ETIMEDOUT") throw error
            if (error instanceof Error && error.name === "AbortError") {
              throw new ModelError({ kind: "Timeout" })
            }
            throw new ModelError({ kind: "InvalidResponse" })
          }
        },
      })
      return response.data
    },
    catch: (error) =>
      error instanceof ModelError
        ? error
        : new ModelError({ kind: http.isError(error) && error.code === "ETIMEDOUT" ? "Timeout" : "Transport" }),
  })

const fetchSse = (http: HTTP, request: ModelHttpStreamRequest) =>
  Effect.tryPromise({
    try: async (signal) => {
      let timedOut = false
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
        const response = await http<ReadonlyArray<SseEvent>>("POST", request.url, {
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
          responseType: async (raw): Promise<ReadonlyArray<SseEvent>> => {
            resetIdleTimer()
            if (!raw.ok) {
              await raw.body?.cancel()
              throw statusError(raw.status)
            }
            const contentType = raw.headers.get("Content-Type")?.toLowerCase() ?? ""
            if (!contentType.includes("text/event-stream") || raw.body === null) {
              await raw.body?.cancel()
              throw new ModelError({ kind: "InvalidResponse" })
            }
            const reader = raw.body.getReader()
            const decoder = new TextDecoder()
            let state = emptySseState
            try {
              while (true) {
                const { done, value } = await reader.read()
                if (done) {
                  state = feedSseChunk(state, decoder.decode(), true)
                  return state.events
                }
                if (value.byteLength > 0) {
                  resetIdleTimer()
                  state = feedSseChunk(state, decoder.decode(value, { stream: true }), false)
                }
              }
            } catch (error) {
              await reader.cancel().catch(() => {})
              if (timedOut) throw new ModelError({ kind: "Timeout" })
              if (http.isError(error) && error.code === "ETIMEDOUT") throw error
              if (error instanceof Error && error.name === "AbortError") {
                throw new ModelError({ kind: "Timeout" })
              }
              throw error
            }
          },
        })
        return response.data
      } catch (error) {
        if (timedOut) throw new ModelError({ kind: "Timeout" })
        throw error
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        signal.removeEventListener("abort", onOuterAbort)
      }
    },
    catch: (error) =>
      error instanceof ModelError
        ? error
        : new ModelError({ kind: http.isError(error) && error.code === "ETIMEDOUT" ? "Timeout" : "Transport" }),
  })

export const ModelHttpKoishi = (http: HTTP) =>
  Layer.succeed(
    ModelHttp,
    ModelHttp.of({
      getJson: Effect.fn("ModelHttpKoishi.getJson")((request: ModelHttpRequest) => fetchJson(http, request)),
      postSse: Effect.fn("ModelHttpKoishi.postSse")((request: ModelHttpStreamRequest) => fetchSse(http, request)),
    }),
  )
