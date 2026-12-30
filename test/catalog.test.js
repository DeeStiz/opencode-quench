import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { catalogModels, syncCatalog } from '../src/catalog.js'

function row(id = 'Coder') {
  return {
    id, name: id, context_length: 131072, top_provider: { max_completion_tokens: 16384 },
    supported_parameters: ['max_tokens', 'reasoning', 'reasoning_effort', 'tools', 'temperature'],
    architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
    reasoning: { supported_efforts: ['high', 'low', 'none'], default_effort: 'high' }
  }
}

const fetchRows = (...data) => async () => Response.json({ data })
async function file(t) {
  const dir = await mkdtemp(fileURLToPath(new URL('.run-catalog-', import.meta.url)))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return join(dir, 'opencode.json')
}

test('models expose the real input reserve and only advertised reasoning choices', () => {
  const plain = { ...row('Plain'), reasoning: undefined, supported_parameters: ['max_tokens'] }
  const fixed = { ...row('Fixed'), supported_parameters: ['max_tokens', 'reasoning'],
    reasoning: { mandatory: true, supported_efforts: [] } }
  const { Coder, Plain, Fixed } = catalogModels([row(), plain, fixed])
  assert.equal(Coder.name, '128K · Coder')
  assert.deepEqual(Coder.limit, { context: 131072, input: 114688, output: 16384 })
  assert.deepEqual(Coder.capabilities.input, ['text', 'image'])
  assert.equal(Coder.capabilities.tools, true)
  assert.equal(Coder.capabilities.reasoning.toggle, true)
  assert.deepEqual(Coder.variants, ['high', 'low', 'none'].map(id => ({ id, body: { reasoning_effort: id } })))
  assert.equal(Coder.body, undefined)
  assert.equal(Plain.capabilities.reasoning.supported, false)
  assert.equal(Plain.capabilities.tools, false)
  assert.deepEqual(Fixed.capabilities.reasoning, { supported: true, toggle: false, effort: [] })
  assert.deepEqual(Fixed.variants, [])
})

test('invalid models cannot replace a valid catalog', () => {
  for (const data of [
    [], [null], [row(), row()], [row('__proto__')], [{ ...row(), context_length: 16384 }],
    [{ ...row(), architecture: {} }], [{ ...row(), supported_parameters: [] }],
    [{ ...row(), reasoning: { supported_efforts: ['high', 'high'] } }],
    [{ ...row(), reasoning: { supported_efforts: ['low'], default_effort: 'high' } }]
  ]) assert.throws(() => catalogModels(data), /Quench/)
})

test('first sync creates a private provider and a repeat leaves it unchanged', async t => {
  const path = join(await file(t), 'opencode.json')
  const fetch = async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:8090/v1/opencode/models')
    assert.equal(options.redirect, 'error')
    assert.deepEqual(options.headers, {})
    return Response.json({ data: [row()] })
  }
  assert.equal((await syncCatalog(path, { fetch })).changed, true)
  const { model, providers } = JSON.parse(await readFile(path))
  assert.equal(model, 'quench/Coder')
  assert.equal(providers.quench.settings.baseURL, 'http://127.0.0.1:8090/v1')
  assert.equal(providers.quench.compatibility.reasoningField, 'reasoning_content')
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
  assert.equal((await syncCatalog(path, { fetch })).changed, false)
  const { models } = await syncCatalog(path, { fetch, contextLabel: false })
  assert.equal(models.Coder.name, 'Coder')
})

test('refresh replaces only generated models and respects custom defaults and credentials', async t => {
  const path = await file(t)
  const live = { ...row('Live'), name: 'A separate title' }
  const models = catalogModels([row('Removed'), row('Custom'), live])
  models.Custom.name = 'My custom entry'
  models.Manual = { name: 'Configured locally' }
  const settings = { apiKey: 'fixture-key', timeout: false }
  const original = { model: 'other/model', theme: 'dark', providers: {
    other: { name: 'Keep' }, quench: { settings, models, discovery: { format: 'openrouter', path: '/v1/opencode/models' } }
  } }
  await writeFile(path, JSON.stringify(original))
  const { count } = await syncCatalog(path, { fetch: async (_, options) => {
    assert.equal(options.headers.Authorization, 'Bearer fixture-key')
    return Response.json({ data: [row('Custom'), { ...live, context_length: 65536 }] })
  } })
  assert.equal(count, 2)
  const updated = JSON.parse(await readFile(path))
  const { quench } = updated.providers
  assert.equal(quench.settings.apiKey, settings.apiKey)
  assert.equal(quench.settings.timeout, false)
  assert.equal(quench.discovery, undefined)
  assert.equal(quench.models.Removed, undefined)
  assert.equal(quench.models.Live.limit.context, 65536)
  assert.equal(quench.models.Live.name, '64K · A separate title')
  assert.deepEqual(quench.models.Custom, models.Custom)
  assert.deepEqual(quench.models.Manual, models.Manual)
  assert.equal(updated.model, original.model)
  assert.equal(updated.theme, original.theme)
  assert.deepEqual(updated.providers.other, original.providers.other)
})

