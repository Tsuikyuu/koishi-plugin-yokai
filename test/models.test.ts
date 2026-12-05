import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import test, { type TestContext } from "node:test"
import { App, HTTP } from "koishi"
import { Cause, Effect, Exit, Fiber, Layer, Logger, ManagedRuntime, Option, Redacted, References, Schema } from "effect"
import { ModelGateway } from "../src/models/gateway"
import type { ModelInput } from "../src/models/model"
import { ModelGatewayDeepSeek } from "../src/models/deepseek/gateway"
import { ModelGatewayOpenAI } from "../src/models/openai/gateway"
import { ModelGatewayGemini } from "../src/models/gemini/gateway"
import { ModelHttp } from "../src/models/http/client"
import { listModels } from "../src/models/catalog"
import { ModelHttpKoishi } from "../src/models/http/koishi-client"
import { ModelGatewayRecorded } from "../src/models/records/recorded-gateway"
import { ModelTraceStore } from "../src/models/records/store"
import { notebookQueryTool } from "../src/dialogue/tools/notebook-query"
import { wakeUpTool } from "../src/dialogue/tools/wake-up"
import { registerModelSchema, watchModelSchema } from "../src/runtime/model-schema"
import { Config, ModelSchemaName } from "../src/config/schema"
import { resolveModel } from "../src/config/resolve"

const fixture = async (
  t: TestContext,
  handle: (request: IncomingMessage, response: ServerResponse) => void,
  config: HTTP.Config = {},
) => {
  const server = createServer(handle)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const app = new App()
  app.plugin(HTTP, config)
  await app.start()
  t.after(async () => {
    await app.stop()
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  })
  return { app, baseUrl: `http://127.0.0.1:${address.port}` }
}

const readBody = async (request: IncomingMessage): Promise<unknown> => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}
const json = (response: ServerResponse, body: unknown) => {
  response.setHeader("Content-Type", "application/json")
  response.end(JSON.stringify(body))
}
interface RawSseFrame {
  readonly event?: string
  readonly rawData: string
}
const isRawSseFrame = (frame: unknown): frame is RawSseFrame =>
  typeof frame === "object" && frame !== null && "rawData" in frame

const sse = (response: ServerResponse, frames: ReadonlyArray<unknown | RawSseFrame>) => {
  response.setHeader("Content-Type", "text/event-stream; charset=utf-8")
  const payload = frames
    .map((frame) => {
      if (isRawSseFrame(frame)) {
        const header = frame.event === undefined ? "" : `event: ${frame.event}\n`
        return `${header}data: ${frame.rawData}\n\n`
      }
      return `data: ${JSON.stringify(frame)}\n\n`
    })
    .join("")
  response.end(payload)
}
const chatHelloSse = (response: ServerResponse, finishReason = "stop") =>
  sse(response, [
    { choices: [{ index: 0, delta: { role: "assistant", content: "hel" }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { content: "lo" }, finish_reason: finishReason }] },
    { choices: [] },
    { rawData: "[DONE]" },
  ])
const responsesHelloSse = (response: ServerResponse) =>
  sse(response, [
    {
      event: "response.created",
      rawData: JSON.stringify({ type: "response.created", response: { status: "in_progress", output: [] } }),
    },
    {
      event: "response.output_text.delta",
      rawData: JSON.stringify({ type: "response.output_text.delta", delta: "hel" }),
    },
    {
      event: "response.completed",
      rawData: JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "hello" }],
            },
          ],
        },
      }),
    },
  ])
const geminiSse = (response: ServerResponse, chunks: ReadonlyArray<unknown>) => sse(response, chunks)
const geminiSingleChunk = (parts: readonly unknown[], finishReason = "STOP") => [
  { candidates: [{ finishReason, content: { role: "model", parts } }] },
]

const key = Redacted.make("private-api-key")
const input: ModelInput = { messages: [{ role: "user", content: "hello" }] }
const generate = (model: Layer.Layer<ModelGateway, never, ModelHttp>, http: HTTP, request = input) =>
  Effect.gen(function* () {
    return yield* (yield* ModelGateway).generate(request)
  }).pipe(Effect.provide(model.pipe(Layer.provide(ModelHttpKoishi(http)))))

const errorKind = async <A>(effect: Effect.Effect<A, { readonly kind: string }>) => {
  const exit = await Effect.runPromiseExit(effect)
  assert.ok(Exit.isFailure(exit))
  const error = Cause.findErrorOption(exit.cause)
  assert.ok(Option.isSome(error))
  assert.ok(!JSON.stringify(error.value).includes("private-api-key"))
  assert.ok(!JSON.stringify(error.value).includes("provider-secret"))
  return error.value.kind
}

test("Chat Completions streams SSE using Koishi global HTTP headers and request hooks", async (t) => {
  const requests: {
    readonly url: string | undefined
    readonly headers: IncomingMessage["headers"]
    readonly body: unknown
  }[] = []
  const { app, baseUrl } = await fixture(
    t,
    (request, response) => {
      void readBody(request).then((body) => {
        requests.push({ url: request.url, headers: request.headers, body })
        chatHelloSse(response)
      })
    },
    { headers: { "X-Global-Header": "configured" } },
  )
  app.on("http/fetch-init", (_url, init) => {
    const headers = new Headers(init.headers)
    headers.set("X-Global-Hook", "enabled")
    init.headers = headers
  })
  const result = await Effect.runPromise(
    generate(
      ModelGatewayDeepSeek({
        baseUrl,
        apiKey: key,
        model: "deepseek-chat",
        timeoutMs: 1000,
        temperature: 0.5,
        topP: 0.8,
      }),
      app.http,
    ),
  )
  assert.deepEqual(result, { text: "hello" })
  assert.equal(requests[0]?.url, "/chat/completions")
  assert.equal(requests[0]?.headers["x-global-header"], "configured")
  assert.equal(requests[0]?.headers["x-global-hook"], "enabled")
  assert.equal(requests[0]?.headers.accept, "text/event-stream")
  assert.equal(requests[0]?.headers.authorization, "Bearer private-api-key")
  assert.deepEqual(requests[0]?.body, {
    model: "deepseek-chat",
    stream: true,
    temperature: 0.5,
    top_p: 0.8,
    messages: [{ role: "user", content: "hello" }],
  })
})

test("DeepSeek forwards reasoning settings from Koishi config and leaves omitted settings to the provider", async (t) => {
  const bodies: unknown[] = []
  const { app, baseUrl } = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      bodies.push(body)
      chatHelloSse(response)
    })
  })
  for (const reasoningEffort of [undefined, "none", "low", "high", "max"] as const) {
    const settings = reasoningEffort === undefined ? {} : { reasoningEffort, temperature: 0, topP: 0.9 }
    const raw = Config({
      models: {
        default: "deepseek/deepseek-v4-pro",
        deepseek: { baseUrl, apiKey: "private-api-key", ...settings },
      },
    })
    const resolved = await Effect.runPromise(resolveModel(raw.models))
    assert.equal(resolved.provider, "deepseek")
    const result = await Effect.runPromise(generate(ModelGatewayDeepSeek(resolved), app.http))
    assert.deepEqual(result, { text: "hello" })
    assert.deepEqual(bodies.at(-1), {
      model: "deepseek-v4-pro",
      stream: true,
      messages: input.messages,
      ...(reasoningEffort === undefined ? {} : { reasoning_effort: reasoningEffort, temperature: 0, top_p: 0.9 }),
    })
  }
})

