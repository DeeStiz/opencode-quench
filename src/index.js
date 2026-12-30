import {setupContext} from './context.js'
import {applyGuards} from './guards.js'
import {setupWait} from './wait.js'

const defaults = {
  t3Wait: true,
  context: true,
  loopProtection: true,
  reasoning: true,
  efforts: {},
  budgets: {},
}

export function createPlugin(settings = {}) {
  const options = {...defaults, ...settings}
  return {
    id: 'opencode-quench',
    async setup(ctx) {
      if (options.context) await setupContext(ctx, options)
      const wait = options.t3Wait && await setupWait(ctx)
      const reasoning = options.reasoning &&
        (Object.keys(options.efforts).length || Object.keys(options.budgets).length)
      if (!wait && !options.loopProtection && !reasoning) return

      // Wait decisions use the unmodified tool results. Only send a request
      // through the guards if the local step didn't already handle it.
      await ctx.session.hook('http.request', async event => {
        if (event.kind !== 'primary' || event.response || event.model.providerID !== 'quench') return
        const {request} = event
        const url = new URL(request.url)
        if (request.method !== 'POST' || url.protocol !== 'http:' ||
            url.hostname !== '127.0.0.1' || url.pathname !== '/v1/chat/completions') return
        const body = await request.clone().json().catch(() => null)
        if (!body || !Array.isArray(body.messages)) return
        if (wait) wait(event, body)
        if (event.response) return

        const local = url.origin === 'http://127.0.0.1:8090'
        if (!options.loopProtection && !(local && reasoning)) return
        if (await applyGuards(body, local ? options : {...options, reasoning: false})) {
          const headers = new Headers(request.headers)
          headers.delete('content-length')
          event.request = new Request(request, {headers, body: JSON.stringify(body)})
        }
      }, {providerID: 'quench'})
    },
  }
}

export default createPlugin()
