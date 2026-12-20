import { Redacted } from "effect"
import type { ChannelHistory } from "../../channels/messaging"
import type { ChannelContextBuilder } from "./context"
import { element, escapeXml, eventXml, localTime, messageXml, type KnownStickerView } from "./xml"
import { characterContext } from "../../characters/prompt"
import { MaxCharacterStickers, type Sticker } from "../../characters/sticker"
import { routineContext } from "./routine-context"
import { channelOutputProtocol } from "../response/protocol"
import type { ModelUserContent, ModelUserPart } from "../../models/model"

const hashString = (input: string): number => {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index++) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

export interface StickerContextEntry {
  readonly sticker: Sticker
  readonly recent: boolean
}

// 按回合种子确定性打散未在近期历史发过的表情包，消除长列表中间盲区；近期自己刚发过的移至末尾并标记 recent。
export const orderStickersForContext = (
  stickers: ReadonlyArray<Sticker>,
  history: ChannelHistory,
  knownStickers: ReadonlyMap<string, KnownStickerView>,
  seed: string,
): ReadonlyArray<StickerContextEntry> => {
  const lastUsedIndex = new Map<string, number>()
  for (const [messageIndex, message] of history.messages.entries()) {
    if (message.sender !== history.bot.id) continue
    for (const part of message.parts) {
      if (part.type !== "image") continue
      const directId = "stickerId" in part ? part.stickerId : undefined
      const matchedId = directId ?? ("sha256" in part ? knownStickers.get(part.sha256)?.id : undefined)
      if (matchedId !== undefined) {
        lastUsedIndex.set(matchedId, messageIndex)
      }
    }
  }
  const fresh: Sticker[] = []
  const recent: Array<{ readonly sticker: Sticker; readonly usedAt: number }> = []
  for (const sticker of stickers) {
    const usedAt = lastUsedIndex.get(sticker.id)
    if (usedAt === undefined) {
      fresh.push(sticker)
    } else {
      recent.push({ sticker, usedAt })
    }
  }
  fresh.sort((left, right) => {
    const leftHash = hashString(`${seed}:${left.id}`)
    const rightHash = hashString(`${seed}:${right.id}`)
    return leftHash !== rightHash ? leftHash - rightHash : left.id.localeCompare(right.id)
  })
  recent.sort((left, right) =>
    left.usedAt !== right.usedAt ? left.usedAt - right.usedAt : left.sticker.id.localeCompare(right.sticker.id),
  )
  return [
    ...fresh.map((sticker): StickerContextEntry => ({ sticker, recent: false })),
    ...recent.map(({ sticker }): StickerContextEntry => ({ sticker, recent: true })),
  ]
}

