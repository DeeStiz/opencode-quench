import test from 'node:test'
import assert from 'node:assert/strict'
import { applyGuards } from '../src/guards.js'

function query(...paths) {
  const messages = [{ role: 'user', content: 'Check these files' }]
  for (const [i, path] of paths.entries()) {
    const id = 'call_' + i
    messages.push({ role: 'assistant', tool_calls: [{ id, type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path }) } }] },
    { role: 'tool', tool_call_id: id, content: 'contents of ' + path })
  }
  return { model: 'test', messages, tools: [{ type: 'function', function: { name: 'read' } }] }
}

test('only the outbound request closes tools on identical read cycles', async () => {
  for (const paths of ['aaa', 'abab', 'abcabc']) {
    const body = query(...paths)
    const transcript = body.messages
    const original = structuredClone(transcript)
    body.tool_choice = 'auto'
    assert.equal(await applyGuards(body), true)
    assert.equal(body.tool_choice, 'none')
    assert.equal(body.reasoning_effort, undefined)
    assert.match(body.messages.at(-1).content, /unfinished/)
    assert.deepEqual(transcript, original)
    assert.equal(await applyGuards(body), false)
  }
})

test('repeated long plans require matching calls and evidence', async () => {
  for (const field of ['content', 'reasoning_content', 'reasoning']) {
    const body = query('a', 'a')
    body.messages[1][field] = 'Look here. '.repeat(30)
    body.messages[3][field] = 'Look\nhere. '.repeat(30)
    const changed = structuredClone(body)
    changed.messages.at(-1).content += ' changed'
    assert.equal(await applyGuards(changed), false)
    assert.equal(await applyGuards(body), true)
  }
})

test('matching context previews are not proof that full results are identical', async () => {
  for (const marker of [
    '[Preview ends here. Use read with offset and limit for omitted lines.]',
    '[Lines 41-109 are identical to the earlier read above.]',
    '[Identical matches shown in an earlier grep result above. Lines by file]'
  ]) {
    const body = query('a', 'a', 'a')
    for (const message of body.messages) if (message.role === 'tool') message.content += marker
    assert.equal(await applyGuards(body), false)
  }
})

test('leave explicit contracts, fresh input, progress and background tasks alone', async () => {
  const repeat = query('a', 'a', 'a')
  const checks = [
    query('a', 'a'), query('a', 'b', 'c'), query('a', 'a', 'a', 'b'),
    { ...repeat, tool_choice: 'required' }, { ...repeat, tool_choice: 'none' },
    { ...repeat, tool_choice: { type: 'function', function: { name: 'read' } } },
    { ...repeat, response_format: { type: 'json_object' } }, { ...repeat, tools: [] }
  ]
  for (const tool of ['shell', 'edit', 't3-code-0123456789abcdef_t3_background_wait']) {
    const body = structuredClone(repeat)
    for (const message of body.messages) {
      if (message.tool_calls) message.tool_calls[0].function.name = tool
    }
    checks.push(body)
  }
  for (const mutate of [
    m => m.splice(3, 0, { role: 'user', content: 'Check again' }),
    m => { m.at(-1).tool_call_id = 'wrong' },
    m => { m.at(-1).content = 'updated' },
    m => m.at(-2).tool_calls.push(m[1].tool_calls[0])
  ]) {
    const body = structuredClone(repeat)
    mutate(body.messages)
    checks.push(body)
  }
  for (const body of checks) {
    const original = structuredClone(body)
    assert.equal(await applyGuards(body), false)
    assert.deepEqual(body, original)
  }
  assert.equal(await applyGuards(repeat, { loopProtection: false }), false)
})

const row = {
  id: 'test', quench: { architecture: 'qwen4' },
  reasoning: { supported_efforts: ['xhigh', 'high', 'low', 'none'], default_effort: 'high' }
}
const options = { efforts: { test: 'low' }, budgets: { test: { low: 512, high: 'unlimited', none: 50 } } }

test('server profile and explicit controls are untouched without even a metadata request', async t => {
  const lookup = t.mock.method(globalThis, 'fetch', async () => Response.json(row))
  for (const controls of [{ reasoning_budget: 32 }, { enable_thinking: false },
    { chat_template_kwargs: { reasoning_effort: 'low' } }, { chat_template_kwargs: { enable_thinking: true } },
    { reasoning_effort: 'none' }, { reasoning_effort: 'xhigh' }]) {
    const body = { ...query(), ...controls }
    assert.equal(await applyGuards(body, options), false)
    assert.deepEqual(body, { ...query(), ...controls })
  }
  assert.equal(await applyGuards(query(), { budgets: options.budgets }), false)
  assert.equal(await applyGuards(query(), { ...options, reasoning: false }), false)
  assert.equal(lookup.mock.callCount(), 0)
})

test('validate model-specific defaults and budget against exact metadata', async t => {
  const lookup = t.mock.method(globalThis, 'fetch', async () => Response.json(row))
  const body = query()
  assert.equal(await applyGuards(body, options), true)
  assert.equal(body.reasoning_effort, 'low')
  assert.equal(body.reasoning_budget, 512)
  const [url, init] = lookup.mock.calls[0].arguments
  assert.equal(url, 'http://127.0.0.1:8090/v1/models/test')
  assert.equal(init.redirect, 'error')
  assert.ok(init.signal)
  assert.equal(await applyGuards(body, options), false)
  assert.equal(lookup.mock.callCount(), 1)

  const selected = { ...query(), reasoning_effort: 'high' }
  assert.equal(await applyGuards(selected, options), true)
  assert.equal(selected.reasoning_effort, 'high')
  assert.equal(selected.reasoning_budget, 'unlimited')
  for (const bad of [-1, 0, 1.2, 1048577, '512', 'invalid']) {
    assert.equal(await applyGuards({ ...query(), reasoning_effort: 'low' },
      { budgets: { test: { low: bad } } }), false)
  }
})

test('other architectures may choose supported efforts but never Qwen4 budgets', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    ...row, quench: { architecture: 'muse_glimmer' },
    reasoning: { supported_efforts: ['low', 'high'] }
  }))
  const other = query()
  assert.equal(await applyGuards(other, options), true)
  assert.deepEqual(other, { ...query(), reasoning_effort: 'low' })
  assert.equal(await applyGuards(query(), { efforts: { test: 'none' } }), false)
})

test('metadata miss, invalid response or unavailable server leaves body unchanged', async t => {
  const lookup = t.mock.method(globalThis, 'fetch')
  for (const fn of [async () => Response.json({ ...row, id: 'other' }),
    async () => new Response('bad JSON'), async () => new Response('', { status: 401 }),
    async () => { throw new Error('connection refused') }]) {
    lookup.mock.mockImplementation(fn)
    const body = query()
    assert.equal(await applyGuards(body, options), false)
    assert.deepEqual(body, query())
  }
})
