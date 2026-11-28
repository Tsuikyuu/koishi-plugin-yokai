import type { DeepSeekConfig } from "./config"
import { ModelGatewayChatCompletions } from "../chat-completions/gateway"
import { DefaultBaseUrl } from "../provider"
import type { ModelCapabilities } from "../gateway"

const DeepSeekWebTools = [
  { type: "deepseek_web_search", name: "deepseek_web_search" },
  { type: "deepseek_read_url", name: "deepseek_read_url" },
] as const

export const ModelGatewayDeepSeek = (config: DeepSeekConfig, capabilities?: ModelCapabilities) =>
  ModelGatewayChatCompletions(
    { ...config, baseUrl: config.baseUrl ?? DefaultBaseUrl.deepseek, webTools: DeepSeekWebTools },
    capabilities,
  )