test("DeepSeek maps output limits and stop sequences while rejecting token-truncated replies", async (t) => {
  const bodies: unknown[] = []
  let finishReason = "stop"
  const { app, baseUrl } = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      bodies.push(body)
      chatHelloSse(response, finishReason)
    })
  })
  for (const { settings, wire } of [
    { settings: {}, wire: {} },
    { settings: { stopSequences: [] }, wire: {} },
    {
      settings: { maxOutputTokens: 4096, stopSequences: ["\nEND\n", "结束"] },
      wire: { max_tokens: 4096, stop: ["\nEND\n", "结束"] },
    },
  ]) {
    const raw = Config({
      models: {
        default: "deepseek/deepseek-v4-pro",
        deepseek: { baseUrl, apiKey: "private-api-key", ...settings },
      },
    })
    const resolved = await Effect.runPromise(resolveModel(raw.models))
    assert.equal(resolved.provider, "deepseek")
    assert.deepEqual(await Effect.runPromise(generate(ModelGatewayDeepSeek(resolved), app.http)), { text: "hello" })
    assert.deepEqual(bodies.at(-1), {
      model: "deepseek-v4-pro",
      stream: true,
      messages: input.messages,
      ...wire,
    })
  }
  finishReason = "length"
  assert.equal(
    await errorKind(
      generate(
        ModelGatewayDeepSeek({
          baseUrl,
          apiKey: key,
          model: "deepseek-v4-pro",
          timeoutMs: 1000,
          maxOutputTokens: 1,
        }),
        app.http,
      ),
    ),
    "IncompleteResponse",
  )
  assert.deepEqual(bodies.at(-1), {
    model: "deepseek-v4-pro",
    stream: true,
    max_tokens: 1,
    messages: input.messages,
  })
})

test("DeepSeek reassembles streamed reasoning and tool_calls across chunks without exposing reasoning in records", async (t) => {
  const bodies: unknown[] = []
  const traces: unknown[] = []
  const calls = [
    { id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } },
    { id: "call-2", type: "function", function: { name: "lookup", arguments: '{"query":"next"}' } },
  ]
  const streams: ReadonlyArray<ReadonlyArray<unknown | { readonly rawData: string }>> = [
    [
      { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "provider-secret " }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { reasoning_content: "reasoning-1" }, finish_reason: null }] },
      {
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "lookup", arguments: "{" } }] },
            finish_reason: null,
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: "}" } }] },
            finish_reason: "tool_calls",
          },
        ],
      },
      { rawData: "[DONE]" },
    ],
    [
      { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "provider-secret reasoning-2", content: "check" } }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              content: "ing",
              tool_calls: [{ index: 0, id: "call-2", type: "function", function: { name: "look", arguments: '{"query":' } }],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { name: "up", arguments: '"next"}' } }] },
            finish_reason: "tool_calls",
          },
        ],
      },
      { rawData: "[DONE]" },
    ],
    [
      { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "provider-secret " } }] },
      { choices: [{ index: 0, delta: { reasoning_content: "reasoning-final", content: "done" }, finish_reason: "stop" }] },
      { rawData: "[DONE]" },
    ],
    [
      { choices: [{ index: 0, delta: { role: "assistant", content: "next ", reasoning_content: null } }] },
      { choices: [{ index: 0, delta: { content: "answer", reasoning_content: null }, finish_reason: "stop" }] },
      { rawData: "[DONE]" },
    ],
  ]
  const { app, baseUrl } = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      const next = streams[bodies.length]
      assert.ok(next)
      bodies.push(body)
      sse(response, next)
    })
  })
  const model = ModelGatewayRecorded("deepseek-v4-pro").pipe(
    Layer.provide(
      Layer.merge(
        ModelGatewayDeepSeek({ baseUrl, apiKey: key, model: "deepseek-v4-pro", timeoutMs: 1000, reasoningEffort: "high" }),
        Layer.succeed(
          ModelTraceStore,
          ModelTraceStore.of({
            begin: (_model, request) =>
              Effect.sync(() => {
                traces.push(request)
                return `trace-${traces.length}`
              }),
            finish: (_id, outcome) =>
              Effect.sync(() => {
                traces.push(outcome)
              }),
          }),
        ),
      ),
    ),
  )
  const tools = [{ name: "lookup", description: "lookup", parameters: { type: "object" } }] as const
  let messages: ModelInput["messages"] = [{ role: "system", content: "instructions" }, ...input.messages]
  for (let round = 0; round < 2; round++) {
    const result = await Effect.runPromise(generate(model, app.http, { messages, tools }))
    assert.ok(result.toolCalls)
    assert.ok(result.continuation)
    assert.ok(!JSON.stringify(result).includes("provider-secret"))
    messages = [
      ...messages,
      { role: "assistant", content: result.text, toolCalls: result.toolCalls, continuation: result.continuation },
      { role: "tool", toolCallId: result.toolCalls[0].id, content: `found-${round + 1}` },
    ]
  }
  const result = await Effect.runPromise(generate(model, app.http, { messages, tools }))
  assert.equal(result.text, "done")
  assert.equal(result.toolCalls, undefined)
  assert.ok(result.continuation)
  assert.ok(!JSON.stringify(result).includes("provider-secret"))
  const next = await Effect.runPromise(
    generate(model, app.http, {
      tools,
      messages: [
        ...messages,
        { role: "assistant", content: result.text, continuation: result.continuation },
        { role: "user", content: "next question" },
      ],
    }),
  )
  assert.deepEqual(next, { text: "next answer" })
  assert.deepEqual(bodies[3], {
    model: "deepseek-v4-pro",
    stream: true,
    reasoning_effort: "high",
    tools: [{ type: "function", function: tools[0] }],
    messages: [
      { role: "system", content: "instructions" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "", reasoning_content: "provider-secret reasoning-1", tool_calls: [calls[0]] },
      { role: "tool", tool_call_id: "call-1", content: "found-1" },
      { role: "assistant", content: "checking", reasoning_content: "provider-secret reasoning-2", tool_calls: [calls[1]] },
      { role: "tool", tool_call_id: "call-2", content: "found-2" },
      { role: "assistant", content: "done", reasoning_content: "provider-secret reasoning-final" },
      { role: "user", content: "next question" },
    ],
  })
  assert.equal(traces.length, 8)
  assert.ok(!JSON.stringify(traces).includes("provider-secret"))
  assert.ok(!JSON.stringify(traces).includes("reasoning_content"))
  assert.ok(!JSON.stringify(traces).includes("continuation"))
})

test("DeepSeek rejects malformed reasoning and continuation without leaking provider content", async (t) => {
  let requests = 0
  let reasoning: unknown
  const { app, baseUrl } = await fixture(t, (_request, response) => {
    requests++
    sse(response, [
      { choices: [{ index: 0, finish_reason: "stop", delta: { role: "assistant", content: "done", reasoning_content: reasoning } }] },
      { rawData: "[DONE]" },
    ])
  })
  const model = ModelGatewayDeepSeek({ baseUrl, apiKey: key, model: "deepseek-v4-pro", timeoutMs: 1000 })
  for (const invalid of [123, { secret: "provider-secret" }]) {
    reasoning = invalid
    assert.equal(await errorKind(generate(model, app.http)), "InvalidResponse")
  }
  const before = requests
  for (const invalid of [
    { api: "openai-responses", reasoning_content: "provider-secret" },
    { api: "chat-completions", reasoning_content: { secret: "provider-secret" } },
  ]) {
    assert.equal(
      await errorKind(
        generate(model, app.http, {
          messages: [{ role: "assistant", content: "previous answer", continuation: Redacted.make(invalid) }],
        }),
      ),
      "InvalidResponse",
    )
  }
  assert.equal(requests, before)
})

