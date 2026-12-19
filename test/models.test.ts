import assert from "node:assert/strict"
import test from "node:test"
import { App } from "koishi"
import { Cause, Effect, Exit, Fiber, Layer, Logger, ManagedRuntime, Option, Redacted } from "effect"
import { ModelGateway } from "../src/models/gateway"
import { ModelError, type ModelInput } from "../src/models/model"
import { makeModelRegistry } from "../src/models/memory-registry"
import { ModelProviderError, type ModelProviderInput } from "../src/models/provider"
import { ModelGatewayRecorded } from "../src/models/records/recorded-gateway"
import { ModelTraceStore, type ModelTraceOutcome } from "../src/models/records/store"
import { syncModelSchema, watchModelSchema } from "../src/runtime/model-schema"
import { Config, ModelSchemaName } from "../src/config/schema"
import { notebookQueryTool } from "../src/dialogue/tools/notebook-query"
import { wakeUpTool } from "../src/dialogue/tools/wake-up"

const sampleInput: ModelInput = {
  messages: [{ role: "user", content: "hello" }],
}

test("ModelRegistry registers providers, translates Redacted fields across boundary, and validates outputs", async () => {
  const registry = makeModelRegistry()
  const seen: Array<{ readonly modelId: string; readonly input: ModelProviderInput }> = []

  const dispose = registry.registerProvider({
    id: "gemini",
    listModels: async () => [{ id: "gemini-text-only", imageInput: false }, { id: "gemini-vision" }],
    generate: async (modelId, input) => {
      seen.push({ modelId, input })
      return {
        text: "",
        toolCalls: [{ id: "call-1", name: "notebook-query", arguments: '{"queries":[]}' }],
        continuation: { token: "opaque-continuation" },
      }
    },
  })
  registry.setCatalog("gemini", [{ id: "gemini-text-only", imageInput: false }, { id: "gemini-vision" }])

  // 重复注册同一 provider ID 应直接失败
  assert.throws(() =>
    registry.registerProvider({
      id: "gemini",
      listModels: async () => [],
      generate: async () => ({ text: "dup" }),
    }),
  )

  const textOnly = await Effect.runPromise(registry.resolveGateway("gemini/gemini-text-only"))
  assert.equal(textOnly.gateway.capabilities.imageInput, false)

  const vision = await Effect.runPromise(registry.resolveGateway("gemini/gemini-vision"))
  assert.equal(vision.gateway.capabilities.imageInput, true)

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
      {
        role: "assistant",
        content: "",
        continuation: Redacted.make({ previous: true }),
      },
    ],
    tools: [notebookQueryTool],
    webAccess: true,
  }

  const output = await Effect.runPromise(vision.gateway.generate(imageInput))
  assert.equal(seen.length, 1)
  assert.equal(seen[0]?.modelId, "gemini-vision")
  const userMessage = seen[0]?.input.messages[0]
  assert.ok(userMessage && userMessage.role === "user" && Array.isArray(userMessage.content))
  assert.equal(userMessage.content[1]?.type, "image")
  if (userMessage.content[1]?.type === "image") {
    assert.equal(userMessage.content[1].data, "YWJj")
  }
  const assistantMessage = seen[0]?.input.messages[1]
  assert.ok(assistantMessage && assistantMessage.role === "assistant")
  assert.deepEqual(assistantMessage.continuation, { previous: true })

  assert.equal(output.toolCalls?.[0]?.id, "call-1")
  assert.ok(output.continuation !== undefined)
  assert.deepEqual(Redacted.value(output.continuation), { token: "opaque-continuation" })

  dispose()
  const afterDispose = await Effect.runPromiseExit(registry.resolveGateway("gemini/gemini-vision"))
  assert.equal(afterDispose._tag, "Failure")
  assert.deepEqual(registry.listModelKeys(), [])
})

test("ModelRegistry maps provider errors, rejects invalid outputs, and propagates fiber cancellation via AbortSignal", async () => {
  const registry = makeModelRegistry()
  let aborted = false
  let mode: "rate-limit" | "empty-text" | "unknown" | "hang" = "rate-limit"

  registry.registerProvider({
    id: "mock",
    listModels: async () => [{ id: "m1" }],
    generate: async (_modelId, _input, signal) => {
      if (mode === "rate-limit") throw new ModelProviderError("RateLimit", 429)
      if (mode === "empty-text") return { text: "" }
      if (mode === "unknown") throw new Error("socket closed")
      return await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true
          reject(new Error("aborted"))
        })
      })
    },
  })

  const { gateway } = await Effect.runPromise(registry.resolveGateway("mock/m1"))

  const runError = async () => {
    const exit = await Effect.runPromiseExit(gateway.generate(sampleInput))
    assert.equal(exit._tag, "Failure")
    const err = Cause.findErrorOption(exit.cause)
    assert.ok(Option.isSome(err))
    return err.value
  }

  mode = "rate-limit"
  const rateLimit = await runError()
  assert.equal(rateLimit.kind, "RateLimit")
  assert.equal(rateLimit.status, 429)

  mode = "empty-text"
  assert.equal((await runError()).kind, "InvalidResponse")

  mode = "unknown"
  assert.equal((await runError()).kind, "Transport")

  mode = "hang"
  const fiber = Effect.runFork(gateway.generate(sampleInput))
  await new Promise((resolve) => setTimeout(resolve, 20))
  await Effect.runPromise(Fiber.interrupt(fiber))
  assert.equal(aborted, true)
})