test('catalog errors, alternate endpoints, links and conflicting edits leave the file intact', async t => {
  const path = await file(t)
  const remote = JSON.stringify({ providers: { quench: { settings: { baseURL: 'https://example.com/v1' } } } })
  await writeFile(path, remote)
  await assert.rejects(syncCatalog(path, { fetch: assert.fail }), /different Quench endpoint/)
  assert.equal(await readFile(path, 'utf8'), remote)
  const custom = JSON.stringify({ providers: { quench: { discovery: { format: 'custom' } } } })
  await writeFile(path, custom)
  await assert.rejects(syncCatalog(path, { fetch: assert.fail }), /custom Quench discovery/)
  assert.equal(await readFile(path, 'utf8'), custom)
  if (process.platform !== 'win32') {
    await symlink(path, path + '.link')
    await assert.rejects(syncCatalog(path + '.link', { fetch: assert.fail }), /regular/)
  }
  await writeFile(path, '{}')
  for (const fetch of [fetchRows(), async () => new Response(null, { status: 401 })]) {
    await assert.rejects(syncCatalog(path, { fetch }), /Quench/)
    assert.equal(await readFile(path, 'utf8'), '{}')
  }
  await assert.rejects(syncCatalog(path, { fetch: async () => {
    await writeFile(path, remote)
    return Response.json({ data: [row()] })
  } }), /changed during discovery/)
  assert.equal(await readFile(path, 'utf8'), remote)
  assert.deepEqual((await readdir(join(path, '..'))).filter(name => !name.endsWith('.link')), ['opencode.json'])
})

test('sync follows a renamed and then retired catalog entry while preserving local edits', async t => {
  for (const contextLabel of [true, false]) {
    const path = await file(t)
    const original = { ...row('Coder'), name: 'Old display name', context_length: 32768 }
    const renamed = { ...row('Coder'), name: 'New display name', context_length: 65536,
      reasoning: { supported_efforts: ['low'], default_effort: 'low' } }
    const custom = { ...original, id: 'Pinned' }
    const sync = (...rows) => syncCatalog(path, { contextLabel, fetch: fetchRows(...rows) })
    await sync(original, custom)
    const config = JSON.parse(await readFile(path))
    const pinned = config.providers.quench.models.Pinned
    pinned.name = contextLabel ? '32K · Pinned' : 'Pinned'
    await writeFile(path, JSON.stringify(config))
    const updated = await sync(renamed, { ...renamed, id: 'Pinned' })
    assert.deepEqual(updated.models.Coder, catalogModels([renamed], { contextLabel }).Coder)
    assert.deepEqual(updated.models.Pinned, pinned)
    assert.equal((await sync(renamed, { ...renamed, id: 'Pinned' })).changed, false)
    const removed = await sync(row('Survivor'))
    assert.equal(removed.models.Coder, undefined)
    assert.deepEqual(removed.models.Pinned, pinned)
    assert.equal(JSON.parse(await readFile(path)).model, 'quench/Survivor')
  }
})

test('managed entries exclude user data, preserve manual defaults and reject concurrent state edits', async t => {
  const path = await file(t)
  const statePath = path + '.quench-managed.json'
  await syncCatalog(path, { fetch: fetchRows(row('First'), row('Second')) })
  const config = JSON.parse(await readFile(path))
  config.model = 'other/selected'
  config.providers.quench.settings.apiKey = 'test-credential'
  config.providers.quench.models.Second.body = { hint: 'private' }
  await writeFile(path, JSON.stringify(config))
  await syncCatalog(path, { fetch: fetchRows(row('New')) })
  const current = await readFile(path, 'utf8')
  const state = JSON.parse(await readFile(statePath))
  assert.deepEqual(state, { version: 1, models: { ...catalogModels([row('New')]) } })
  if (process.platform !== 'win32') assert.equal((await stat(statePath)).mode & 0o777, 0o600)
  assert.equal(JSON.parse(current).model, 'other/selected')
  assert.deepEqual(JSON.parse(current).providers.quench.models.Second, config.providers.quench.models.Second)
  await assert.rejects(syncCatalog(path, { fetch: async () => {
    await writeFile(statePath, '{}')
    return Response.json({ data: [row('Different')] })
  } }), /changed during discovery/)
  assert.equal(await readFile(path, 'utf8'), current)
  assert.equal(await readFile(statePath, 'utf8'), '{}')
  await assert.rejects(syncCatalog(path, { fetch: assert.fail }), /management record/)
})