test("OpenAI uses streamed Responses, maps generation controls and omits unspecified options", async (t) => {
  const requests: { readonly url: string | undefined; readonly body: unknown }[] = []
  const { app, baseUrl } = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      requests.push({ url: request.url, body })
      responsesHelloSse(response)
    })
  })
  const cases: {
    readonly settings: NonNullable<Config["models"]["openai"]>
    readonly wire: object
  }[] = [
    {
      settings: {
        maxOutputTokens: 16,
        verbosity: "low",
        reasoningEffort: "high",
        reasoningMode: "pro",
        reasoningContext: "all_turns",
      },
      wire: {
        max_output_tokens: 16,
        text: { verbosity: "low" },
        reasoning: { effort: "high", mode: "pro", context: "all_turns" },
      },
    },
    { settings: { reasoningMode: "standard" }, wire: { reasoning: { mode: "standard" } } },
    { settings: { reasoningContext: "current_turn" }, wire: { reasoning: { context: "current_turn" } } },
    { settings: { api: "responses" }, wire: {} },
    {
      settings: { verbosity: "high", reasoningContext: "auto" },
      wire: { text: { verbosity: "high" }, reasoning: { context: "auto" } },
    },
    { settings: {}, wire: {} },
  ]
  for (const { settings, wire } of cases) {
    const raw = Config({
      models: { default: "openai/gpt-test", openai: { baseUrl, apiKey: "private-api-key", ...settings } },
    })
    const resolved = await Effect.runPromise(resolveModel(raw.models))
    assert.equal(resolved.provider, "openai")
    assert.deepEqual(await Effect.runPromise(generate(ModelGatewayOpenAI(resolved), app.http)), { text: "hello" })
    assert.deepEqual(requests.at(-1), {
      url: "/responses",
      body: {
        model: "gpt-test",
        stream: true,
        store: false,
        input: input.messages,
        include: ["reasoning.encrypted_content"],
        ...wire,
      },
    })
  }
})

test("OpenAI rejects output-token truncation instead of returning partial text", async (t) => {
  const { app, baseUrl } = await fixture(t, (request, response) => {
    assert.equal(request.url, "/responses")
    sse(response, [
      {
        event: "response.output_text.delta",
        rawData: JSON.stringify({ type: "response.output_text.delta", delta: "partial provider-secret" }),
      },
      {
        event: "response.incomplete",
        rawData: JSON.stringify({
          type: "response.incomplete",
          response: {
            status: "incomplete",
            incomplete_details: { reason: "max_output_tokens" },
            output: [
              {
                type: "message",
                role: "assistant",
                status: "incomplete",
                content: [{ type: "output_text", text: "partial provider-secret" }],
              },
            ],
          },
        }),
      },
    ])
  })
  const model = ModelGatewayOpenAI({ baseUrl, apiKey: key, model: "gpt-test", timeoutMs: 1000, maxOutputTokens: 16 })
  assert.equal(await errorKind(generate(model, app.http)), "IncompleteResponse")
})

test("Responses preserves generation controls, tool calls and encrypted continuation through Koishi HTTP", async (t) => {
  const bodies: unknown[] = []
  const output = [
    { type: "reasoning", id: "reason-1", summary: [], encrypted_content: "opaque-provider-context" },
    { type: "function_call", call_id: "call-1", name: "lookup", arguments: "{}", status: "completed" },
  ]
  const { app, baseUrl } = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      bodies.push(body)
      sse(
        response,
        bodies.length === 1
          ? [{ type: "response.completed", response: { status: "completed", output } }]
          : [
              {
                type: "response.completed",
                response: {
                  status: "completed",
                  output: [
                    {
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [{ type: "output_text", text: "done" }],
                    },
                  ],
                },
              },
              { rawData: "[DONE]" },
            ],
      )
    })
  })
  const model = ModelGatewayOpenAI({
    baseUrl,
    apiKey: key,
    model: "gpt-test",
    timeoutMs: 1000,
    reasoningEffort: "low",
    maxOutputTokens: 4096,
    verbosity: "medium",
    reasoningMode: "pro",
    reasoningContext: "all_turns",
  })
  const toolInput: ModelInput = {
    ...input,
    tools: [{ name: "lookup", description: "lookup", parameters: { type: "object" } }],
  }
  const first = await Effect.runPromise(generate(model, app.http, toolInput))
  assert.ok(first.toolCalls)
  assert.ok(first.continuation)
  assert.ok(!JSON.stringify(first).includes("opaque-provider-context"))
  const second = await Effect.runPromise(
    generate(model, app.http, {
      ...toolInput,
      messages: [
        ...toolInput.messages,
        { role: "assistant", content: first.text, toolCalls: first.toolCalls, continuation: first.continuation },
        { role: "tool", toolCallId: "call-1", content: "found" },
      ],
    }),
  )
  assert.deepEqual(second, { text: "done" })
  assert.deepEqual(bodies[1], {
    model: "gpt-test",
    stream: true,
    store: false,
    reasoning: { effort: "low", mode: "pro", context: "all_turns" },
    max_output_tokens: 4096,
    text: { verbosity: "medium" },
    input: [
      { role: "user", content: "hello" },
      ...output,
      { type: "function_call_output", call_id: "call-1", output: "found" },
    ],
    include: ["reasoning.encrypted_content"],
    tools: [{ type: "function", name: "lookup", description: "lookup", parameters: { type: "object" }, strict: false }],
  })
})

test("provider status errors, non-SSE responses and malformed SSE payloads are sanitized", async (t) => {
  let mode: "401" | "429" | "500" | "non-sse" | "bad-sse-json" = "401"
  const { app, baseUrl } = await fixture(t, (_request, response) => {
    if (mode === "bad-sse-json") {
      response.setHeader("Content-Type", "text/event-stream")
      response.end("data: {provider-secret private-api-key\n\n")
      return
    }
    response.statusCode = mode === "non-sse" ? 200 : Number(mode)
    response.end("provider-secret private-api-key")
  })
  const model = ModelGatewayDeepSeek({ baseUrl, apiKey: key, model: "deepseek-chat", timeoutMs: 1000 })
  for (const [nextMode, kind] of [
    ["401", "Authentication"],
    ["429", "RateLimit"],
    ["500", "Http"],
    ["non-sse", "InvalidResponse"],
    ["bad-sse-json", "InvalidResponse"],
  ] as const) {
    mode = nextMode
    assert.equal(await errorKind(generate(model, app.http)), kind)
  }
})

test("Koishi global timeout remains active and maps to Timeout", async (t) => {
  const { app, baseUrl } = await fixture(t, () => {}, { timeout: 25 })
  assert.equal(
    await errorKind(
      generate(
        ModelGatewayDeepSeek({
          baseUrl,
          apiKey: key,
          model: "deepseek-chat",
          timeoutMs: 1000,
        }),
        app.http,
      ),
    ),
    "Timeout",
  )
})

