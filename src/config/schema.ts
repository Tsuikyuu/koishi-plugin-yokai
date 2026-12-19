import { Schema } from "koishi"
import { DefaultCharacterFilename, DefaultCharacterId } from "../characters/default-preset"
import { DefaultAmbientProbeConfig } from "../dialogue/ambient/probe"
import type { Config as PluginConfig } from "./config"

export type Config = PluginConfig

// 控制台通过该名字取用运行时由模型扩展插件提供的模型列表。
export const ModelSchemaName = "yokai-model"

export const Config: Schema<any, Config> = Schema.intersect([
  Schema.object({
    version: Schema.const(1).default(1).hidden(),
    debug: Schema.boolean()
      .default(false)
      .description("启用调试模式：输出调试日志，并将每次模型调用记录保存到 data/yokai/logs"),
    timezone: Schema.string().default("Asia/Shanghai").description("角色日程和新建定时任务的 IANA 时区"),
    models: Schema.object({
      default: Schema.dynamic(ModelSchemaName)
        .description("当前模型，格式为 provider/model；启用模型扩展插件（如 yokai-gemini）后自动获取可选列表"),
    }).description("模型"),
  }),
  Schema.object({
    characters: Schema.object({
      directory: Schema.string()
        .default("characters")
        .description("角色文件目录，相对于 Koishi 的 data/yokai；必须位于该目录内"),
      presets: Schema.dict(
        Schema.string().min(1).description("YAML 文件相对路径"),
        Schema.string().min(1).description("角色 ID"),
      )
        .role("table")
        .default({ [DefaultCharacterId]: DefaultCharacterFilename })
        .description("角色 ID 到 YAML 文件相对路径的映射；预设正文保存在文件中"),
    }),
    roleplay: Schema.object({
      character: Schema.string().default(DefaultCharacterId).description("新频道绑定的默认角色 ID"),
      routineEnabled: Schema.boolean()
        .default(true)
        .description("启用角色日程：首次对话时生成日常时间表，并在对话中拼装日程上下文和提供日程调整动作"),
      webAccess: Schema.boolean()
        .default(true)
        .description("启用模型原生联网搜索与网页读取；使用不支持原厂内置联网工具的第三方兼容中转站时请关闭"),
      triggerOnAt: Schema.boolean()
        .default(true)
        .description("群聊中 @ 机器人时触发生成"),
      triggerOnQuote: Schema.boolean()
        .default(true)
        .description("群聊中引用机器人消息时触发生成"),
      triggerOnName: Schema.boolean()
        .default(true)
        .description("群聊消息中包含角色名称或别名时触发生成"),
      triggerOnNamePrefix: Schema.boolean()
        .default(true)
        .description("群聊消息以角色名称或别名开头时触发生成"),
      debounceMs: Schema.natural()
        .default(2000)
        .description("被提及或对话跟进时等待目标群友把话说完的防抖时间（毫秒），0 表示关闭防抖"),
      maxDebounceMs: Schema.natural()
        .default(8000)
        .description("单轮防抖合并的最长等待时间（毫秒）"),
      proactive: Schema.object({
        enabled: Schema.boolean()
          .default(DefaultAmbientProbeConfig.enabled)
          .description("启用群聊潜水主动探头：当群内多人互动升温、斗图或复读起哄时，按非线性激活概率顺手旁听并自主决定是否插话"),
        cooldownSeconds: Schema.natural()
          .default(DefaultAmbientProbeConfig.cooldownSeconds)
          .description("基础冷却时间（秒）；显式对话或探头后进入冷却，冷却期内不累积热度"),
        maxBackoffShift: Schema.natural()
          .max(16)
          .default(DefaultAmbientProbeConfig.maxBackoffShift)
          .description("连续探头沉默时的指数退避最大翻倍阶数（实际冷却 = 基础冷却 × 2^min(连续沉默次数, 该值)）"),
        halfLifeSeconds: Schema.number()
          .min(0.1)
          .step(0.1)
          .default(DefaultAmbientProbeConfig.halfLifeSeconds)
          .description("热度指数衰减半衰期（秒）；每隔该时长历史余温衰减一半"),
        activeWindowSeconds: Schema.number()
          .min(0.1)
          .step(0.1)
          .default(DefaultAmbientProbeConfig.activeWindowSeconds)
          .description("统计当前活跃发言人数的滑动时间窗口（秒）"),
        idleResetSeconds: Schema.number()
          .min(0)
          .step(0.1)
          .default(DefaultAmbientProbeConfig.idleResetSeconds)
          .description("群内静默超过该时长（秒）后自动清零连续探头沉默计数"),
        midpointHeat: Schema.number()
          .min(0.01)
          .step(0.01)
          .default(DefaultAmbientProbeConfig.midpointHeat)
          .description("非线性激活的半激活热度（h50）：热度达到该值时单条触发概率等于 maxProbability 的一半"),
        steepness: Schema.number()
          .min(0.1)
          .step(0.1)
          .default(DefaultAmbientProbeConfig.steepness)
          .description("非线性激活陡峭指数（k）：大于 1 时呈 S 型曲线，值越大对零星冷清发言抑制越强、热闹爆发时爬升越陡"),
        maxProbability: Schema.number()
          .min(0.01)
          .max(1)
          .step(0.01)
          .default(DefaultAmbientProbeConfig.maxProbability)
          .description("单条旁听消息触发探头的概率上限（大于 0 且不超过 1）"),
        soloDelta: Schema.number()
          .min(0)
          .step(0.01)
          .default(DefaultAmbientProbeConfig.soloDelta)
          .description("单人连续发言或窗口内仅 1 人活跃时的基础热度增量"),
        duoDelta: Schema.number()
          .min(0)
          .step(0.01)
          .default(DefaultAmbientProbeConfig.duoDelta)
          .description("切换发言人且窗口内有 2 名活跃群友时的基础热度增量"),
        crowdDelta: Schema.number()
          .min(0)
          .step(0.01)
          .default(DefaultAmbientProbeConfig.crowdDelta)
          .description("切换发言人且窗口内有 3 名及以上活跃群友时的基础热度增量"),
        soloImageBonus: Schema.number()
          .min(0)
          .step(0.01)
          .default(DefaultAmbientProbeConfig.soloImageBonus)
          .description("窗口内仅 1 人活跃时发送图片的附加热度增量"),
        groupImageBonus: Schema.number()
          .min(0)
          .step(0.01)
          .default(DefaultAmbientProbeConfig.groupImageBonus)
          .description("窗口内至少 2 人活跃时发送图片的附加热度增量"),
        echoBonus: Schema.number()
          .min(0)
          .step(0.01)
          .default(DefaultAmbientProbeConfig.echoBonus)
          .description("切换发言人且复读上一条文本或同图接龙时的附加热度增量"),
      }).description("群聊主动探头"),
    }),
  }).description("角色文件"),
])
