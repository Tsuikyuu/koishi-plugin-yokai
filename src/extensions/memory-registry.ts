import { Effect, Layer } from "effect"
import { channelIdOf, type ChannelId } from "../channels/channel"
import type { CharacterId } from "../characters/character"
import {
  BuiltInActionNames,
  BuiltInHistoryTags,
  BuiltInToolNames,
  type ExtensionAction,
  type ExtensionContextBlock,
  type ExtensionContextProvider,
  type ExtensionEventDeclaration,
  type ExtensionScope,
  type ExtensionTool,
  type RecordedChannelEvent,
  type TurnCommittedListener,
} from "./extension"
import { ExtensionRegistry } from "./registry"

export const MaxChannelEvents = 50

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
  const eventEntries = new Map<number, ScopedEntry<ReadonlyArray<ExtensionEventDeclaration>>>()
  const eventsByChannel = new Map<ChannelId, ReadonlyArray<RecordedChannelEvent>>()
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

  const registerEvents: ExtensionRegistry["Service"]["registerEvents"] = (events, scope) => {
    const batchNames = new Set<string>()
    for (const event of events) {
      if (!XmlTagPattern.test(event.name)) {
        throw new Error(`扩展事件标签名无效（仅允许小写字母、数字与连字符）：${event.name}`)
      }
      if (BuiltInHistoryTags.has(event.name)) {
        throw new Error(`扩展事件标签名与内置历史标签冲突：${event.name}`)
      }
      if (batchNames.has(event.name)) {
        throw new Error(`同一批次包含重复扩展事件标签名：${event.name}`)
      }
      if (event.prompt.trim() === "") {
        throw new Error(`扩展事件 <${event.name}> 必须提供非空说明`)
      }
      if (event.attributes !== undefined) {
        const attrNames = new Set<string>()
        for (const attr of event.attributes) {
          if (attr === "time") {
            throw new Error(`扩展事件 <${event.name}> 属性名不能使用保留字段 time`)
          }
          if (!XmlAttrPattern.test(attr)) {
            throw new Error(`扩展事件 <${event.name}> 属性名无效：${attr}`)
          }
          if (attrNames.has(attr)) {
            throw new Error(`扩展事件 <${event.name}> 属性名重复：${attr}`)
          }
          attrNames.add(attr)
        }
      }
      batchNames.add(event.name)
      for (const existing of eventEntries.values()) {
        if (!scopesOverlap(existing.scope, scope)) continue
        if (existing.value.some((item) => item.name === event.name)) {
          throw new Error(`扩展事件标签名已注册：${event.name}`)
        }
      }
    }
    const id = nextId++
    eventEntries.set(id, { scope, value: [...events] })
    return () => {
      eventEntries.delete(id)
    }
  }

  const recordEvent: ExtensionRegistry["Service"]["recordEvent"] = (input) => {
    let matched: ExtensionEventDeclaration | undefined
    for (const entry of eventEntries.values()) {
      matched = entry.value.find((item) => item.name === input.name)
      if (matched !== undefined) break
    }
    if (matched === undefined) {
      throw new Error(`未声明的扩展事件标签：<${input.name}>`)
    }
    const attrs = input.attributes ?? {}
    for (const key of Object.keys(attrs)) {
      if (key === "time") {
        throw new Error(`扩展事件 <${input.name}> 属性不能覆盖保留字段 time`)
      }
      if (!XmlAttrPattern.test(key)) {
        throw new Error(`扩展事件 <${input.name}> 包含无效属性名：${key}`)
      }
      if (matched.attributes !== undefined && !matched.attributes.includes(key)) {
        throw new Error(`扩展事件 <${input.name}> 包含未声明属性：${key}`)
      }
    }
    const recorded: RecordedChannelEvent = {
      name: input.name,
      attributes: { ...attrs },
      text: (input.text ?? "").trim(),
      time: input.time ?? Date.now(),
    }
    const channelId = channelIdOf(input.channel)
    const current = eventsByChannel.get(channelId) ?? []
    const next = [...current, recorded].sort((a, b) => a.time - b.time)
    eventsByChannel.set(channelId, next.length > MaxChannelEvents ? next.slice(next.length - MaxChannelEvents) : next)
    return recorded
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
    registerEvents,
    registerContext,
    onTurnCommitted,
    recordEvent,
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
    listEvents: (characterId) =>
      Effect.sync(() => {
        const result: ExtensionEventDeclaration[] = []
        for (const entry of eventEntries.values()) {
          if (matchesScope(entry.scope, characterId)) result.push(...entry.value)
        }
        return result
      }),
    listChannelEvents: (channel, characterId, query) =>
      Effect.sync(() => {
        const allowedNames = new Set<string>()
        for (const entry of eventEntries.values()) {
          if (matchesScope(entry.scope, characterId)) {
            for (const item of entry.value) allowedNames.add(item.name)
          }
        }
        if (allowedNames.size === 0) return []
        const events = eventsByChannel.get(channelIdOf(channel)) ?? []
        return events.filter((item) => {
          if (!allowedNames.has(item.name)) return false
          if (query?.sinceTime !== undefined && item.time < query.sinceTime) return false
          if (query?.untilTime !== undefined && item.time > query.untilTime) return false
          return true
        })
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
