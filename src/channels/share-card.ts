import type { h } from "koishi"
import { SaxesParser } from "saxes"
import type { SharePart } from "./message"

const MaxFieldChars = 500
const MaxSummaryChars = 2000
const MaxUrlChars = 4096
const BundleIdPattern = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+){2,}$/i
const PromptPrefixPattern = /^\[(?:QQ小程序|小程序|分享|链接|图文|音乐|视频)\]\s*/u

const cleanText = (value: unknown, maxChars = MaxFieldChars): string | undefined => {
  if (typeof value !== "string") return undefined
  const normalized = value.replace(/\r\n?/g, "\n").trim()
  if (normalized === "") return undefined
  return normalized.length > maxChars ? normalized.slice(0, maxChars) : normalized
}

export const cleanHttpUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (trimmed === "" || trimmed.length > MaxUrlChars) return undefined
  const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed
  try {
    const parsed = new URL(candidate)
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "") {
      return undefined
    }
    return candidate
  } catch {
    return undefined
  }
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const buildSharePart = (fields: {
  readonly source?: string | undefined
  readonly title?: string | undefined
  readonly summary?: string | undefined
  readonly url?: string | undefined
}): SharePart | undefined => {
  const title = fields.title
  const url = fields.url
  const source = fields.source !== undefined && fields.source !== title ? fields.source : undefined
  const summary =
    fields.summary !== undefined && fields.summary !== title && fields.summary !== url ? fields.summary : undefined
  if (title === undefined && summary === undefined && url === undefined) return undefined
  return {
    type: "share",
    ...(source === undefined ? {} : { source }),
    ...(title === undefined ? {} : { title }),
    ...(summary === undefined ? {} : { summary }),
    ...(url === undefined ? {} : { url }),
  }
}

const stripPromptTag = (value: string): string | undefined => {
  const stripped = value.replace(PromptPrefixPattern, "").trim()
  return stripped === "" ? undefined : stripped
}

const parseJsonPayload = (raw: string, fallbackApp?: string): SharePart | undefined => {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isRecord(parsed)) return undefined

  let source: string | undefined
  let title: string | undefined
  let summary: string | undefined
  let url: string | undefined

  const meta = parsed.meta
  if (isRecord(meta)) {
    const detail = meta.detail_1
    if (isRecord(detail)) {
      source = cleanText(detail.title)
      title = cleanText(detail.desc)
      url = cleanHttpUrl(detail.qqdocurl ?? detail.url ?? detail.jumpUrl)
    }
    for (const [key, entry] of Object.entries(meta)) {
      if (key === "detail_1" || !isRecord(entry)) continue
      source ??= cleanText(entry.tag ?? entry.source ?? entry.appName)
      title ??= cleanText(entry.title)
      summary ??= cleanText(entry.desc ?? entry.summary, MaxSummaryChars)
      url ??= cleanHttpUrl(entry.jumpUrl ?? entry.qqdocurl ?? entry.musicUrl ?? entry.targetUrl ?? entry.url)
    }
  }

  const prompt = cleanText(parsed.prompt)
  if (title === undefined && prompt !== undefined) {
    const stripped = stripPromptTag(prompt)
    if (stripped !== undefined && stripped !== source) title = stripped
  }
  if (source === undefined && fallbackApp !== undefined && !BundleIdPattern.test(fallbackApp)) {
    source = cleanText(fallbackApp)
  }
  url ??= cleanHttpUrl(parsed.url ?? parsed.jumpUrl)

  return buildSharePart({ source, title, summary, url })
}

const parseXmlPayload = (raw: string): SharePart | undefined => {
  if (raw.length > 256 * 1024) return undefined
  let source: string | undefined
  let title: string | undefined
  let summary: string | undefined
  let url: string | undefined
  let brief: string | undefined
  const stack: string[] = []
  let currentText = ""

  const parser = new SaxesParser({ xmlns: false })
  parser.on("error", () => {})
  parser.on("opentag", (tag) => {
    const name = tag.name.toLowerCase()
    stack.push(name)
    currentText = ""
    if (name === "msg") {
      url ??= cleanHttpUrl(tag.attributes.url)
      source ??= cleanText(tag.attributes.sourceName)
      brief ??= cleanText(tag.attributes.brief)
    } else if (name === "item") {
      url ??= cleanHttpUrl(tag.attributes.url)
    } else if (name === "source") {
      source ??= cleanText(tag.attributes.name)
      url ??= cleanHttpUrl(tag.attributes.url)
    }
  })
  const appendText = (value: string) => {
    if (stack.length > 0 && currentText.length < MaxSummaryChars * 2) currentText += value
  }
  parser.on("text", appendText)
  parser.on("cdata", appendText)
  parser.on("closetag", () => {
    const name = stack.pop()
    if (name === "title") {
      title ??= cleanText(currentText)
    } else if (name === "summary" || name === "des") {
      summary ??= cleanText(currentText, MaxSummaryChars)
    }
    currentText = ""
  })
  parser.write(raw).close()

  if (title === undefined && brief !== undefined) {
    title = stripPromptTag(brief) ?? brief
  }
  return buildSharePart({ source, title, summary, url })
}

export const parseShareElement = (element: h): SharePart | undefined => {
  switch (element.type) {
    case "milky:light-app": {
      const payload = element.attrs.jsonPayload
      return typeof payload === "string"
        ? parseJsonPayload(payload, typeof element.attrs.appName === "string" ? element.attrs.appName : undefined)
        : undefined
    }
    case "json":
    case "onebot:json": {
      const payload = element.attrs.data
      return typeof payload === "string" ? parseJsonPayload(payload) : undefined
    }
    case "share":
    case "onebot:share":
      return buildSharePart({
        source: cleanText(element.attrs.source ?? element.attrs.site),
        title: cleanText(element.attrs.title),
        summary: cleanText(element.attrs.content ?? element.attrs.summary ?? element.attrs.desc, MaxSummaryChars),
        url: cleanHttpUrl(element.attrs.url ?? element.attrs.href),
      })
    case "xml":
    case "onebot:xml": {
      const payload = element.attrs.data
      return typeof payload === "string" ? parseXmlPayload(payload) : undefined
    }
    default:
      return undefined
  }
}