test("stream idle timeout resets on active SSE chunks beyond timeoutMs and aborts when stalled", async (t) => {
  let stall = false
  let markClosed = () => {}
  let closed = new Promise<void>((resolve) => {
    markClosed = resolve
  })
  const { app, baseUrl } = await fixture(t, (_request, response) => {
    response.on("close", markClosed)
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" })
    if (stall) {
      response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`)
      return
    }
    const frames = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "你" } }] })}\r\n\r\n`,
      `: keep-alive\n\n`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "好" }, finish_reason: "stop" }] })}\n\n`,
      `data: [DONE]\n\n`,
    ]
    frames.forEach((frame, index) => {
      setTimeout(() => {
        if (response.destroyed) return
        response.write(frame)
        if (index === frames.length - 1) response.end()
      }, (index + 1) * 35)
    })
  })
  const model = ModelGatewayDeepSeek({
    baseUrl,
    apiKey: key,
    model: "deepseek-chat",
    // 总流式耗时约 140ms（超过 80ms），但相邻块间隔仅 35ms，不应超时。
    timeoutMs: 80,
  })
  assert.deepEqual(await Effect.runPromise(generate(model, app.http)), { text: "你好" })

  stall = true
  closed = new Promise<void>((resolve) => {
    markClosed = resolve
  })
  assert.equal(await errorKind(generate(model, app.http)), "Timeout")
  await closed
})

test("SSE parser reassembles multi-byte UTF-8 and CRLF split across raw byte chunks and rejects truncated streams", async (t) => {
  let mode: "split-utf8" | "truncated-deepseek" | "truncated-openai" | "truncated-gemini" = "split-utf8"
  const { app, baseUrl } = await fixture(t, (_request, response) => {
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" })
    if (mode === "split-utf8") {
      const full = Buffer.from(
        `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "丝之歌悲恸之海" }] } }] })}\r\n\r\n` +
          `data: ${JSON.stringify({ candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "免费更新", thoughtSignature: "sig-ok" }] } }] })}\r\n\r\n`,
        "utf8",
      )
      // 故意切在中文 UTF-8 三字节序列中间及 \r 与 \n 之间。
      const crIndex = full.indexOf(13)
      const utf8Index = full.indexOf(Buffer.from("悲", "utf8")) + 1
      response.write(full.subarray(0, utf8Index))
      response.write(full.subarray(utf8Index, crIndex + 1))
      response.end(full.subarray(crIndex + 1))
      return
    }
    if (mode === "truncated-deepseek") {
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "provider-secret" } }] })}\n\n`)
      return
    }
    if (mode === "truncated-openai") {
      response.end(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "provider-secret" })}\n\n`)
      return
    }
    response.end(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "provider-secret" }] } }] })}\n\n`)
  })
  const gemini = ModelGatewayGemini({ baseUrl: `${baseUrl}/v1beta`, apiKey: key, model: "gemini-test", timeoutMs: 1000 })
  assert.deepEqual(await Effect.runPromise(generate(gemini, app.http)), { text: "丝之歌悲恸之海免费更新" })

  mode = "truncated-deepseek"
  assert.equal(
    await errorKind(generate(ModelGatewayDeepSeek({ baseUrl, apiKey: key, model: "deepseek-chat", timeoutMs: 1000 }), app.http)),
    "IncompleteResponse",
  )
  mode = "truncated-openai"
  assert.equal(
    await errorKind(generate(ModelGatewayOpenAI({ baseUrl, apiKey: key, model: "gpt-test", timeoutMs: 1000 }), app.http)),
    "IncompleteResponse",
  )
  mode = "truncated-gemini"
  assert.equal(await errorKind(generate(gemini, app.http)), "IncompleteResponse")
})

test("Koishi global timeout also covers reading the SSE stream body", async (t) => {
  const { app, baseUrl } = await fixture(
    t,
    (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" })
      response.write(": open\n\n")
    },
    { timeout: 250 },
  )
  assert.equal(
    await errorKind(
      generate(
        ModelGatewayDeepSeek({
          baseUrl,
          apiKey: key,
          model: "deepseek-chat",
          timeoutMs: 1000,
        }),
        app.http,
      ),
    ),
    "Timeout",
  )
})

test("interrupting model work aborts the Koishi HTTP SSE stream", async (t) => {
  let markReceived = () => {}
  let markClosed = () => {}
  const received = new Promise<void>((resolve) => {
    markReceived = resolve
  })
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve
  })
  const { app, baseUrl } = await fixture(t, (_request, response) => {
    response.on("close", markClosed)
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" })
    response.write(": streaming\n\n")
    markReceived()
  })
  const fiber = Effect.runFork(
    generate(
      ModelGatewayDeepSeek({
        baseUrl,
        apiKey: key,
        model: "deepseek-chat",
        timeoutMs: 10000,
      }),
      app.http,
    ),
  )
  await received
  await Effect.runPromise(Fiber.interrupt(fiber))
  await closed
  const exit = await Effect.runPromise(Fiber.await(fiber))
  assert.ok(Exit.isFailure(exit))
  assert.ok(Cause.hasInterrupts(exit.cause))
})

test("model catalog lists provider models through Koishi HTTP", async (t) => {
  const { app, baseUrl } = await fixture(t, (request, response) => {
    assert.equal(request.method, "GET")
    assert.equal(request.url, "/models")
    assert.equal(request.headers.authorization, "Bearer private-api-key")
    json(response, {
      object: "list",
      data: [
        { id: "deepseek-chat" },
        { id: "deepseek-flash", input_modalities: ["text", "image"] },
      ],
    })
  })
  const ids = await Effect.runPromise(
    Effect.gen(function* () {
      return yield* listModels(yield* ModelHttp, "deepseek", { apiKey: key, baseUrl })
    }).pipe(Effect.provide(ModelHttpKoishi(app.http))),
  )
  assert.deepEqual(ids, [{ id: "deepseek-chat" }, { id: "deepseek-flash", imageInput: true }])
})

test("model catalog reports provider authentication failures", async (t) => {
  const { app, baseUrl } = await fixture(t, (_request, response) => {
    response.statusCode = 401
    json(response, { error: { message: "provider-secret" } })
  })
  const kind = await errorKind(
    Effect.gen(function* () {
      return yield* listModels(yield* ModelHttp, "openai", { apiKey: key, baseUrl })
    }).pipe(Effect.provide(ModelHttpKoishi(app.http))),
  )
  assert.equal(kind, "Authentication")
})

