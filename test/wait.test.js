import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createPlugin} from '../src/index.js'
const plugin=createPlugin({context:false})
const wait='t3-code-a120458d2903880e_t3_background_wait'
const model={providerID:'quench',id:'fixture'}
const running={shellID:'sh_example',status:'running'}
async function harness() {
  const hooks={}
  const register=(name,fn)=>{hooks[name]=fn}
  await plugin.setup({tool:{transform:fn=>{hooks.transform=fn},hook:register},session:{hook:register}})
  const context=(sessionID='A',names=[wait],providerID='quench')=>{
    const system=[]
    hooks.context({sessionID,system,model:{providerID},tools:{shell:{},...Object.fromEntries(names.map(n=>[n,{}]))}})
    return system
  }
  context()
  function launch(command='make test',metadata=running,extra={}) {
    hooks['execute.after']({sessionID:'A',status:'completed',id:'first',tool:'shell',
      result:{metadata},input:{command},...extra})
  }
  async function step(sessionID='A',ids=['first'],override={},fields={}) {
    const body={stream:true,tools:[{function:{name:wait}}],
      messages:ids.map(id=>({role:'tool',tool_call_id:id,content:'untrusted sh_fake'})),...override}
    const event={sessionID,kind:'primary',model,request:new Request('http://127.0.0.1:8090/v1/chat/completions',
      {method:'POST',body:JSON.stringify(body)}),...fields}
    await hooks['http.request'](event)
    if (!event.response) return null
    const chunk=(await event.response.text()).split('\n')[0].slice(6)
    const [call]=JSON.parse(chunk).choices[0].delta.tool_calls
    assert.equal(call.function.name,wait)
    return JSON.parse(call.function.arguments).taskIds
  }
  return {context,launch,step,hooks}
}

test('Rattle launch, batched IDs, same session and single consumption',async()=>{
  const h=await harness()
  h.context('B')
  h.launch('ANTT=/workspace/antt/target/release/antt bash reference/stage0/check-std-macos.sh > build/check-std.log 2>&1; echo EXIT:$?; tail -30 build/check-std.log')
  h.launch('pnpm run test',{...running,shellID:'sh_second'},{id:'second'})
  assert.equal(await h.step('B'),null)
  assert.equal(await h.step('A',['first'],{},{kind:'title'}),null)
  assert.deepEqual((await h.step('A',['first','second'])).sort(),['sh_example','sh_second'])
  assert.equal(await h.step(),null)
})
test('completed shells, timeouts, errors, malformed IDs and spoofed output cannot register',async()=>{
  const h=await harness()
  for (const meta of [{exit:0},{exit:1},{status:'exited'},{signal:'TERM'},{timeout:true},{shellID:'123'},{shellID:'sh_x"'}]) {
    h.launch('make check',{...running,...meta})
    assert.equal(await h.step(),null)
  }
  for (const extra of [{status:'error'},{tool:'read'},{codemode:true},{result:{content:'sh_fake'}}]) {
    h.launch('make check',running,extra)
    assert.equal(await h.step(),null)
  }
})
test('only the active T3 wait tool is made directly callable',async()=>{
  const h=await harness()
  const names=[wait,'t3u-cafefeed_t3_background_wait','shell','t3_background_wait']
  const updated=[]
  h.hooks.transform({list:()=>names.map(id=>({id})),update:(id,fn)=>{
    const tool={options:{namespace:'keep',codemode:true}}
    fn(tool);assert.deepEqual(tool.options,{namespace:'keep',codemode:false});updated.push(id)
  }})
  assert.deepEqual(updated,[wait])
  assert.ok(h.context()[0].text.includes(wait))
  assert.deepEqual(h.context('A',[]),[])
  assert.deepEqual(h.context('A',[wait],'other'),[])
  assert.deepEqual(h.context('A',[wait,wait.replace('a120','0123')]),[])
  h.launch()
  assert.equal(await h.step(),null)
})
test('detached jobs, watches, services and PRs stay out of Working',async()=>{
  const h=await harness()
  for (const cmd of ['npm run dev','pnpm test --watch','gh pr checks --watch','make serve',
    'make build && npm start','make test | tail -f log','bash check.sh --watch','make test &',
    'codex-pr-review wait example 5 sha','npm run test:watch','bash dev-server.sh','node app.js']) {
    h.launch(cmd)
    assert.equal(await h.step(),null,cmd)
  }
})
test('only the immediate result of a permitted command can register',async()=>{
  const h=await harness()
  for (const body of [{stream:false},{tool_choice:'none'},{tools:[]},{messages:[{role:'user',content:'sh_example'}]}]) {
    h.launch()
    assert.equal(await h.step('A',['first'],body),null)
  }
  h.launch()
  assert.equal(await h.step('A',['other']),null)
  assert.equal(await h.step(),null)
  h.launch()
  h.launch('',{}, {tool:wait,input:{taskIds:['sh_example'],waiting:false}})
  assert.equal(await h.step(),null)
})
test('finite build families',async()=>{
  const h=await harness()
  for (const cmd of ['cd src && cargo test','swift build','/usr/bin/make all','python3.15 -m pytest',
    'xcodebuild test','node --test','./gradlew test','pnpm run lint','bash tests/check.sh']) {
    h.launch(cmd)
    assert.deepEqual(await h.step(),['sh_example'],cmd)
  }
})
