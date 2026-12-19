import assert from "node:assert/strict"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { Effect } from "effect"
import { CharacterCatalog } from "../src/characters/catalog"
import { CharacterCatalogLocal } from "../src/characters/file-catalog"
import { Config } from "../src/config/schema"
import { resolveConfig } from "../src/config/resolve"
import { DefaultAmbientProbeConfig } from "../src/dialogue/ambient/probe"

const config: Config = {
  version: 1,
  timezone: "Asia/Shanghai",
  models: { default: "gemini/gemini-test" },
  characters: { directory: "characters", presets: { default: "default.yml" } },
  roleplay: { character: "default" },
}

test("Koishi config auto-provisions built-in XiaoZhuiQiu default preset without overwriting user edits, and resolves files only beneath data/yokai", async () => {
  const root = await mkdtemp(join(tmpdir(), "yokai-config-"))
  try {
    const raw = Config({
      models: config.models,
    })
    assert.equal(raw.debug, false)
    assert.deepEqual(raw.characters.presets, { default: "default.yml" })
    assert.equal(Config.list?.[1]?.dict?.characters?.dict?.presets?.meta.role, "table")
    assert.equal(raw.roleplay.character, "default")
    assert.equal("database" in raw, false)
    assert.equal("presets" in raw, false)
    const reactive = new Proxy(raw, { ownKeys: () => [], has: () => false, getOwnPropertyDescriptor: () => undefined })
    const resolved = await Effect.runPromise(resolveConfig(reactive, root))
    assert.equal(resolved.debug, false)
    assert.equal(resolved.directory, join(root, "data/yokai/characters"))
    assert.equal(resolved.characterId, "default")
    assert.equal(resolved.webAccess, true)

    // 空目录首次解析时自动落盘内置「小追求」预设，且可通过目录服务完整校验加载
    const builtInPreset = await Effect.runPromise(
      Effect.flatMap(CharacterCatalog, (catalog) => catalog.get(resolved.characterId)).pipe(
        Effect.provide(CharacterCatalogLocal(resolved.directory, resolved.presets)),
      ),
    )
    assert.equal(builtInPreset.character.id, "default")
    assert.equal(builtInPreset.character.name, "小追求")

    // 用户编辑过 default.yml 后，再次解析配置不得覆盖已有内容
    const presetPath = join(root, "data/yokai/characters/default.yml")
    assert.match(await readFile(presetPath, "utf8"), /# 基本设定/)
    await writeFile(presetPath, "version: 1 # customized\n")
    await Effect.runPromise(resolveConfig(reactive, root))
    assert.equal(await readFile(presetPath, "utf8"), "version: 1 # customized\n")

    assert.deepEqual(resolved.triggers, {
      at: true,
      quote: true,
      nameContains: true,
      namePrefix: true,
    })
    assert.deepEqual(resolved.debounce, {
      debounceMs: 2000,
      maxDebounceMs: 8000,
    })
    assert.deepEqual(resolved.ambient, DefaultAmbientProbeConfig)
    const customProactive = {
      enabled: false,
      cooldownSeconds: 60,
      maxBackoffShift: 4,
      halfLifeSeconds: 30.5,
      activeWindowSeconds: 90.5,
      idleResetSeconds: 600.5,
      midpointHeat: 1.65,
      steepness: 4.3,
      maxProbability: 0.57,
      soloDelta: 0.02,
      duoDelta: 0.24,
      crowdDelta: 0.37,
      soloImageBonus: 0.18,
      groupImageBonus: 0.35,
      echoBonus: 0.57,
    }
    const customized = await Effect.runPromise(
      resolveConfig(
        Config({
          ...config,
          debug: true,
          roleplay: {
            character: "default",
            webAccess: false,
            triggerOnAt: true,
            triggerOnQuote: false,
            triggerOnName: false,
            triggerOnNamePrefix: true,
            debounceMs: 1500,
            maxDebounceMs: 6000,
            proactive: customProactive,
          },
        }),
        root,
      ),
    )
    assert.equal(customized.debug, true)
    assert.equal(customized.webAccess, false)
    assert.deepEqual(customized.triggers, {
      at: true,
      quote: false,
      nameContains: false,
      namePrefix: true,
    })
    assert.deepEqual(customized.debounce, {
      debounceMs: 1500,
      maxDebounceMs: 6000,
    })
    assert.deepEqual(customized.ambient, customProactive)
    for (const invalidProactive of [
      { cooldownSeconds: -1 },
      { cooldownSeconds: 1.5 },
      { maxBackoffShift: -1 },
      { maxBackoffShift: 17 },
      { maxBackoffShift: 1.5 },
      { halfLifeSeconds: 0 },
      { halfLifeSeconds: -5 },
      { activeWindowSeconds: 0 },
      { idleResetSeconds: -1 },
      { midpointHeat: 0 },
      { steepness: 0 },
      { maxProbability: 0 },
      { maxProbability: 1.01 },
      { soloDelta: -0.01 },
      { duoDelta: -0.01 },
      { crowdDelta: -0.01 },
      { soloImageBonus: -0.01 },
      { groupImageBonus: -0.01 },
      { echoBonus: -0.01 },
    ]) {
      assert.throws(() => Config({ ...config, roleplay: { character: "default", proactive: invalidProactive } }))
      assert.equal(
        (
          await Effect.runPromiseExit(
            resolveConfig({ ...config, roleplay: { character: "default", proactive: invalidProactive } }, root),
          )
        )._tag,
        "Failure",
      )
    }
    assert.equal(
      (
        await Effect.runPromiseExit(
          resolveConfig({ ...config, roleplay: { character: "default", debounceMs: 5000, maxDebounceMs: 1000 } }, root),
        )
      )._tag,
      "Failure",
    )
    for (const invalid of [
      { ...config, timezone: "Invalid/Zone" },
      { ...config, models: { default: "invalid-without-slash" } },
      { ...config, models: { default: "/missing-provider" } },
      { ...config, models: { default: "BadProvider/model" } },
      { ...config, roleplay: { character: "missing" } },
      { ...config, characters: { ...config.characters, directory: "../../escape" } },
      { ...config, characters: { ...config.characters, presets: { default: "../escape.yml" } } },
      { ...config, characters: { ...config.characters, presets: { custom: "missing.yml" } }, roleplay: { character: "custom" } },
    ]) {
      assert.equal((await Effect.runPromiseExit(resolveConfig(invalid, root)))._tag, "Failure")
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("Koishi config leaves models.default unselected and accepts any provider/model identifier", async () => {
  const root = await mkdtemp(join(tmpdir(), "yokai-config-unselected-"))
  try {
    const raw = Config({})
    assert.equal(raw.models.default, undefined)
    const resolved = await Effect.runPromise(resolveConfig(raw, root))
    assert.equal(resolved.characterId, "default")

    const customProvider = Config({
      models: { default: "custom_provider/models/v1-flash" },
    })
    const resolvedCustom = await Effect.runPromise(resolveConfig(customProvider, root))
    assert.equal(resolvedCustom.characterId, "default")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
