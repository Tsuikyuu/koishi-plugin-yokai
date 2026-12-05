import { Schema } from "effect"

const StreamToolCallDelta = Schema.Struct({
  index: Schema.Number,
  id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  type: Schema.optionalKey(Schema.NullOr(Schema.String)),
  function: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.NullOr(Schema.String)),
      arguments: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ),
})

export const CompletionChunk = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      index: Schema.optionalKey(Schema.Number),
      finish_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
      delta: Schema.Struct({
        role: Schema.optionalKey(Schema.NullOr(Schema.String)),
        content: Schema.optionalKey(Schema.NullOr(Schema.String)),
        reasoning_content: Schema.optionalKey(Schema.NullOr(Schema.String)),
        tool_calls: Schema.optionalKey(Schema.NullOr(Schema.Array(StreamToolCallDelta))),
        annotations: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.Unknown))),
        // 图片未通过供应商内容审核时返回拒答说明，正文会被剥离。
        refusal: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
  error: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
})

export const ToolCalls = Schema.NonEmptyArray(
  Schema.Struct({
    id: Schema.NonEmptyString,
    type: Schema.Literal("function"),
    function: Schema.Struct({ name: Schema.NonEmptyString, arguments: Schema.String }),
  }),
)

export const Continuation = Schema.Struct({
  api: Schema.Literal("chat-completions"),
  reasoning_content: Schema.String,
})
