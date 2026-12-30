// Standalone OpenCode, a local scripted provider, and an isolated T3 MCP peer.
// No inference or real T3 service required.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {createInterface} from 'node:readline'

const waitName = 't3_background_wait'
const namespace = 't3-code-1234567890abcdef'
const model = 'Muse-Glimmer-1.5-30B-Quench4'
import {installHooks} from '../src/install.js'
const testCommand = 'ANTT=/fixture/antt bash reference/stage0/check-std-macos.sh > build/check-std.log 2>&1; rc=$?; tail -3 build/check-std.log; exit $rc'

async function mcp() {
  for await (const line of createInterface({input:process.stdin})) {
    const {id,method,params} = JSON.parse(line)
    if (id === undefined) continue
    let result = {}
    if (method === 'initialize') result = {protocolVersion:params.protocolVersion,
      capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1.0.0'}}
    if (method === 'tools/list') result = {tools:[{name:waitName,
      description:'Keep a thread Working until a background shell finishes.',
      inputSchema:{type:'object',properties:{taskIds:{type:'array',items:{type:'string'}}},required:['taskIds']}}]}
    if (method === 'tools/call') {
      assert.equal(params.name,waitName)
      const {taskIds} = params.arguments
      fs.appendFileSync(process.env.HOME+'/waits',JSON.stringify(taskIds)+'\n')
      result = {content:[{type:'text',text:JSON.stringify({matched:taskIds,unmatched:[]})}]}
    }
    console.log(JSON.stringify({jsonrpc:'2.0',id,result}))
  }
}

function send(response, message, data) {
  const chunk = (delta,finish_reason) => 'data: '+ JSON.stringify({id:'fixture',model:data.model,
    object:'chat.completion.chunk',created:1000,choices:[{index:0,delta,finish_reason}]})+'\n\n'
  response.writeHead(200,{'Content-Type':'text/event-stream'})
  response.end(chunk({role:'assistant',...message},null) +
    chunk({}, message.tool_calls?'tool_calls':'stop')+'data: [DONE]\n\n')
}

async function run({name,enabled,expected,command=testCommand,exit=0,lookups=false}) {
  const home=fs.mkdtempSync(path.join(import.meta.dirname,'.run-'))
  const config=home+'/config/opencode'
  const requests=[]
  const srv=http.createServer(async(req,response)=>{
    let data=''
    for await (const part of req) data+=part
    const body=JSON.parse(data)
    if (!body.tools?.some(t=>t.function.name==='shell')) return send(response,{content:'Fixture'},body)
    requests.push(body)
    if (lookups) {
      const n = requests.length
      if (n <= 3) send(response,{tool_calls:[{index:0,id:'call_read_'+n,type:'function',function:{
        name:'read',arguments:JSON.stringify({path:home+'/README.md',offset:1,limit:2})}}]},body)
      else send(response,{content:'COMPLETE'},body)
      return
    }
    if (requests.length===1) {
      send(response,{tool_calls:[{index:0,id:'call_test',type:'function',function:{
        name:'shell',arguments:JSON.stringify({command,background:true})}}]},body)
    } else {
      const notice=body.messages.at(-1)
      const resumed=notice.role==='user' && notice.content.includes('<background-result')
      send(response,{content:resumed?'RESUMED':'Pending'},body)
    }
  })
  try {
    srv.listen(0,'127.0.0.1')
    await once(srv,'listening')
    fs.mkdirSync(config+'/plugins',{recursive:true})
    if (enabled) await installHooks(config)
    fs.mkdirSync(home+'/reference/stage0',{recursive:true})
    fs.mkdirSync(home+'/build')
    fs.writeFileSync(home+'/README.md','Repeated result\n')
    const token=exit?'CHECK_FAILED':'CHECK_OK'
    fs.writeFileSync(home+'/reference/stage0/check-std-macos.sh',
      'sleep 2\necho '+token+'\nexit '+exit+'\n')
    const provider={package:'@opencode/ai/providers/openai-compatible',name:'Quench',
      settings:{apiKey:'fixture',baseURL:'http://127.0.0.1:'+srv.address().port+'/v1'},
      models:{[model]:{name:model,limit:{context:131072,output:8192},capabilities:{
        tools:true,input:['text'],output:['text'],reasoning:{supported:true}}}}}
    fs.writeFileSync(config+'/opencode.json',JSON.stringify({enabled_providers:['quench'],
      providers:{quench:provider},model:'quench/'+model,mcp:{servers:{
        [namespace]:{type:'local',protocol:'legacy',command:[process.execPath,import.meta.filename,'--mcp']}}}}))
    const env={HOME:home,USER:process.env.USER,PATH:process.env.PATH,SHELL:process.env.SHELL || '/bin/sh',TERM:'dumb',
      XDG_CONFIG_HOME:home+'/config',XDG_DATA_HOME:home+'/data',XDG_CACHE_HOME:home+'/cache',XDG_STATE_HOME:home+'/state'}
    const started=performance.now()
    const child=spawn('opencode',['run','--standalone','--format','json',
      '--auto','--title','Fixture','Run the check in the background. Once it finishes reply with only the exact CHECK_ marker printed by the command.'],
      {cwd:home,env,timeout:30000,stdio:['ignore','pipe','pipe']})
    let output='',errors=''
    child.stdout.on('data',d=>output+=d)
    child.stderr.on('data',d=>errors+=d)
    const [code]=await once(child,'close')
    assert.equal(code,0,errors.slice(-500))
    const events=output.trim().split('\n').map(line=>JSON.parse(line))
    assert.equal(requests[0].messages.some(m=>m.role==='system' && m.content.includes('For large documentation')),enabled)
    if (lookups) {
      const last = requests.at(-1)
      assert.equal(requests.length,4)
      assert.equal(last.tool_choice,'none',JSON.stringify(last.messages.slice(-7)).slice(-900))
      assert.match(last.messages.at(-1).content,/same lookups/)
      console.log(name,{requests:requests.length,choice:last.tool_choice})
      return
    }
    const jobs=events.find(e=>e.type==='background_wait')?.jobs
    assert.equal(jobs?.length,1,output.slice(-400))
    const shell=jobs[0].id
    const calls=fs.existsSync(home+'/waits')?fs.readFileSync(home+'/waits','utf8').trim().split('\n').map(line=>JSON.parse(line)):[]
    assert.deepEqual(calls,expected?[[shell]]:[])
    const final=requests.at(-1).messages.at(-1)
    assert.equal(final.role,'user')
    assert.ok(final.content.includes(shell) && final.content.includes(token),final.content)
    assert.equal(events.filter(e=>e.type==='text').at(-1).part.text,'RESUMED')
    assert.equal(requests[0].messages.some(m=>m.role==='system' && m.content.includes('T3 Code background work')),enabled)
    if (expected) {
      const steps=events.filter(e=>e.type==='tool_use').map(e=>e.part.tool)
      assert.deepEqual(steps,['shell',namespace+'_'+waitName])
      assert.ok(requests[1].messages.at(-1).content.includes(shell))
      assert.ok(!requests[1].messages.some(m=>m.role==='user'&&m.content.includes('<background-result')))
    }
    console.log(name,{waits:calls.length,resumed:true,elapsedMs:Math.round(performance.now()-started)})
  } finally {
    srv.close()
    fs.rmSync(home,{force:true,recursive:true})
  }
}

if (process.argv.includes('--mcp')) await mcp()
else {
  await run({name:'repeated lookups',enabled:true,lookups:true})
  await run({name:'baseline',enabled:false,expected:false})
  await run({name:'build',enabled:true,expected:true})
  await run({name:'failed build',enabled:true,expected:true,exit:7})
  await run({name:'watch mode',enabled:true,expected:false,command:'bash reference/stage0/check-std-macos.sh --watch'})
}
