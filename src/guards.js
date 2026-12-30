// Limit the check to completed, consecutive lookups at the end of this turn.
// Never close tools on a shell, wait, edit, parallel call or changed result.
const lookups = new Set(['read', 'list', 'glob', 'grep'])
// A document may have changed outside a context hook's visible excerpt.
const abbreviated = /\[Preview ends here\.|\[Identical matches shown in an earlier grep result|\[Lines \d+-\d+ are identical to the earlier read/

function repeatedLookup(messages) {
  const rounds = []
  for (let i = messages.length - 1; i > 0 && rounds.length < 6; i -= 2) {
    const result = messages[i]
    const request = messages[i - 1]
    if (result?.role !== 'tool' || typeof result.content !== 'string' || abbreviated.test(result.content) ||
        request?.role !== 'assistant' || request.tool_calls?.length !== 1) break
    const call = request.tool_calls[0]
    const fn = call?.function
    if (!call?.id || call.id !== result.tool_call_id || !lookups.has(fn?.name) ||
        typeof fn.arguments !== 'string') break
    rounds.push({ fn, result: result.content, request })
  }
  if (rounds.length < 2) return false

  const same = (a, b) => a.fn.name === b.fn.name && a.fn.arguments === b.fn.arguments &&
    a.result === b.result
  const [first, second, third] = rounds
  if (same(first, second)) {
    if (third && same(first, third)) return true
    // A long repeated plan plus the same evidence is enough after two rounds.
    for (const [key, min] of [['content', 80], ['reasoning_content', 256], ['reasoning', 256]]) {
      const normalize = text => typeof text === 'string' ? text.trim().replace(/\s+/g, ' ') : ''
      const text = normalize(first.request[key])
      if (text.length >= min && text === normalize(second.request[key])) return true
    }
  }
  for (const n of [2, 3]) {
    if (rounds.length >= 2 * n && rounds.slice(0, n).every((r, i) => same(r, rounds[i + n]))) {
      return true
    }
  }
  return false
}

async function getModel(id) {
  // The OpenCode catalog lacks Quench's architecture field. Use the same local
  // server as the provider and never forward a request or credentials elsewhere.
  if (id === '.' || id === '..') return
  try {
    const response = await fetch('http://127.0.0.1:8090/v1/models/' + encodeURIComponent(id), {
      redirect: 'error', signal: AbortSignal.timeout(2000)
    })
    if (response.ok) return await response.json()
  } catch {
    // Missing metadata must not block inference or introduce unsupported fields.
  }
}

async function applyReasoning(body, options) {
  const { model, chat_template_kwargs: template } = body
  if (typeof model !== 'string' || !model || body.reasoning_budget != null ||
      body.enable_thinking != null || template?.enable_thinking != null ||
      template?.reasoning_effort != null || body.reasoning != null || body.thinking != null) return false

  // Implicitly sending a model's default effort would erase the server's
  // launch profile. Only resolve a configured override or an explicit variant.
  const effort = body.reasoning_effort ?? options.efforts?.[model]
  if (typeof effort !== 'string' || !effort) return false
  const budget = options.budgets?.[model]?.[effort]
  const useBudget = effort !== 'none' && (budget === 'unlimited' ||
    (Number.isSafeInteger(budget) && budget >= 1 && budget <= 1048576))
  const useEffort = body.reasoning_effort == null
  if (!useBudget && !useEffort) return false

  const row = await getModel(model)
  const supported = row?.reasoning?.supported_efforts
  if (row?.id !== model || !Array.isArray(supported) || !supported.includes(effort)) return false

  if (useEffort) body.reasoning_effort = effort
  if (useBudget && row.quench?.architecture === 'qwen4') {
    body.reasoning_budget = budget
    return true
  }
  return useEffort
}

// The caller supplies a parsed copy of the outgoing Chat Completions request.
// Return true only when the caller needs to replace the wire body.
export async function applyGuards(body, options = {}) {
  let changed = false
  if (options.loopProtection !== false && Array.isArray(body.tools) && body.tools.length &&
      (body.tool_choice == null || body.tool_choice === 'auto') && !body.response_format &&
      Array.isArray(body.messages) && repeatedLookup(body.messages)) {
    body.tool_choice = 'none'
    body.messages = [...body.messages, { role: 'system', content:
      'The same lookups returned identical results repeatedly. Answer from the available evidence. ' +
      'State clearly which tasks remain unfinished and what is unverified.' }]
    changed = true
  }
  if (options.reasoning !== false && await applyReasoning(body, options)) changed = true
  return changed
}
