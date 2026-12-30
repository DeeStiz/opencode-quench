import { randomUUID } from 'node:crypto'
import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const baseURL = 'http://127.0.0.1:8090/v1'
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const list = value => Array.isArray(value) && value.every(s => typeof s === 'string' && s.length > 0)
const unique = items => list(items) && new Set(items).size === items.length

function model(name, contextLabel, { context, output }, { tools, temperature, input, reasoning }) {
  const size = context % 1024 ? String(context) : context / 1024 + 'K'
  const efforts = reasoning.effort
  return {
    name: contextLabel ? size + ' · ' + name : name,
    capabilities: {
      tools, temperature, input, output: ['text'],
      reasoning: { supported: reasoning.supported, toggle: efforts.includes('none'), effort: efforts }
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context, input: context - output, output },
    // Selecting a variant is an explicit override. Without one, let Quench
    // apply the entire server profile, including any numeric token budget.
    variants: efforts.map(id => ({ id, body: { reasoning_effort: id } }))
  }
}

export function catalogModels(data, { contextLabel = true } = {}) {
  if (!Array.isArray(data) || !data.length) throw Error('Empty Quench catalog')
  const models = Object.create(null)
  for (const [index, entry] of data.entries()) {
    const { id, name = id, context_length: context, supported_parameters: params, reasoning } = entry ?? {}
    const output = entry?.top_provider?.max_completion_tokens
    const input = entry?.architecture?.input_modalities
    const efforts = reasoning?.supported_efforts ?? []
    if (typeof id !== 'string' || !id.trim() || ['__proto__', 'constructor', 'prototype'].includes(id) ||
        Object.hasOwn(models, id) || typeof name !== 'string' || !name.trim() ||
        !Number.isSafeInteger(context) || !Number.isSafeInteger(output) || output <= 0 || output >= context ||
        !unique(input) || !input.includes('text') || !input.every(kind => ['text', 'image', 'audio', 'video'].includes(kind)) ||
        !list(params) || !unique(efforts) || !efforts.every(e => /^[a-z][a-z0-9_-]*$/.test(e)) ||
        (params.includes('reasoning') && !Array.isArray(reasoning?.supported_efforts)) ||
        (efforts.length && !(params.includes('reasoning') && params.includes('reasoning_effort'))) ||
        (reasoning?.default_effort != null && !efforts.includes(reasoning.default_effort)) ||
        (reasoning?.mandatory && efforts.includes('none'))) {
      throw Error('Invalid Quench model at index ' + index)
    }
    models[id] = model(name, contextLabel, { context, output }, {
      tools: params.includes('tools'), temperature: params.includes('temperature'), input,
      reasoning: { supported: params.includes('reasoning'), effort: efforts }
    })
  }
  return models
}

// Only used on first import of a profile without a management record.
function legacyGenerated(id, name, entry) {
  if (!isObject(entry?.limit) || !list(entry.capabilities?.reasoning?.effort)) return false
  return [id, name ?? id].some(title => [true, false].some(label =>
    isDeepStrictEqual(entry, model(title, label, entry.limit, entry.capabilities))))
}

async function readConfig(path) {
  try {
    if (!(await lstat(path)).isFile()) throw Error('Expected a regular OpenCode configuration file')
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return null
  }
}

async function stage(path, value) {
  const temp = path + '.' + randomUUID()
  const handle = await open(temp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(value, null, 2) + '\n')
    } finally {
      await handle.close()
    }
    return temp
  } catch (error) {
    await unlink(temp)
    throw error
  }
}

export async function syncCatalog(path, { contextLabel = true, fetch = globalThis.fetch, apiKey } = {}) {
  const previous = await readConfig(path)
  const statePath = path + '.quench-managed.json'
  const stateText = await readConfig(statePath)
  const state = stateText === null ? null : JSON.parse(stateText)
  if (stateText !== null && (state?.version !== 1 || !isObject(state.models))) {
    throw Error('Invalid Quench catalog management record')
  }
  const config = JSON.parse(previous ?? '{}')
  if (!isObject(config)) throw Error('Expected an OpenCode configuration object')
  const { providers = {} } = config
  const { quench = {} } = providers ?? {}
  const { settings = {}, compatibility = {}, models: existing = {} } = quench ?? {}
  if (![providers, quench, settings, compatibility, existing].every(isObject)) {
    throw Error('Invalid OpenCode provider configuration')
  }
  if (settings.baseURL !== undefined && ![baseURL, baseURL + '/'].includes(settings.baseURL)) {
    throw Error('Refusing to replace a different Quench endpoint')
  }
  if (quench.discovery !== undefined && (quench.discovery?.format !== 'openrouter' ||
      quench.discovery?.path !== '/v1/opencode/models' || Object.keys(quench.discovery).length !== 2)) {
    throw Error('Refusing to replace custom Quench discovery settings')
  }

  const key = apiKey ?? settings.apiKey
  const headers = typeof key === 'string' && key && key !== 'unused' && !key.startsWith('{')
    ? { Authorization: 'Bearer ' + key } : {}
  const response = await fetch(baseURL + '/opencode/models', {
    headers, redirect: 'error', signal: AbortSignal.timeout(60000)
  })
  if (!response.ok) throw Error('Quench returned HTTP ' + response.status)
  const { data } = await response.json()
  const models = catalogModels(data, { contextLabel })
  const count = data.length
  // Store only freshly generated entries. Never copy existing profile fields,
  // credentials or customized models into the management record.
  const managed = { version: 1, models: { ...models } }
  const first = 'quench/' + data[0].id
  const names = new Map(data.map(entry => [entry.id, entry.name]))
  for (const [id, entry] of Object.entries(existing)) {
    const owned = state === null ? legacyGenerated(id, names.get(id), entry)
      : Object.hasOwn(state.models, id) && isDeepStrictEqual(state.models[id], entry)
    if (!owned) {
      models[id] = entry
      delete managed.models[id]
    }
  }

  const provider = {
    name: 'Quench', package: '@opencode/ai/providers/openai-compatible',
    ...quench,
    settings: { baseURL, apiKey: 'unused', ...settings },
    compatibility: {
      reasoningField: 'reasoning_content', streamUsage: true,
      maxTokensField: 'max_completion_tokens', ...compatibility
    },
    models: { ...models }
  }
  delete provider.discovery
  config.providers = { ...providers, quench: provider }
  const originalDefault = config.model
  if (previous === null) {
    managed.defaultModel = config.model = first
  } else if (typeof state?.defaultModel === 'string' && state.defaultModel === config.model) {
    if (!Object.hasOwn(models, config.model.slice('quench/'.length))) config.model = first
    managed.defaultModel = config.model
  }
  const changed = originalDefault !== config.model || !isDeepStrictEqual(quench, provider)
  const recordChanged = !isDeepStrictEqual(state, managed)
  if (!changed && !recordChanged) return { count, changed, models }

  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  // Prepare both files before replacing either. A failed discovery or a
  // concurrent edit must never mark an unsaved catalog as managed.
  let configTemp, stateTemp
  try {
    if (changed) configTemp = await stage(path, config)
    if (recordChanged) stateTemp = await stage(statePath, managed)
    if (await readConfig(statePath) !== stateText || await readConfig(path) !== previous) {
      throw Error('OpenCode configuration changed during discovery')
    }
    if (configTemp) await rename(configTemp, path)
    if (stateTemp) await rename(stateTemp, statePath)
  } finally {
    if (configTemp) await unlink(configTemp).catch(() => {})
    if (stateTemp) await unlink(stateTemp).catch(() => {})
  }
  return { count, changed, models }
}
