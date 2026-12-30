import test from 'node:test'
import assert from 'node:assert/strict'
import {createPlugin} from '../src/index.js'

test('per-model effort and budget reach only a primary local Quench request', async t => {
  let intercept
  const plugin = createPlugin({
    context:false, t3Wait:false, loopProtection:false,
    efforts:{model:'low'}, budgets:{model:{low:512}},
  })
  await plugin.setup({session:{hook(name, fn) {
    assert.equal(name,'http.request')
    intercept = fn
  }}})
  const metadata = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, 'http://127.0.0.1:8090/v1/models/model')
    return Response.json({id:'model',quench:{architecture:'qwen4'},reasoning:{supported_efforts:['low','high']}})
  })
  async function wire(extra, providerID='quench', kind='primary', port=8090) {
    const body = {model:'model',messages:[{role:'user',content:'hello'}],...extra}
    const request = new Request('http://127.0.0.1:' + port + '/v1/chat/completions',{
      method:'POST',headers:{'content-type':'application/json','x-id':'1'},body:JSON.stringify(body)})
    const event = {request,model:{providerID},kind}
    await intercept(event)
    assert.equal(event.request.headers.get('x-id'),'1')
    const {model,messages,...rest}=await event.request.json()
    assert.deepEqual(messages,body.messages)
    return rest
  }
  assert.deepEqual(await wire({},'other'),{})
  assert.deepEqual(await wire({},'quench','title'),{})
  assert.deepEqual(await wire({},'quench','primary',8000),{})
  assert.deepEqual(await wire({reasoning_effort:'high'}),{reasoning_effort:'high'})
  assert.equal(metadata.mock.callCount(),0)
  assert.deepEqual(await wire({}), {reasoning_effort:'low',reasoning_budget:512})
  assert.equal(metadata.mock.callCount(),1)
})