test("Gemini uses native SSE streaming, system instructions and API-key headers through Koishi HTTP", async (t) => {
  const bodies: unknown[] = []
  const { app, baseUrl } = await fixture(
    t,
    (request, response) => {
      assert.equal(request.method, "POST")
      assert.equal(request.url, "/v1beta/models/gemini-test:streamGenerateContent?alt=sse")
      assert.equal(request.headers["x-goog-api-key"], "private-api-key")
      assert.equal(request.headers.accept, "text/event-stream")
      assert.equal(request.headers.authorization, undefined)
      assert.equal(request.headers["x-global-header"], "configured")
      void readBody(request).then((body) => {
        bodies.push(body)
        geminiSse(response, [
          { candidates: [{ content: { role: "model", parts: [{ text: "provider-secret", thought: true }] } }] },
          { candidates: [{ content: { role: "model", parts: [{ text: "hel", thoughtSignature: "opaque-provider-context" }] } }] },
          { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "lo" }] } }] },
        ])
      })
    },
    { headers: { "X-Global-Header": "configured" } },
  )
  const settings = Config({
    models: {
      default: "gemini/models/gemini-test",
      gemini: {
        baseUrl: `${baseUrl}/v1beta/`,
        apiKey: Redacted.value(key),
        timeoutMs: 1000,
        thinkingLevel: "xhigh",
        maxOutputTokens: 65536,
        stopSequences: ["<end>"],
        seed: 0,
        presencePenalty: 0,
        frequencyPenalty: -0.5,
        safetySettings: [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" }],
      },
    },
  })
  const selected = await Effect.runPromise(resolveModel(settings.models))
  assert.equal(selected.provider, "gemini")
  const result = await Effect.runPromise(
    generate(ModelGatewayGemini(selected), app.http, {
      messages: [
        { role: "system", content: "roleplay" },
        { role: "system", content: "instructions" },
        { role: "user", content: "earlier" },
        { role: "assistant", content: "previous reply" },
        ...input.messages,
      ],
    }),
  )
  assert.deepEqual(result, { text: "hello" })
  assert.deepEqual(bodies, [
    {
      systemInstruction: { parts: [{ text: "roleplay" }, { text: "instructions" }] },
      contents: [
        { role: "user", parts: [{ text: "earlier" }] },
        { role: "model", parts: [{ text: "previous reply" }] },
        { role: "user", parts: [{ text: "hello" }] },
      ],
      generationConfig: {
        thinkingConfig: { thinkingLevel: "XHIGH" },
        maxOutputTokens: 65536,
        stopSequences: ["<end>"],
        seed: 0,
        presencePenalty: 0,
        frequencyPenalty: -0.5,
      },
      safetySettings: [{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" }],
    },
  ])
})

test("Gemini preserves signed parts across streamed chunks and matches parallel tool results across rounds", async (t) => {
  const GeminiCallBody = Schema.Struct({
    contents: Schema.Array(Schema.Unknown),
    tools: Schema.optionalKey(Schema.Unknown),
    generationConfig: Schema.Unknown,
    safetySettings: Schema.optionalKey(Schema.Unknown),
  })
  const bodies: Array<typeof GeminiCallBody.Type> = []
  const expectedFirstParts = [
    { text: "provider-secret", thought: true },
    { text: "checking", thoughtSignature: "text-signature" },
    {
      functionCall: { name: "notebook-query", args: { queries: [{ keyword: "first", offset: 0, limit: 1 }] } },
      thoughtSignature: "opaque-provider-context",
    },
    { functionCall: { id: "provider-call-id", name: "notebook-query", args: { queries: [] } } },
  ]
  const nextParts = [{ functionCall: { name: "notebook-query" }, thoughtSignature: "next-signature" }]
  const { app, baseUrl } = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      bodies.push(Schema.decodeUnknownSync(GeminiCallBody)(body))
      if (bodies.length === 1) {
        geminiSse(response, [
          { candidates: [{ content: { role: "model", parts: [{ text: "provider-", thought: true }] } }] },
          { candidates: [{ content: { role: "model", parts: [{ text: "secret", thought: true }] } }] },
          { candidates: [{ content: { role: "model", parts: [{ text: "check" }] } }] },
          { candidates: [{ content: { role: "model", parts: [{ text: "ing", thoughtSignature: "text-signature" }] } }] },
          {
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: { name: "notebook-query", args: { queries: [{ keyword: "first", offset: 0, limit: 1 }] } },
                      thoughtSignature: "opaque-provider-context",
                    },
                  ],
                },
              },
            ],
          },
          {
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  role: "model",
                  parts: [{ functionCall: { id: "provider-call-id", name: "notebook-query", args: { queries: [] } } }],
                },
              },
            ],
          },
        ])
        return
      }
      if (bodies.length === 2) {
        geminiSse(response, [
          { candidates: [{ content: { role: "model", parts: nextParts } }] },
          { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "" }] } }] },
        ])
        return
      }
      geminiSse(response, [
        { candidates: [{ content: { role: "model", parts: [{ text: "do" }] } }] },
        { candidates: [{ content: { role: "model", parts: [{ text: "ne" }] } }] },
        { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "", thoughtSignature: "done-sig" }] } }] },
      ])
    })
  })
  const selected = await Effect.runPromise(
    resolveModel(
      Config({
        models: {
          default: "gemini/gemini-test",
          gemini: { baseUrl, apiKey: Redacted.value(key), timeoutMs: 1000 },
        },
      }).models,
    ),
  )
  assert.equal(selected.provider, "gemini")
  const model = ModelGatewayGemini(selected)
  const toolInput: ModelInput = { ...input, tools: [notebookQueryTool] }
  const first = await Effect.runPromise(generate(model, app.http, toolInput))
  assert.equal(first.text, "checking")
  assert.ok(first.toolCalls && first.continuation)
  assert.equal(first.toolCalls.length, 2)
  assert.equal(first.toolCalls[1]?.id, "provider-call-id")
  assert.deepEqual(JSON.parse(first.toolCalls[0].arguments), { queries: [{ keyword: "first", offset: 0, limit: 1 }] })
  assert.ok(!JSON.stringify(first).includes("provider-secret"))
  assert.ok(!JSON.stringify(first).includes("opaque-provider-context"))
  const secondInput: ModelInput = {
    ...toolInput,
    messages: [
      ...toolInput.messages,
      { role: "assistant", content: first.text, toolCalls: first.toolCalls, continuation: first.continuation },
      ...first.toolCalls.map((call) => ({ role: "tool" as const, toolCallId: call.id, content: `result ${call.id}` })),
    ],
  }
  const second = await Effect.runPromise(generate(model, app.http, secondInput))
  assert.ok(second.toolCalls && second.continuation)
  assert.notEqual(second.toolCalls[0].id, first.toolCalls[0].id)
  assert.equal(second.toolCalls[0].arguments, "{}")
  const third = await Effect.runPromise(
    generate(model, app.http, {
      ...secondInput,
      messages: [
        ...secondInput.messages,
        { role: "assistant", content: second.text, toolCalls: second.toolCalls, continuation: second.continuation },
        { role: "tool", toolCallId: second.toolCalls[0].id, content: "last result" },
      ],
    }),
  )
  assert.deepEqual(third, { text: "done" })
  for (const body of bodies) {
    assert.deepEqual(body.generationConfig, {})
    assert.equal(body.safetySettings, undefined)
  }
  assert.deepEqual(bodies[0]?.tools, [
    {
      functionDeclarations: [
        {
          name: notebookQueryTool.name,
          description: notebookQueryTool.description,
          parametersJsonSchema: notebookQueryTool.parameters,
        },
      ],
    },
  ])
  assert.deepEqual(bodies[1]?.contents, [
    { role: "user", parts: [{ text: "hello" }] },
    { role: "model", parts: expectedFirstParts },
    {
      role: "user",
      parts: [
        { functionResponse: { name: "notebook-query", response: { output: `result ${first.toolCalls[0].id}` } } },
        {
          functionResponse: {
            name: "notebook-query",
            id: "provider-call-id",
            response: { output: "result provider-call-id" },
          },
        },
      ],
    },
  ])
  const secondBody = bodies[1]
  assert.ok(secondBody)
  assert.deepEqual(bodies[2]?.contents, [
    ...secondBody.contents,
    { role: "model", parts: nextParts },
    { role: "user", parts: [{ functionResponse: { name: "notebook-query", response: { output: "last result" } } }] },
  ])
})

