import type { Character } from "../characters/character"
import type { Message, ParticipantId } from "../channels/message"
import type { ChannelHistory } from "../channels/messaging"
import type { GroupTriggerConfig } from "./trigger"

export interface TriggerMatchTarget {
  readonly botId: ParticipantId
  readonly quotedBot: boolean
}

// 从频道历史推导触发判定所需的机器人身份与引用归属。
export const triggerTargetFromHistory = (message: Message, history: ChannelHistory): TriggerMatchTarget => {
  if (message.quote === undefined) {
    return { botId: history.bot.id, quotedBot: false }
  }
  const matched =
    history.messages.find((item) => item.id === message.quote) ??
    history.quotedMessages?.find((item) => item.id === message.quote)
  return {
    botId: history.bot.id,
    quotedBot: matched !== undefined ? matched.sender === history.bot.id : (history.quotedBot ?? false),
  }
}

export type GroupTriggerRule = "at" | "quote" | "name-prefix" | "name-contains"

// 返回群聊入站消息命中的具体触发门控规则；未命中时返回 undefined。
export const matchGroupTriggerRule = (
  config: GroupTriggerConfig,
  message: Message,
  target: TriggerMatchTarget,
  character: Character,
): GroupTriggerRule | undefined => {
  if (config.at && message.parts.some((part) => part.type === "at" && part.target === target.botId)) {
    return "at"
  }
  if (config.quote && message.quote !== undefined && target.quotedBot) {
    return "quote"
  }
  if (!config.nameContains && !config.namePrefix) {
    return undefined
  }
  const names = [
    ...new Set([character.name, ...character.aliases].map((name) => name.trim()).filter((name) => name !== "")),
  ]
  if (names.length === 0) {
    return undefined
  }
  const text = message.parts
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trimStart()
  if (text === "") {
    return undefined
  }
  if (config.namePrefix && names.some((name) => text.startsWith(name))) {
    return "name-prefix"
  }
  if (config.nameContains && names.some((name) => text.includes(name))) {
    return "name-contains"
  }
  return undefined
}

// 判断群聊入站消息是否命中任一已启用的触发门控。
export const matchesGroupTrigger = (
  config: GroupTriggerConfig,
  message: Message,
  target: TriggerMatchTarget,
  character: Character,
): boolean => matchGroupTriggerRule(config, message, target, character) !== undefined