export const buildChannelContext: ChannelContextBuilder = ({
  channel,
  preset,
  stickers,
  history,
  notes,
  trigger,
  timezone,
  now,
  routine,
  attachments,
  webAccess,
  customActions,
  customEvents,
  customElements,
  channelEvents,
  extraContext,
}) => {
  const state = channel.state
  const time = now
  const triggerXml =
    trigger.type === "message"
      ? `<trigger reason="${escapeXml(trigger.reason ?? "message")}" messageid="${escapeXml(trigger.messages[0].id)}">${escapeXml(trigger.reason ?? "")}</trigger>`
      : trigger.type === "schedule"
        ? `<trigger reason="wake-up" scheduleid="${escapeXml(trigger.run.scheduleId)}" scheduled_at="${trigger.run.scheduledAt.getTime()}">${escapeXml(trigger.text)}</trigger>`
        : trigger.type === "external"
          ? `<trigger reason="external"${trigger.source === undefined ? "" : ` source="${escapeXml(trigger.source)}"`} time="${trigger.time}">${escapeXml(trigger.reason)}</trigger>`
          : `<trigger reason="${trigger.type}" time="${trigger.time}">${escapeXml(trigger.reason)}</trigger>`
  const refs = new Map(attachments.map((attachment) => [`${attachment.messageId}:${attachment.part}`, attachment.ref]))
  const knownStickers = new Map<string, KnownStickerView>(
    stickers.map((sticker) => [sticker.sha256, { id: sticker.id, summary: sticker.summary }]),
  )
  const quotedMessages = history.quotedMessages ?? []
  const known = new Map(
    [...quotedMessages, ...history.messages, ...(trigger.type === "message" ? trigger.messages : [])].map((message) => [
      message.id,
      message,
    ]),
  )
  const orderedStickers = orderStickersForContext(stickers, history, knownStickers, `${channel.id}:${time}`)
  const stickerLines = orderedStickers.map(
    ({ sticker, recent }) =>
      `<sticker id="${escapeXml(sticker.id)}"${recent ? ' recent="true"' : ""}>${escapeXml(sticker.summary)}</sticker>`,
  )
  const quotedLines = quotedMessages.map((message) => messageXml(message, refs, knownStickers))
  // 保持 history.messages 原有顺序不变，仅将外部互动事件按时间戳穿插进对应位置。
  const historyLines: string[] = []
  const pendingEvents = [...(channelEvents ?? [])].sort((left, right) => left.time - right.time)
  let eventIndex = 0
  for (const message of history.messages) {
    while (eventIndex < pendingEvents.length) {
      const event = pendingEvents[eventIndex]
      if (event === undefined || event.time > message.time) break
      historyLines.push(eventXml(event))
      eventIndex++
    }
    historyLines.push(messageXml(message, refs, knownStickers))
  }
  while (eventIndex < pendingEvents.length) {
    const event = pendingEvents[eventIndex]
    if (event !== undefined) historyLines.push(eventXml(event))
    eventIndex++
  }
  const contextBody = [
    "# 当前环境",
    `<environment>${element("channel_id", channel.channelId)}${element("platform", channel.platform)}` +
      `${element("bot_id", history.bot.id)}${element("direct", `${history.direct}`)}<time>${time}</time>${element("timezone", timezone)}` +
      `${element("local_time", localTime(time, timezone))}${triggerXml}</environment>`,
    "# 参与者",
    `<participants>${history.participants
      .map((p) => `<participant id="${escapeXml(p.id)}" name="${escapeXml(p.name)}" />`)
      .join("")}</participants>`,
    "# 此前保存的角色状态",
    `<state>${element("emotion", state.emotion)}${element("condition", state.condition)}${element("activity", state.activity)}${element("short_memory", state.short_memory)}</state>`,
    ...(routine === undefined ? [] : [routineContext(routine, now, timezone)]),
    "# 角色记事本（最近创建的部分笔记及关联）",
    `<notebook>${notes
      .map(
        (note) =>
          `<note id="${escapeXml(note.id)}" created_at="${note.createdAt.getTime()}">${element("text", note.text)}` +
          note.relations
            .map(
              (relation) =>
                `<relation kind="${relation.kind}" direction="${relation.direction}" noteid="${escapeXml(relation.note.id)}" created_at="${relation.note.createdAt.getTime()}">${escapeXml(relation.note.text)}</relation>`,
            )
            .join("") +
          `</note>`,
      )
      .join("\n")}</notebook>`,
    "# 角色表情包",
    `<stickers count="${stickers.length}" limit="${MaxCharacterStickers}">${
      stickerLines.length === 0 ? "" : `\n${stickerLines.join("\n")}\n`
    }</stickers>`,
    ...(quotedLines.length === 0
      ? []
      : [
          "# 被引用的较早消息",
          `<quoted>${quotedLines.join("\n")}</quoted>`,
        ]),
    "# 平台历史",
    `<history>${historyLines.join("\n")}</history>`,
    ...(trigger.type === "message"
      ? [
          "# 本次触发消息",
          `<incoming>${trigger.messages.map((message) => messageXml(message, refs, knownStickers)).join("\n")}</incoming>`,
        ]
      : trigger.type === "schedule"
        ? ["# 本次定时触发", "你安排的事情到时间了，具体内容见 trigger。请结合当前情境决定是否发言。"]
        : trigger.type === "ambient"
          ? [
              "# 本次旁听探头",
              `${trigger.reason}。没人直接点名你；请浏览最新聊天记录：遇到真正感兴趣、接得上梗的话题可以自然插话或发表情包（想继续聊可附带 next-reply），看到喜欢的梗图也可以只用 sticker-save 默默收藏而不说话；若插不上话或没兴趣，保持空 actions 继续潜水即可。`,
            ]
          : trigger.type === "external"
            ? [
                "# 本次外部事件唤醒",
                "收到了外部事件通知，具体内容见 trigger。请结合当前情境决定是否发言或采取动作；若无需对外发言，保持空 actions 即可。",
              ]
            : [
                "# 本次短期唤醒",
                "你之前设置的短期关注条件已满足，具体内容见 trigger。请结合最新聊天记录决定是否接话、发表情包或保持沉默（空 actions）；若仍需继续留意后续动静，可再次输出 next-reply。",
              ]),
    ...(customActions !== undefined && customActions.length > 0
      ? [
          "# 扩展动作",
          `<available-actions>\n${customActions.map((action) => `- ${action.prompt}`).join("\n")}\n</available-actions>`,
        ]
      : []),
    ...(customEvents !== undefined && customEvents.length > 0
      ? [
          "# 扩展事件",
          `<available-events>\n${customEvents.map((event) => `- ${event.prompt}`).join("\n")}\n</available-events>`,
        ]
      : []),
    ...(customElements !== undefined && customElements.length > 0
      ? [
          "# 扩展消息元素",
          `<available-elements>\n${customElements.map((item) => `- ${item.prompt}`).join("\n")}\n</available-elements>`,
        ]
      : []),
    ...(extraContext !== undefined && extraContext.length > 0
      ? extraContext.flatMap((block) => (block.title ? [`# ${block.title}`, block.content] : [block.content]))
      : []),
  ].join("\n")
  const hints = [
    "# 提示",
    `- 消息最开头的“${preset.character.name}”（若存在）只是一个对你的称呼，并不与后面的词构成组合关系，如：“${preset.character.name}硬盘怎么扩容”实际上是在问“硬盘怎么扩容？”`,
    "- 并非每一条消息都需要回复",
    "  - 有时候引用你的消息的人只是在跟别人说话",
    "  - 当你因为各种原因延迟回复了上一轮中的消息（具体见消息发送时间和当前时间），又在本轮看到了别人在当时留下的催促，请忽视",
    "  - 当一条消息已经过去十分钟以上时，最好不回复，因为已经错过最佳时机",
    ...(history.direct
      ? []
      : [
          "- 群聊里别人后续不 @ 或不叫你名字时默认不会唤醒你；如果这轮你问了对方问题、正在你来我往地聊天尚未收尾、或对方话才说一半，记得在 response 末尾加上合适的 <next-reply /> 继续听下一句；若话题已结束则不要加。",
        ]),
    "- 附带画面的图片以 attached=\"true\" 出现；群友都在看同一张图，当作你瞥了一眼即可，不必复述画面或照念图里文字。attached=\"false\" 表示你看不到这张图，请忽视，有人问起就说看不到。",
    "- 若要使用与消息ID或参与者ID有关的功能（如 quote、at、next-reply），请仔细核对上下文中的真实 id，切勿填写昵称或机器人自己的 bot_id！",
    "- 请在输出前仔细思考：",
    "  1. 你需要哪些信息？你是否记得它们？如果不记得，仔细遍历**整个聊天记录**去找到它们",
    "  2. 你的输出是否符合**所有的要求、设定**？如果不符合，需要修正",
    "  3. 检查发言节奏与近期 <history> 中自己的气泡形态：是否把几层意思用一串逗号硬塞进了单个长气泡（若是则拆成短气泡）？表情包节奏是否自然——若近期几轮一直纯文字且本轮有贴切表情包，可顺手融入多气泡短句中（不必只单扔一张）；若上一两轮刚发过表情包或又挑了标有 recent=\"true\" 的同一张图，则改用纯文字或换一张未标 recent 的图",
    "  4. 若本轮有附带图片，检查 <message> 是否在描述画面、念图中文字或当解说员；若是，删掉描述，只留角色真实反应",
    "  完成后，才能输出正式的结果",
  ].join("\n")
  const attachmentParts: ReadonlyArray<ModelUserPart> = attachments.flatMap((attachment): ReadonlyArray<ModelUserPart> => [
    {
      type: "text",
      text: `<attachment ref="${escapeXml(attachment.ref)}" message_id="${escapeXml(attachment.messageId)}" sender="${escapeXml(known.get(attachment.messageId)?.sender ?? "")}" />`,
    },
    {
      type: "image",
      sha256: attachment.sha256,
      mimeType: attachment.mimeType,
      byteLength: attachment.byteLength,
      data: Redacted.make(Buffer.from(attachment.bytes).toString("base64")),
    },
  ])
  const content: ModelUserContent =
    attachments.length === 0
      ? `${contextBody}\n${hints}`
      : [{ type: "text", text: contextBody }, ...attachmentParts, { type: "text", text: hints }]
  return {
    messages: [
      {
        role: "system",
        content: [
          `你必须扮演「${preset.character.name}」，依据下方角色设定，以该角色的身份、口吻和立场参与当前对话。结合角色状态、记事本和聊天情境决定如何回应或保持沉默，并遵守输出协议。`,
          ...(routine === undefined
            ? []
            : [
                "日程是你的生活背景，用于保持当前处境与行为连贯。你知道自己正在做什么，但无需向别人交代完整安排。需要调整作息时，可在 actions 中写 routine 动作修改日常时间表。",
              ]),
          `state 是此前保存的状态，short_memory 是过往交流摘要，需要结合当前情境判断是否仍适用。${routine === undefined ? "" : "current_activity 提供此刻的生活背景；"}没有时间依据时，不把旧活动和短期记忆当成刚刚发生的事。`,
          "生活经历应符合角色设定，不依据旧记录中与角色设定冲突的内容继续编写经历。",
          "trigger reason 为 wake-up、next-reply 或 ambient 时，这是无人直接点名你的主动回合；不要伪造用户消息，结合当前情境决定是否发言、收藏表情包或保持沉默。",
          `回应对方此刻表达的意思和情绪，只提及与话题有关的生活细节${routine === undefined ? "。" : "，不为了说明作息而补充起止时间、前后活动或解释整条时间线。"}`,
          "按角色性格决定说多少，不必每次都把事情解释完整。",
          channelOutputProtocol(routine !== undefined, webAccess === true),
          characterContext(preset),
        ].join("\n"),
      },
      { role: "user", content },
    ],
  }
}
