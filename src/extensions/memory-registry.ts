import { Effect, Layer } from "effect"
import type { CharacterId } from "../characters/character"
import {
  BuiltInActionNames,
  BuiltInToolNames,
  type ExtensionAction,
  type ExtensionContextBlock,
  type ExtensionContextProvider,
  type ExtensionScope,
  type ExtensionTool,
  type TurnCommittedListener,
} from "./extension"
import { ExtensionRegistry } from "./registry"

interface ScopedEntry<T> {
  readonly scope: ExtensionScope | undefined
  readonly value: T
}

const XmlTagPattern = /^[a-z][a-z0-9-]*$/
const XmlAttrPattern = /^[a-z][a-z0-9_-]*$/

const matchesScope = (scope: ExtensionScope | undefined, characterId: CharacterId): boolean =>
  scope?.characterId === undefined || scope.characterId === characterId

const scopesOverlap = (left: ExtensionScope | undefined, right: ExtensionScope | undefined): boolean =>
  left?.characterId === undefined || right?.characterId === undefined || left.characterId === right.characterId

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export const makeExtensionRegistry = (): ExtensionRegistry["Service"] => {
  let nextId = 1
  const toolEntries = new Map<number, ScopedEntry<ReadonlyArray<ExtensionTool>>>()
  const actionEntries = new Map<number, ScopedEntry<ReadonlyArray<ExtensionAction>>>()
  const contextEntries = new Map<number, ScopedEntry<ExtensionContextProvider>>()
  const turnListeners = new Map<number, TurnCommittedListener>()

  const registerTools: ExtensionRegistry["Service"]["registerTools"] = (tools, scope) => {
    const batchNames = new Set<string>()
    for (const tool of tools) {
      const name = tool.definition.name.trim()
      if (name === "") throw new Error("扩展工具名称不能为空")
      if (BuiltInToolNames.has(name)) throw new Error(`扩展工具名称与内置工具冲突：${name}`)
      if (batchNames.has(name)) throw new Error(`同一批次包含重复扩展工具名称：${name}`)
      batchNames.add(name)
      for (const existing of toolEntries.values()) {
        if (!scopesOverlap(existing.scope, scope)) continue
        if (existing.value.some((item) => item.definition.name === name)) {
          throw new Error(`扩展工具名称已注册：${name}`)
        }
      }
    }
    const id = nextId++
    toolEntries.set(id, { scope, value: [...tools] })
    return () => {
      toolEntries.delete(id)
    }
  }

  const registerActions: ExtensionRegistry["Service"]["registerActions"] = (actions, scope) => {
    const batchNames = new Set<string>()
    for (const action of actions) {
      if (!XmlTagPattern.test(action.name)) {
        throw new Error(`扩展动作标签名无效（仅允许小写字母、数字与连字符）：${action.name}`)
      }
      if (BuiltInActionNames.has(action.name)) {
        throw new Error(`扩展动作标签名与内置动作冲突：${action.name}`)
      }
      if (batchNames.has(action.name)) {
        throw new Error(`同一批次包含重复扩展动作标签名：${action.name}`)
      }
      if (action.prompt.trim() === "") {
        throw new Error(`扩展动作 <${action.name}> 必须提供非空提示词说明`)
      }
      const required = action.requiredAttributes ?? []
      const optional = action.optionalAttributes ?? []
      const attrNames = new Set<string>()
      for (const attr of [...required, ...optional]) {
        if (!XmlAttrPattern.test(attr)) {
          throw new Error(`扩展动作 <${action.name}> 属性名无效：${attr}`)
        }
        if (attrNames.has(attr)) {
          throw new Error(`扩展动作 <${action.name}> 属性名重复：${attr}`)
        }
        attrNames.add(attr)
      }
      batchNames.add(action.name)
      for (const existing of actionEntries.values()) {
        if (!scopesOverlap(existing.scope, scope)) continue
        if (existing.value.some((item) => item.name === action.name)) {
          throw new Error(`扩展动作标签名已注册：${action.name}`)
        }
      }
    }
    const id = nextId++
    actionEntries.set(id, { scope, value: [...actions] })
    return () => {
      actionEntries.delete(id)
    }
  }

  const registerContext: ExtensionRegistry["Service"]["registerContext"] = (provider, scope) => {
    const id = nextId++
    contextEntries.set(id, { scope, value: provider })
    return () => {
      contextEntries.delete(id)
    }
  }

  const onTurnCommitted: ExtensionRegistry["Service"]["onTurnCommitted"] = (listener) => {
    const id = nextId++
    turnListeners.set(id, listener)
    return () => {
      turnListeners.delete(id)
    }
  }

  return ExtensionRegistry.of({
    registerTools,
    registerActions,
    registerContext,
    onTurnCommitted,
    listTools: (characterId) =>
      Effect.sync(() => {
        const result: ExtensionTool[] = []
        for (const entry of toolEntries.values()) {
          if (matchesScope(entry.scope, characterId)) result.push(...entry.value)
        }
        return result
      }),
    listActions: (characterId) =>
      Effect.sync(() => {
        const result: ExtensionAction[] = []
        for (const entry of actionEntries.values()) {
          if (matchesScope(entry.scope, characterId)) result.push(...entry.value)
        }
        return result
      }),
    collectContext: (query) =>
      Effect.gen(function* () {
        const providers: ExtensionContextProvider[] = []
        for (const entry of contextEntries.values()) {
          if (matchesScope(entry.scope, query.characterId)) providers.push(entry.value)
        }
        const blocks: ExtensionContextBlock[] = []
        for (const provider of providers) {
          const produced = yield* Effect.tryPromise({
            try: () => Promise.resolve(provider(query)),
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(`扩展上下文提供者执行失败，已跳过：${describeError(error)}`).pipe(
                Effect.as<ReadonlyArray<ExtensionContextBlock>>([]),
              ),
            ),
          )
          for (const block of produced) {
            if (block.content.trim() !== "") blocks.push(block)
          }
        }
        return blocks
      }),
    emitTurnCommitted: (event) =>
      Effect.gen(function* () {
        const listeners = [...turnListeners.values()]
        for (const listener of listeners) {
          yield* Effect.tryPromise({
            try: () => Promise.resolve(listener(event)),
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning(`回合提交监听回调执行失败，已忽略：${describeError(error)}`),
            ),
          )
        }
      }),
  })
}

export const ExtensionRegistryLive = (): Layer.Layer<ExtensionRegistry> =>
  Layer.succeed(ExtensionRegistry, makeExtensionRegistry())
