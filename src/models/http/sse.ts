import type { SseEvent } from "./client"

export interface SseParseState {
  readonly buffer: string
  readonly eventType: string | undefined
  readonly dataLines: ReadonlyArray<string>
  readonly events: ReadonlyArray<SseEvent>
}

export const emptySseState: SseParseState = {
  buffer: "",
  eventType: undefined,
  dataLines: [],
  events: [],
}

const consumeLine = (
  state: Pick<SseParseState, "eventType" | "dataLines" | "events">,
  line: string,
): Pick<SseParseState, "eventType" | "dataLines" | "events"> => {
  if (line === "") {
    if (state.dataLines.length === 0) {
      return state.eventType === undefined ? state : { ...state, eventType: undefined }
    }
    const dispatched: SseEvent = {
      ...(state.eventType === undefined ? {} : { event: state.eventType }),
      data: state.dataLines.join("\n"),
    }
    return {
      eventType: undefined,
      dataLines: [],
      events: [...state.events, dispatched],
    }
  }
  if (line.startsWith(":")) return state
  const colon = line.indexOf(":")
  const field = colon === -1 ? line : line.slice(0, colon)
  const rawValue = colon === -1 ? "" : line.slice(colon + 1)
  const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue
  if (field === "event") {
    return { ...state, eventType: value }
  }
  if (field === "data") {
    return { ...state, dataLines: [...state.dataLines, value] }
  }
  return state
}

// 遵循 WHATWG Server-Sent Events 规范：跨块保留末尾半截行（含可能与下一块 \n 配对的末尾 \r），流结束时未以空行提交的半截事件按规范丢弃。
export const feedSseChunk = (state: SseParseState, chunk: string, done: boolean): SseParseState => {
  const combined = state.buffer + chunk
  if (combined === "") return state
  const holdTrailingCr = !done && combined.endsWith("\r")
  const scanLimit = holdTrailingCr ? combined.length - 1 : combined.length
  let cursor = 0
  let current: Pick<SseParseState, "eventType" | "dataLines" | "events"> = {
    eventType: state.eventType,
    dataLines: state.dataLines,
    events: state.events,
  }
  for (let i = 0; i < scanLimit; i++) {
    const code = combined.charCodeAt(i)
    if (code !== 10 && code !== 13) continue
    const line = combined.slice(cursor, i)
    if (code === 13 && i + 1 < scanLimit && combined.charCodeAt(i + 1) === 10) {
      i += 1
    }
    cursor = i + 1
    current = consumeLine(current, line)
  }
  return {
    buffer: done ? "" : combined.slice(cursor),
    eventType: done ? undefined : current.eventType,
    dataLines: done ? [] : current.dataLines,
    events: current.events,
  }
}
