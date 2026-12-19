import { Service, type Context } from "koishi"
import type { CharacterId } from "../characters/character"
import type { CharacterPreset } from "../characters/preset"
import type {
  ChannelEventInput,
  ExtensionAction,
  ExtensionContextProvider,
  ExtensionDispose,
  ExtensionElement,
  ExtensionEventDeclaration,
  ExtensionScope,
  ExtensionTool,
  ExternalTriggerInput,
  TurnCommittedListener,
  YokaiService,
} from "../extensions/extension"
import type { ExtensionRegistry } from "../extensions/registry"
import type { ModelInput, ModelOutput } from "../models/model"
import type { ModelProvider } from "../models/provider"
import type { ModelRegistry } from "../models/registry"

export interface YokaiServiceHandlers {
  readonly registry: ExtensionRegistry["Service"]
  readonly models: ModelRegistry["Service"]
  readonly emitEvent: (event: ChannelEventInput) => Promise<boolean>
  readonly submitTrigger: (trigger: ExternalTriggerInput) => Promise<boolean>
  readonly getCharacterPreset: (characterId: CharacterId) => Promise<CharacterPreset>
  readonly generateWithCharacter: (characterId: CharacterId, input: ModelInput) => Promise<ModelOutput>
}

export class YokaiKoishiService extends Service<YokaiServiceHandlers> implements YokaiService {
  // Cordis 通过 Proxy 代理服务实例，不能使用 JS #private 字段/方法。
  private readonly handlers: YokaiServiceHandlers

  constructor(ctx: Context, handlers: YokaiServiceHandlers) {
    super(ctx, "yokai", true)
    this.handlers = handlers
  }

  private bindCallerDispose(dispose: ExtensionDispose): ExtensionDispose {
    let active = true
    const cleanup: ExtensionDispose = () => {
      if (!active) return
      active = false
      dispose()
    }
    const detach = this.ctx.on("dispose", cleanup)
    return () => {
      detach()
      cleanup()
    }
  }

  registerTools(tools: ReadonlyArray<ExtensionTool>, scope?: ExtensionScope): ExtensionDispose {
    return this.bindCallerDispose(this.handlers.registry.registerTools(tools, scope))
  }

  registerActions(actions: ReadonlyArray<ExtensionAction>, scope?: ExtensionScope): ExtensionDispose {
    return this.bindCallerDispose(this.handlers.registry.registerActions(actions, scope))
  }

  registerEvents(events: ReadonlyArray<ExtensionEventDeclaration>, scope?: ExtensionScope): ExtensionDispose {
    return this.bindCallerDispose(this.handlers.registry.registerEvents(events, scope))
  }

  registerElements(elements: ReadonlyArray<ExtensionElement>, scope?: ExtensionScope): ExtensionDispose {
    return this.bindCallerDispose(this.handlers.registry.registerElements(elements, scope))
  }

  registerContext(provider: ExtensionContextProvider, scope?: ExtensionScope): ExtensionDispose {
    return this.bindCallerDispose(this.handlers.registry.registerContext(provider, scope))
  }

  registerModelProvider(provider: ModelProvider): ExtensionDispose {
    return this.bindCallerDispose(this.handlers.models.registerProvider(provider))
  }

  onTurnCommitted(listener: TurnCommittedListener): ExtensionDispose {
    return this.bindCallerDispose(this.handlers.registry.onTurnCommitted(listener))
  }

  emitEvent(event: ChannelEventInput): Promise<boolean> {
    return this.handlers.emitEvent(event)
  }

  submitTrigger(trigger: ExternalTriggerInput): Promise<boolean> {
    return this.handlers.submitTrigger(trigger)
  }

  getCharacterPreset(characterId: CharacterId): Promise<CharacterPreset> {
    return this.handlers.getCharacterPreset(characterId)
  }

  generateWithCharacter(characterId: CharacterId, input: ModelInput): Promise<ModelOutput> {
    return this.handlers.generateWithCharacter(characterId, input)
  }
}