test("Gemini rejects incomplete, blocked and malformed responses without exposing provider content", async (t) => {
  let chunks: ReadonlyArray<unknown> = []
  const { app, baseUrl } = await fixture(t, (_request, response) => geminiSse(response, chunks))
  const model = ModelGatewayGemini({ baseUrl, apiKey: key, model: "gemini-test", timeoutMs: 1000 })
  const toolInput: ModelInput = { ...input, tools: [notebookQueryTool] }
  for (const [response, kind] of [
    [geminiSingleChunk([{ text: "provider-secret" }], "MAX_TOKENS"), "IncompleteResponse"],
    [[{ promptFeedback: { blockReason: "SAFETY" } }], "IncompleteResponse"],
    [[{ candidates: [{ finishReason: "SAFETY" }] }], "IncompleteResponse"],
    [[{ candidates: [] }], "InvalidResponse"],
    [[], "InvalidResponse"],
    [geminiSingleChunk([{ text: " " }]), "InvalidResponse"],
    [geminiSingleChunk([{ text: "provider-secret", thought: true }]), "InvalidResponse"],
    [geminiSingleChunk([{ inlineData: { data: "provider-secret" } }]), "InvalidResponse"],
    [geminiSingleChunk([{ functionCall: { name: "unknown", args: {} } }]), "InvalidResponse"],
    [geminiSingleChunk([{ functionCall: { name: "notebook-query", args: "provider-secret" } }]), "InvalidResponse"],
    [
      geminiSingleChunk([
        { functionCall: { id: "same", name: "notebook-query", args: {} } },
        { functionCall: { id: "same", name: "notebook-query", args: {} } },
      ]),
      "InvalidResponse",
    ],
  ] as const) {
    chunks = response
    assert.equal(await errorKind(generate(model, app.http, toolInput)), kind)
  }
  chunks = geminiSingleChunk([{ functionCall: { name: "notebook-query", args: {} } }])
  assert.equal(await errorKind(generate(model, app.http)), "IncompleteResponse")
})

test("Gemini model catalog paginates, filters generation models and registers dropdown options", async (t) => {
  const requests: string[] = []
  const { app, baseUrl } = await fixture(t, (request, response) => {
    assert.equal(request.method, "GET")
    assert.equal(request.headers["x-goog-api-key"], "private-api-key")
    assert.equal(request.headers.authorization, undefined)
    assert.ok(request.url)
    requests.push(request.url)
    json(
      response,
      requests.length === 1
        ? {
            models: [
              { name: "models/gemini-first", supportedGenerationMethods: ["countTokens", "generateContent"] },
              { name: "models/embedding", supportedGenerationMethods: ["embedContent"] },
            ],
            nextPageToken: "page+/=&",
          }
        : { models: [{ name: "models/gemini-second", supportedGenerationMethods: ["generateContent"] }] },
    )
  })
  await Effect.runPromise(
    registerModelSchema(app, {
      default: "gemini/current",
      gemini: { apiKey: Redacted.value(key), baseUrl: `${baseUrl}/v1beta` },
    }).pipe(Effect.provide(ModelHttpKoishi(app.http))),
  )
  assert.deepEqual(requests, ["/v1beta/models", "/v1beta/models?pageToken=page%2B%2F%3D%26"])
  const schema = app.schema.get(ModelSchemaName)
  assert.ok(schema)
  const options = JSON.stringify(schema)
  for (const name of ["gemini/current", "gemini/gemini-first", "gemini/gemini-second"]) assert.ok(options.includes(name))
  assert.ok(!options.includes("embedding"))
})

test("model catalog omits empty selection when models.default is not yet chosen", async (t) => {
  const { app, baseUrl } = await fixture(t, (_request, response) => {
    json(response, {
      models: [{ name: "models/gemini-only", supportedGenerationMethods: ["generateContent"] }],
    })
  })
  await Effect.runPromise(
    registerModelSchema(app, {
      gemini: { apiKey: Redacted.value(key), baseUrl: `${baseUrl}/v1beta` },
    }).pipe(Effect.provide(ModelHttpKoishi(app.http))),
  )
  assert.deepEqual(app.schema.get(ModelSchemaName).list?.map((option) => option.value), ["gemini/gemini-only"])
})

test("Gemini stream idle timeout aborts stalled native SSE responses", async (t) => {
  let markClosed = () => {}
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve
  })
  const { app, baseUrl } = await fixture(t, (_request, response) => {
    response.on("close", markClosed)
    response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" })
    response.write(
      `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "thinking", thought: true }] } }] })}\n\n`,
    )
  })
  assert.equal(
    await errorKind(
      generate(ModelGatewayGemini({ baseUrl, apiKey: key, model: "gemini-test", timeoutMs: 80 }), app.http),
    ),
    "Timeout",
  )
  await closed
})

test("reactive catalog updates discover new credentials and cancel obsolete or disposed requests", { timeout: 10000 }, async (t) => {
  const deferred = () => {
    let resolve = () => {}
    const promise = new Promise<void>((complete) => {
      resolve = complete
    })
    return { promise, resolve }
  }
  let received = deferred()
  let closed = deferred()
  const { app, baseUrl } = await fixture(t, (request, response) => {
    if (request.url === "/openai/models") return json(response, { data: [{ id: "available" }] })
    if (request.url === "/old/models") {
      response.on("close", closed.resolve)
      received.resolve()
      return
    }
    assert.equal(request.url, "/new/models")
    assert.equal(request.headers["x-goog-api-key"], "updated-key")
    json(response, { models: [{ name: "models/new-model", supportedGenerationMethods: ["generateContent"] }] })
  })
  const options = () => (app.schema.get(ModelSchemaName).list ?? []).map((option) => String(option.value))
  const waitForOptions = (expected: readonly string[]) => {
    if (JSON.stringify(options()) === JSON.stringify(expected)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const dispose = app.on("internal/schema", (name) => {
        if (name !== ModelSchemaName || JSON.stringify(options()) !== JSON.stringify(expected)) return
        dispose()
        resolve()
      })
    })
  }
  let starts = 0
  const plugin = {
    name: "catalog-fixture",
    reactive: true,
    Config,
    apply: async (ctx: App, config: Config) => {
      starts++
      const runtime = ManagedRuntime.make(
        Layer.effectDiscard(watchModelSchema(ctx, config.models).pipe(Effect.provide(ModelHttpKoishi(ctx.http)))),
      )
      ctx.on("dispose", () => runtime.dispose())
      await runtime.runPromise(Effect.void)
    },
  }
  const config = Config({
    models: {
      default: "openai/current",
      openai: { baseUrl: `${baseUrl}/openai`, apiKey: "private-api-key" },
    },
  })
  const fork = app.plugin(plugin, config)
  assert.ok(fork)
  const original = ["openai/current", "openai/available"]
  await waitForOptions(original)
  const withGemini = (path: string, apiKey: string) => ({
    ...config,
    models: { ...config.models, gemini: { baseUrl: `${baseUrl}/${path}`, apiKey } },
  })
  fork.update(withGemini("old", "old-key"))
  await received.promise
  fork.update(withGemini("new", "updated-key"))
  await closed.promise
  await waitForOptions([...original, "gemini/new-model"])
  assert.equal(starts, 1)
  fork.update(config)
  await waitForOptions(original)

  received = deferred()
  closed = deferred()
  fork.update(withGemini("old", "old-key"))
  await received.promise
  fork.dispose()
  await closed.promise
  await app.lifecycle.flush()
  assert.equal(starts, 1)
  assert.deepEqual(options(), [])
})

