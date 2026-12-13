import { Schema } from "effect"
import { ImageMimeType } from "../media/image"
import { StickerId } from "../characters/sticker"

export const ParticipantId = Schema.String.check(Schema.isNonEmpty()).pipe(Schema.brand("ParticipantId"))
export type ParticipantId = typeof ParticipantId.Type
export const MessageId = Schema.String.check(Schema.isNonEmpty()).pipe(Schema.brand("MessageId"))
export type MessageId = typeof MessageId.Type

export const Participant = Schema.Struct({
  id: ParticipantId,
  name: Schema.String.check(Schema.isNonEmpty()),
})
export type Participant = typeof Participant.Type

export const TextPart = Schema.Struct({
  type: Schema.Literal("text"),
  text: Schema.NonEmptyString,
})

// target 为参与者 ID；全体成员用 "all"。name 仅用于历史展示。
export const MentionPart = Schema.Struct({
  type: Schema.Literal("at"),
  target: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.NonEmptyString),
})

const imageKind = Schema.Literals(["image", "sticker"])

// 已保存到媒体目录的图片：内容寻址去重，消息本身只保留元数据。
export const StoredImagePart = Schema.Struct({
  type: Schema.Literal("image"),
  kind: imageKind,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  mimeType: ImageMimeType,
  byteLength: Schema.Int.check(Schema.isGreaterThan(0)),
  // 角色自己发出的表情包保留 ID 与简介，后续轮次无需重新看图。
  stickerId: Schema.optionalKey(StickerId),
  summary: Schema.optionalKey(Schema.NonEmptyString),
})
export type StoredImagePart = typeof StoredImagePart.Type

// 图片未附带：下载失败、超出上限或格式不受支持；发言事实仍然保留。
export const UnavailableImagePart = Schema.Struct({
  type: Schema.Literal("image"),
  kind: imageKind,
  unavailable: Schema.Literal(true),
})
export type UnavailableImagePart = typeof UnavailableImagePart.Type

export const ImagePart = Schema.Union([StoredImagePart, UnavailableImagePart])
export type ImagePart = typeof ImagePart.Type

// 群友转发的小程序、链接卡片等富媒体分享封面信息。
export const SharePart = Schema.Struct({
  type: Schema.Literal("share"),
  title: Schema.optionalKey(Schema.NonEmptyString),
  summary: Schema.optionalKey(Schema.NonEmptyString),
  url: Schema.optionalKey(Schema.NonEmptyString),
  source: Schema.optionalKey(Schema.NonEmptyString),
}).check(
  Schema.makeFilter((part) => part.title !== undefined || part.summary !== undefined || part.url !== undefined),
)
export type SharePart = typeof SharePart.Type

// 平台内置的行内小表情（Satori 标准 <face>）：id 为平台表情 ID，name 为适配器提供的表情含义。
export const FacePart = Schema.Struct({
  type: Schema.Literal("face"),
  id: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.NonEmptyString),
})
export type FacePart = typeof FacePart.Type

export const BuiltInMessagePartTags: ReadonlySet<string> = new Set(["text", "at", "image", "sticker", "share", "face"])

const XmlTagName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/))
const XmlAttrName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]*$/))

// 扩展注册的自定义消息子元素，以受校验的 XML 标签、属性与可选正文落库。
export const CustomPart = Schema.Struct({
  type: Schema.Literal("custom"),
  name: XmlTagName,
  attributes: Schema.optionalKey(Schema.Record(XmlAttrName, Schema.String)),
  text: Schema.optionalKey(Schema.NonEmptyString),
}).check(Schema.makeFilter((part) => !BuiltInMessagePartTags.has(part.name)))
export type CustomPart = typeof CustomPart.Type

export const MessagePart = Schema.Union([TextPart, MentionPart, ImagePart, SharePart, FacePart, CustomPart])
export type MessagePart = typeof MessagePart.Type

// time 是 Unix 毫秒时间戳；展示时由上下文构造器格式化。
export const Message = Schema.Struct({
  id: MessageId,
  sender: ParticipantId,
  time: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  parts: Schema.NonEmptyArray(MessagePart),
  quote: Schema.optionalKey(MessageId),
})
export type Message = typeof Message.Type

// 历史表 text 列保存可读摘要，供控制台查看；模型上下文使用 parts。
export const messageText = (message: Message): string =>
  message.parts
    .map((part) => {
      if (part.type === "text") return part.text
      if (part.type === "at") return `@${part.name ?? part.target}`
      if (part.type === "face") return `[表情:${part.name ?? part.id}]`
      if (part.type === "share") {
        const tag = part.source === undefined ? "[分享]" : `[分享｜${part.source}]`
        return [tag, part.title, part.summary, part.url].filter((item) => item !== undefined).join(" ")
      }
      if (part.type === "custom") {
        const attrs =
          part.attributes === undefined
            ? []
            : Object.entries(part.attributes)
                .filter(([, value]) => value !== "")
                .map(([key, value]) => `${key}=${value}`)
        const head = attrs.length === 0 ? `[${part.name}]` : `[${part.name}｜${attrs.join(" ")}]`
        return part.text === undefined ? head : `${head} ${part.text}`
      }
      return part.kind === "sticker" ? "[表情包]" : "[图片]"
    })
    .join("")