test("syncModelSchema and watchModelSchema dynamically reflect provider registration, config updates, and sanitized errors", async (t) => {
  const app = new App()
  await app.start()
  t.after(async () => {
    await app.stop()
  })

  const registry = makeModelRegistry()
  const logs: unknown[] = []

  const disposeBad = registry.registerProvider({
    id: "broken",
    listModels: async () => {
      throw new ModelProviderError("Authentication", 403, "Authentication HTTP 403")
    },
    generate: async () => ({ text: "unused" }),
  })
  const disposeGood = registry.registerProvider({
    id: "gemini",
    listModels: async () => [{ id: "gemini-first" }, { id: "gemini-second" }],
    generate: async () => ({ text: "ok" }),
  })

  await Effect.runPromise(
    syncModelSchema(app, registry, "gemini/current").pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            logs.push(message)
          }),
        ]),
      ),
    ),
  )

  const options = () => (app.schema.get(ModelSchemaName).list ?? []).map((option) => String(option.value))
  assert.deepEqual(options(), ["gemini/current", "gemini/gemini-first", "gemini/gemini-second"])
  assert.ok(JSON.stringify(logs).includes("broken"))

  disposeBad()
  disposeGood()

  let selected: string | undefined = undefined
  const runtime = ManagedRuntime.make(
    Layer.effectDiscard(
      watchModelSchema(
        app,
        registry,
        () => selected,
        (next) => {
          selected = next
        },
      ),
    ),
  )
  await runtime.runPromise(Effect.void)

  const waitForOptions = (expected: readonly string[]) => {
    if (JSON.stringify(options()) === JSON.stringify(expected)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const detach = app.on("internal/schema", (name) => {
        if (name !== ModelSchemaName || JSON.stringify(options()) !== JSON.stringify(expected)) return
        detach()
        resolve()
      })
    })
  }

  const disposeLater = registry.registerProvider({
    id: "gemini",
    listModels: async () => [{ id: "gemini-2.5-flash" }],
    generate: async () => ({ text: "ok" }),
  })
  await waitForOptions(["gemini/gemini-2.5-flash"])

  disposeLater()
  await waitForOptions([])
  await runtime.dispose()
})

test("ModelGatewayRecorded records model calls and strips opaque continuation fields", async () => {
  const begun: Array<{ readonly model: string; readonly input: ModelInput }> = []
  const finished: Array<{ readonly id: string; readonly outcome: ModelTraceOutcome }> = []

  const traceStore = Layer.succeed(
    ModelTraceStore,
    ModelTraceStore.of({
      begin: (model, input) =>
        Effect.sync(() => {
          begun.push({ model, input })
          return "trace-1"
        }),
      finish: (id, outcome) =>
        Effect.sync(() => {
          finished.push({ id, outcome })
        }),
    }),
  )

  const innerGateway = Layer.succeed(
    ModelGateway,
    ModelGateway.of({
      capabilities: { imageInput: true },
      generate: () =>
        Effect.succeed({
          text: "recorded-reply",
          continuation: Redacted.make({ secret: "must-not-leak" }),
        }),
    }),
  )

  const recorded = ModelGatewayRecorded("gemini-test").pipe(Layer.provide(innerGateway))
  const output = await Effect.runPromise(
    Effect.flatMap(ModelGateway, (gateway) =>
      gateway.generate({
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "thinking", continuation: Redacted.make({ hidden: 1 }) },
        ],
      }),
    ).pipe(Effect.provide(recorded), Effect.provide(traceStore)),
  )

  assert.equal(output.text, "recorded-reply")
  assert.equal(begun.length, 1)
  assert.equal(begun[0]?.model, "gemini-test")
  const recordedAssistant = begun[0]?.input.messages[1]
  assert.ok(recordedAssistant && recordedAssistant.role === "assistant")
  assert.equal("continuation" in recordedAssistant, false)
  assert.equal(finished.length, 1)
  assert.equal(finished[0]?.outcome.status, "success")
  assert.equal(JSON.stringify(finished[0]?.outcome).includes("must-not-leak"), false)
})

test("built-in tool definitions keep valid JSON Schema objects", () => {
  assert.equal(notebookQueryTool.parameters.type, "object")
  assert.equal(wakeUpTool.parameters.type, "object")
  assert.equal("anyOf" in wakeUpTool.parameters, false)
  assert.equal(Config({}).models.default, undefined)
})

test("ModelGatewayRecorded records failed outcomes", async () => {
  const outcomes: ModelTraceOutcome[] = []
  const traceStore = Layer.succeed(
    ModelTraceStore,
    ModelTraceStore.of({
      begin: () => Effect.succeed("trace-fail"),
      finish: (_id, outcome) =>
        Effect.sync(() => {
          outcomes.push(outcome)
        }),
    }),
  )
  const failingGateway = Layer.succeed(
    ModelGateway,
    ModelGateway.of({
      capabilities: { imageInput: false },
      generate: () => Effect.fail(new ModelError({ kind: "RateLimit", status: 429 })),
    }),
  )
  const exit = await Effect.runPromiseExit(
    Effect.flatMap(ModelGateway, (gateway) => gateway.generate(sampleInput)).pipe(
      Effect.provide(ModelGatewayRecorded("m-fail").pipe(Layer.provide(failingGateway))),
      Effect.provide(traceStore),
    ),
  )
  assert.ok(Exit.isFailure(exit))
  assert.deepEqual(outcomes, [{ status: "failed", error: { kind: "RateLimit", status: 429 } }])
})