test("catalog failures log sanitized diagnostics while preserving other providers and the selected model", async (t) => {
  const logs: unknown[] = []
  const { app, baseUrl } = await fixture(t, (request, response) => {
    if (request.url === "/openai/models") return json(response, { data: [{ id: "available" }] })
    response.statusCode = 403
    json(response, { error: { message: "provider-secret private-api-key" } })
  })
  await Effect.runPromise(
    registerModelSchema(app, {
      default: "gemini/current",
      gemini: { baseUrl, apiKey: "private-api-key" },
      openai: { baseUrl: `${baseUrl}/openai`, apiKey: "private-api-key" },
    }).pipe(
      Effect.provide(ModelHttpKoishi(app.http)),
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            logs.push(message)
          }),
        ]),
      ),
    ),
  )
  assert.deepEqual(app.schema.get(ModelSchemaName).list?.map((option) => option.value), [
    "gemini/current",
    "openai/available",
  ])
  const messages = JSON.stringify(logs)
  assert.ok(messages.includes("gemini"))
  assert.ok(messages.includes("Authentication HTTP 403"))
  assert.ok(!messages.includes("private-api-key"))
  assert.ok(!messages.includes("provider-secret"))
})

const imageInput: ModelInput = {
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "看图" },
        {
          type: "image",
          sha256: "a".repeat(64),
          mimeType: "image/png",
          byteLength: 3,
          data: Redacted.make("YWJj"),
        },
      ],
    },
  ],
}

test("DeepSeek encodes inline images and reports content-safety refusals as incomplete", async (t) => {
  const bodies: unknown[] = []
  let refusal: string | null = null
  const { app, baseUrl } = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      bodies.push(body)
      sse(response, [
        {
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              delta: { role: "assistant", content: refusal === null ? "hello" : null, refusal },
            },
          ],
        },
        { rawData: "[DONE]" },
      ])
    })
  })
  const model = ModelGatewayDeepSeek({ baseUrl, apiKey: key, model: "deepseek-flash", timeoutMs: 1000 })
  assert.deepEqual(await Effect.runPromise(generate(model, app.http, imageInput)), { text: "hello" })
  assert.deepEqual(bodies.at(-1), {
    model: "deepseek-flash",
    stream: true,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "看图" },
          { type: "image_url", image_url: { url: "data:image/png;base64,YWJj" } },
        ],
      },
    ],
  })
  refusal = "The following images were blocked by content moderation"
  assert.equal(await errorKind(generate(model, app.http, imageInput)), "IncompleteResponse")
})

test("Gemini and Responses map inline image parts to their native content blocks", async (t) => {
  const GeminiImageBody = Schema.Struct({
    contents: Schema.Array(Schema.Struct({ parts: Schema.Array(Schema.Unknown) })),
  })
  const ResponsesImageBody = Schema.Struct({
    input: Schema.Array(Schema.Struct({ content: Schema.Array(Schema.Unknown) })),
  })
  const geminiBodies: Array<typeof GeminiImageBody.Type> = []
  const geminiFixture = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      geminiBodies.push(Schema.decodeUnknownSync(GeminiImageBody)(body))
      geminiSse(response, geminiSingleChunk([{ text: "seen" }]))
    })
  })
  const gemini = ModelGatewayGemini({
    baseUrl: `${geminiFixture.baseUrl}/v1beta`,
    apiKey: key,
    model: "gemini-test",
    timeoutMs: 1000,
  })
  assert.deepEqual(await Effect.runPromise(generate(gemini, geminiFixture.app.http, imageInput)), { text: "seen" })
  assert.deepEqual(geminiBodies.at(-1)?.contents[0]?.parts, [
    { text: "看图" },
    { inlineData: { mimeType: "image/png", data: "YWJj" } },
  ])

  const responsesBodies: Array<typeof ResponsesImageBody.Type> = []
  const responsesFixture = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      responsesBodies.push(Schema.decodeUnknownSync(ResponsesImageBody)(body))
      sse(response, [
        {
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "seen" }],
              },
            ],
          },
        },
      ])
    })
  })
  const openai = ModelGatewayOpenAI({
    baseUrl: responsesFixture.baseUrl,
    apiKey: key,
    model: "gpt-test",
    timeoutMs: 1000,
  })
  assert.deepEqual(await Effect.runPromise(generate(openai, responsesFixture.app.http, imageInput)), { text: "seen" })
  assert.deepEqual(responsesBodies.at(-1)?.input[0]?.content, [
    { type: "input_text", text: "看图" },
    { type: "input_image", image_url: "data:image/png;base64,YWJj", detail: "auto" },
  ])
})

test("gateways expose the model image capability used by the dialogue window", async (t) => {
  const { app, baseUrl } = await fixture(t, (_request, response) => json(response, {}))
  const capabilities = await Effect.runPromise(
    Effect.gen(function* () {
      return (yield* ModelGateway).capabilities
    }).pipe(
      Effect.provide(
        ModelGatewayDeepSeek(
          { baseUrl, apiKey: key, model: "deepseek-flash", timeoutMs: 1000 },
          { imageInput: false },
        ).pipe(Layer.provide(ModelHttpKoishi(app.http))),
      ),
    ),
  )
  assert.deepEqual(capabilities, { imageInput: false })
})

