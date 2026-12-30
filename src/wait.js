// OpenCode 2 plugin for T3's isolated Quench provider. No external dependencies.
const WAIT = /^t3-code-[a-f0-9]{16}_t3_background_wait$/
const MAX_IDS = 20
const MAX_AGE = 120000

// Recognize common finite checks. Leave unknown commands to the agent.
// Neither commands nor output supply the ID or arguments to the wait tool.
function isCheck(command) {
  if (typeof command !== 'string') return false
  const line = command.trim()
  // Deliberately conservative. A build followed by a service is still a service.
  if (/(?:^|[\s;&|/:'"])(?:serve[r]?|watch(?:man)?|dev|preview|start|monitor|daemon|login|signin|auth|listen|nohup|vite|uvicorn|tunnel|follow|tail\s+-[a-zA-Z]*[fF]|--watch[\w-]*|--serve|--daemon)(?:$|[=\s;&|:'"])/i.test(line)) return false
  if (/(?:^|[-_:])(?:dev|watch|serve|server|daemon|monitor)(?:[_.:\s-]|$)/i.test(line)) return false
  if (/\b(?:gh\s+pr|codex-pr-review)\b|\s&\s*$/.test(line)) return false

  // Skip a leading directory change and simple environment assignments.
  const cmd = line.replace(/^cd\s+[^;&|\n]+\s*&&\s*/, '')
    .replace(/^(?:(?:env|time|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;|&]+))\s+)*/, '')
  const [bin, ...args] = cmd.split(/[\s;|&]+/)
  const exe = bin.split('/').pop()
  if (['make','gmake','ninja','xcodebuild','pytest','ctest','gradle','gradlew',
       'mvn','mvnw','build-check','swiftlint','eslint','tsc'].includes(exe)) return true
  if (['cargo','swift','go','zig','quench-build'].includes(exe))
    return ['test','check','build','make','clippy','bench','vet'].includes(args[0])
  if (['npm','pnpm','yarn','bun'].includes(exe))
    return /^(test|check|build|lint|typecheck|validate)(:|$)/.test(args[args[0]==='run' ? 1 : 0])
  if (exe === 'node' && args[0] === '--test') return true
  if (exe === 'cmake' && args[0] === '--build') return true
  if (/^python[\d.]*$/.test(exe) && args[0] === '-m') return ['unittest','pytest'].includes(args[1])
  const script = /^(?:(?:ba|z)?sh|python[\d.]*|node)$/.test(exe) ? args[0]?.split('/').pop() : exe
  return /^(?:check|test|build|verify|validate|run[-_]tests)(?:[-_][\w.-]+)?\.(?:sh|py|mjs|js)$/.test(script)
}

function instructions(name) {
  return 'T3 Code background work. When a shell moves to the background and you need its result, make sure ' +
    name + ' confirms the exact shell ID in taskIds before ending your turn. ' +
    'The local Quench plugin automatically requests this for common builds and tests. Check its result, avoid duplicates, and register other required jobs yourself. ' +
    'Use the shell ID, never a PID. Leave dev servers, detached services and PR watches alone. ' +
    'Do not poll. On the completion notice, check the actual exit status and output, then continue the task. A timeout is not a pass.'
}

// OpenCode must publish shell success before T3 can resolve its ID. Schedule
// just the wait tool on the next primary step, through normal tool dispatch.
// This is a local plugin step. No model request or generated text is needed.
function waitStep(model, name, ids) {
  const id = crypto.randomUUID().replaceAll('-', '')
  const call = {index:0, id:'call_t3wait_oq_' + id.slice(0,17), type:'function',
    function:{name, arguments:JSON.stringify({taskIds:ids})}}
  const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({
    id:'local-t3-wait-' + id, object:'chat.completion.chunk', created:Math.floor(Date.now()/1000),
    model, choices:[{index:0, delta, finish_reason}]
  }) + '\n\n'
  return new Response(chunk({role:'assistant', tool_calls:[call]}, null) +
    chunk({}, 'tool_calls') + 'data: [DONE]\n\n', {headers:{'content-type':'text/event-stream'}})
}

export async function setupWait(ctx) {
  const sessions = new Map()
  const scope = {providerID:'quench'}
  // T3 gives each connection a different namespace. OpenCode filters
  // the resulting catalog per session, including its permission rules.
  await ctx.tool.transform(editor => {
    for (const {id} of editor.list()) {
      if (WAIT.test(id)) editor.update(id, tool => {
        tool.options = {...tool.options, codemode:false}
      })
    }
  })
  await ctx.session.hook('context', event => {
    const {sessionID, tools = {}} = event
    const names = Object.keys(tools).filter(name => WAIT.test(name))
    if (event.model.providerID !== 'quench' || names.length !== 1 || !tools.shell) {
      sessions.delete(sessionID)
      return
    }
    const name = names[0]
    event.system.push({type:'text', text:instructions(name)})
    if (sessions.get(sessionID)?.name === name) return
    if (sessions.size >= 128) sessions.delete(sessions.keys().next().value)
    sessions.set(sessionID, {name, pending:new Map()})
  }, scope)
  await ctx.tool.hook('execute.after', event => {
    const state = sessions.get(event.sessionID)
    if (!state || event.status !== 'completed') return
    if (event.tool === state.name) {
      for (const [key, job] of state.pending)
        if (Array.isArray(event.input?.taskIds) && event.input.taskIds.includes(job.id)) state.pending.delete(key)
      return
    }
    if (!event.id || event.tool !== 'shell' || event.codemode || !isCheck(event.input?.command)) return
    const meta = event.result?.metadata
    if (meta?.status !== 'running' || meta.exit != null || meta.signal != null || meta.timeout ||
        typeof meta.shellID !== 'string' || !/^sh_[A-Za-z0-9_-]{1,100}$/.test(meta.shellID)) return
    if (state.pending.size < MAX_IDS)
      state.pending.set(event.id, {id:meta.shellID, time:Date.now()})
  })
  return (event, body) => {
    const state = sessions.get(event.sessionID)
    if (!state?.pending.size || event.kind !== 'primary' || event.response ||
        event.model.providerID !== 'quench') return
    const pending = state.pending
    state.pending = new Map()
    if (body?.stream !== true || !Array.isArray(body.messages) ||
        (body.tool_choice != null && body.tool_choice !== 'auto') ||
        !body.tools?.some(t => t.function?.name === state.name)) return
    const ids = new Set()
    for (let i=body.messages.length-1; i>=0 && body.messages[i].role === 'tool'; --i) {
      const job = pending.get(body.messages[i].tool_call_id)
      if (job && Date.now()-job.time < MAX_AGE) ids.add(job.id)
    }
    if (ids.size) event.response = waitStep(body.model, state.name, [...ids])
  }
}