test("DeepSeek, OpenAI Responses and Gemini attach native web tools over SSE and preserve multi-turn continuations", async (t) => {
  const debugLogs: string[] = []
  const withDebugLogs = <A, E>(effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.provide(
        Layer.mergeAll(
          Logger.layer([
            Logger.make(({ message, logLevel }) => {
              if (logLevel !== "Debug") return
              const items = Array.isArray(message) ? message : [message]
              debugLogs.push(items.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join(" "))
            }),
          ]),
          Layer.succeed(References.MinimumLogLevel, "Debug"),
        ),
      ),
    )

  // 1. DeepSeek Chat Completions over SSE
  const WebPayloadBody = Schema.Struct({
    tools: Schema.optionalKey(Schema.Unknown),
    input: Schema.optionalKey(Schema.Unknown),
    toolConfig: Schema.optionalKey(Schema.Unknown),
    contents: Schema.optionalKey(Schema.Unknown),
  })
  const deepseekBodies: Array<typeof WebPayloadBody.Type> = []
  const deepseekFixture = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      deepseekBodies.push(Schema.decodeUnknownSync(WebPayloadBody)(body))
      sse(response, [
        {
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: "hello",
                annotations: [{ type: "url_citation", url_citation: { title: "Bilibili", url: "https://www.bilibili.com" } }],
              },
              finish_reason: "stop",
            },
          ],
        },
        { rawData: "[DONE]" },
      ])
    })
  })
  const deepseek = ModelGatewayDeepSeek({
    baseUrl: deepseekFixture.baseUrl,
    apiKey: key,
    model: "deepseek-flash",
    timeoutMs: 1000,
  })
  assert.deepEqual(
    await Effect.runPromise(
      withDebugLogs(generate(deepseek, deepseekFixture.app.http, { ...input, tools: [notebookQueryTool], webAccess: true })),
    ),
    { text: "hello" },
  )
  assert.deepEqual(deepseekBodies.at(-1)?.tools, [
    { type: "function", function: notebookQueryTool },
    { type: "deepseek_web_search", name: "deepseek_web_search" },
    { type: "deepseek_read_url", name: "deepseek_read_url" },
  ])
  assert.ok(
    debugLogs.some(
      (line) => line.includes("Chat Completions 服务端联网引用") && line.includes("https://www.bilibili.com"),
    ),
  )
  await Effect.runPromise(generate(deepseek, deepseekFixture.app.http, { ...input, webAccess: false }))
  assert.equal(deepseekBodies.at(-1)?.tools, undefined)

  // 2. OpenAI Responses over SSE (including web_search_call output item and multi-turn continuation)
  const openaiBodies: Array<typeof WebPayloadBody.Type> = []
  const firstOutput = [
    { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc-1" },
    { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "open_page", url: "https://example.com" } },
    { type: "function_call", call_id: "call_1", name: "notebook-query", arguments: "{}", status: "completed" },
  ]
  const openaiFixture = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      openaiBodies.push(Schema.decodeUnknownSync(WebPayloadBody)(body))
      sse(
        response,
        openaiBodies.length === 1
          ? [
              { type: "response.web_search_call.in_progress", item_id: "ws_1" },
              { type: "response.completed", response: { status: "completed", output: firstOutput } },
            ]
          : [
              {
                type: "response.completed",
                response: {
                  status: "completed",
                  output: [
                    { type: "web_search_call", id: "ws_2", status: "failed" },
                    {
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [{ type: "output_text", text: "checked" }],
                    },
                  ],
                },
              },
            ],
      )
    })
  })
  const openai = ModelGatewayOpenAI({
    baseUrl: openaiFixture.baseUrl,
    apiKey: key,
    model: "gpt-test",
    timeoutMs: 1000,
  })
  const firstOpenai = await Effect.runPromise(
    withDebugLogs(generate(openai, openaiFixture.app.http, { ...input, tools: [notebookQueryTool], webAccess: true })),
  )
  assert.ok(firstOpenai.toolCalls && firstOpenai.continuation)
  assert.ok(
    debugLogs.some(
      (line) => line.includes("OpenAI 服务端联网调用") && line.includes("open_page(completed) https://example.com"),
    ),
  )
  assert.deepEqual(openaiBodies[0]?.tools, [
    { type: "function", ...notebookQueryTool, strict: false },
    { type: "web_search" },
  ])
  const secondOpenai = await Effect.runPromise(
    withDebugLogs(
      generate(openai, openaiFixture.app.http, {
        messages: [
          ...input.messages,
          {
            role: "assistant",
            content: firstOpenai.text,
            toolCalls: firstOpenai.toolCalls,
            continuation: firstOpenai.continuation,
          },
          { role: "tool", toolCallId: "call_1", content: '{"results":[]}' },
        ],
        tools: [notebookQueryTool],
        webAccess: true,
      }),
    ),
  )
  assert.deepEqual(secondOpenai, { text: "checked" })
  assert.deepEqual(openaiBodies[1]?.input, [
    { role: "user", content: "hello" },
    ...firstOutput,
    { type: "function_call_output", call_id: "call_1", output: '{"results":[]}' },
  ])

  // 3. Gemini streamGenerateContent SSE (server tool chunks + functionCall + multi-turn continuation)
  assert.equal(notebookQueryTool.parameters.type, "object")
  assert.equal(wakeUpTool.parameters.type, "object")
  assert.equal("anyOf" in wakeUpTool.parameters, false)
  const geminiBodies: Array<typeof WebPayloadBody.Type> = []
  const geminiServerParts = [
    {
      toolCall: { id: "srv-1", toolType: "URL_CONTEXT", args: { urls: ["https://example.com"] } },
      thoughtSignature: "srv-sig-1",
    },
    {
      toolResponse: { id: "srv-1", toolType: "URL_CONTEXT", response: { output: "page text" } },
    },
    {
      functionCall: { id: "fn-1", name: "notebook-query", args: { queries: [] } },
      thoughtSignature: "fn-sig-1",
    },
  ]
  const geminiFixture = await fixture(t, (request, response) => {
    void readBody(request).then((body) => {
      geminiBodies.push(Schema.decodeUnknownSync(WebPayloadBody)(body))
      geminiSse(
        response,
        geminiBodies.length === 1
          ? [
              { candidates: [{ content: { role: "model", parts: [geminiServerParts[0]] } }] },
              { candidates: [{ content: { role: "model", parts: [geminiServerParts[1]] } }] },
              { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [geminiServerParts[2]] } }] },
            ]
          : [
              {
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ toolCall: { id: "srv-2", toolType: "GOOGLE_SEARCH_WEB" } }],
                    },
                  },
                ],
              },
              {
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ toolResponse: { id: "srv-2", toolType: "GOOGLE_SEARCH_WEB", response: {} } }],
                    },
                  },
                ],
              },
              {
                candidates: [{ content: { role: "model", parts: [{ text: "groun" }] } }],
              },
              {
                candidates: [
                  {
                    finishReason: "STOP",
                    content: { role: "model", parts: [{ text: "ded", thoughtSignature: "end-sig" }] },
                    groundingMetadata: { webSearchQueries: ["koishi"] },
                    urlContextMetadata: {
                      urlMetadata: [
                        { retrievedUrl: "https://example.com", urlRetrievalStatus: "URL_RETRIEVAL_STATUS_SUCCESS" },
                      ],
                    },
                  },
                ],
              },
            ],
      )
    })
  })
  const gemini = ModelGatewayGemini({
    baseUrl: `${geminiFixture.baseUrl}/v1beta`,
    apiKey: key,
    model: "gemini-test",
    timeoutMs: 1000,
  })
  const firstGemini = await Effect.runPromise(
    withDebugLogs(generate(gemini, geminiFixture.app.http, { ...input, tools: [notebookQueryTool], webAccess: true })),
  )
  assert.ok(firstGemini.toolCalls && firstGemini.continuation)
  assert.equal(firstGemini.toolCalls.length, 1)
  assert.equal(firstGemini.toolCalls[0]?.id, "fn-1")
  assert.ok(debugLogs.some((line) => line.includes("Gemini 联网工具详情") && line.includes("URL_CONTEXT")))
  assert.deepEqual(geminiBodies[0]?.tools, [
    {
      functionDeclarations: [
        {
          name: notebookQueryTool.name,
          description: notebookQueryTool.description,
          parametersJsonSchema: notebookQueryTool.parameters,
        },
      ],
    },
    { googleSearch: {} },
    { urlContext: {} },
  ])
  assert.deepEqual(geminiBodies[0]?.toolConfig, { includeServerSideToolInvocations: true })

  const secondGemini = await Effect.runPromise(
    withDebugLogs(
      generate(gemini, geminiFixture.app.http, {
        messages: [
          ...input.messages,
          {
            role: "assistant",
            content: firstGemini.text,
            toolCalls: firstGemini.toolCalls,
            continuation: firstGemini.continuation,
          },
          { role: "tool", toolCallId: "fn-1", content: '{"results":[]}' },
        ],
        tools: [notebookQueryTool],
        webAccess: true,
      }),
    ),
  )
  assert.deepEqual(secondGemini, { text: "grounded" })
  assert.ok(
    debugLogs.some(
      (line) => line.includes("URL抓取=[https://example.com (SUCCESS)]") && line.includes('搜索词=["koishi"]'),
    ),
  )
  assert.ok(!debugLogs.some((line) => line.includes("srv-sig-1") || line.includes("enc-1")))
  assert.deepEqual(geminiBodies[1]?.contents, [
    { role: "user", parts: [{ text: "hello" }] },
    { role: "model", parts: geminiServerParts },
    {
      role: "user",
      parts: [{ functionResponse: { id: "fn-1", name: "notebook-query", response: { output: '{"results":[]}' } } }],
    },
  ])
})
