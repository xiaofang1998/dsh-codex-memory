// 官方 DSH 运行时 + 本地模拟模型。与外部审核文件同源，导入路径适配到插件自身 test/ 目录。
import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as sleep} from 'node:timers/promises'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {pathToFileURL} from 'node:url'
import * as plugin from '../index.js'
const base = process.env.CODEX_MEMORY_HOST_RUNTIME || path.join(os.tmpdir(),'dsh-codex-memory-host')
const lib = n=>import(pathToFileURL(path.join(base,'node_modules','@deepseek-ai',n,'lib','index.js')).href)
const ready = ['cordis','dsh-agent-loop-testkit','dsh-llm','dsh-user-approval'].every(n => fs.existsSync(path.join(base,'node_modules','@deepseek-ai',n,'lib','index.js')))
const skip = ready ? {} : { skip: `Official DSH packages not found at ${base}. Set CODEX_MEMORY_HOST_RUNTIME; see README.` }
const hostTest = (name, fn) => test(name, { ...skip, timeout: 45000 }, fn)
let Context, kit, LlmAdapter, createUserMessage, Approval
if (ready) {
  const [cordis, testkit, llm, approval] = await Promise.all([lib('cordis'), lib('dsh-agent-loop-testkit'), lib('dsh-llm'), lib('dsh-user-approval')])
  Context = cordis.Context; kit = testkit; LlmAdapter = llm.LlmAdapter; createUserMessage = llm.createUserMessage; Approval = approval.default
}
async function init(t,settings={},scenario={}){
  const tmp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'memory-host-review-'))
  assert.equal(path.dirname(tmp.path),path.resolve(os.tmpdir()))
  assert.ok(path.basename(tmp.path).startsWith('memory-host-review-'))
  t.after(()=>tmp.remove())
  const ctx=new Context()
  t.after(()=>ctx.fiber.dispose())
  const a=path.join(tmp.path,'first'), b=path.join(tmp.path,'second')
  fs.mkdirSync(a);fs.mkdirSync(b)
  await kit.mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(Approval,{policy:'ask'})
  ctx.on('approval/request',async()=> 'allowed-once')
  const requests=[], trace=[]
  class Adapter extends LlmAdapter {
    async *stream(options){
      const model=options.model
      requests.push({model,body:JSON.stringify(options.messages)})
      let text='Understood.'
      if(model==='extract'){
        if(scenario.repeat){
          const input=options.messages[0].content[0].text, items=[]
          for(const entry of input.matchAll(/USER \[seq (\d+)\]: ([^\n]+)/g)){
            const seq=Number(entry[1]), latest=entry[2].includes('pnpm')
            items.push({key:'manager',type:'preference',content:latest?'Use pnpm':'Use npm',confidence:.94,sourceSeqs:[seq]})
            if(latest)items.push({key:'typescript',type:'fact',content:'Uses TypeScript',confidence:.94,sourceSeqs:[seq]})
          }
          text=JSON.stringify({summary:'',items:scenario.repeat.reverse?items.reverse():items})
        }else{
          const seq=Number(/USER \[seq (\d+)\]/.exec(JSON.stringify(options.messages))?.[1])
          text=JSON.stringify({summary:'',items:[{type:'preference',content:'Prefer teal',confidence:.9,sourceSeqs:[seq]}]})
        }
      }
      if(model==='review')text=JSON.stringify({summary:'',create:[],update:[],delete:[]})
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  ctx.llm.registerAdapter(['mock'],new Adapter())
  await ctx.plugin(plugin,{memories_root:tmp.path,profile:'test',generate_memories:false,...settings})
  ctx.on('agent/status',({status})=>{trace.push(status)},{global:true})
  ctx.on('session/event',(s,ev)=>{if(['user/message','assistant/message'].includes(ev.type))trace.push(ev.type)},{global:true})
  const harness=await kit.mountAgentLoopTestHarness(ctx)
  const agent=(id,cwd=a)=>harness.create(id,{provider:'mock',model:'main'},{cwd})
  const speak=async (target,text)=>{
    target.followup(createUserMessage({content:[{type:'text',text}],source:{kind:'user'}}))
    await target.whenIdle()
  }
  let id=0
  const call=async (target,name,args)=>{
    const batch=await ctx.tools.execute({agent:target,calls:[{type:'tool-call',name,id:'review-'+(++id),arguments:JSON.stringify(args)}],signal:new AbortController().signal})
    const res=batch.results[0].result
    assert.ok(!res.isError,res.error?.message)
    return res.value
  }
  const stub=async()=>{
    const session=await kit.createLiveSession(ctx,{id:'explicit',meta:{cwd:a}})
    const target=await kit.registerScopedAgent(ctx,session,{})
    session.append('turn/start',{turn:1})
    return target
  }
  return {a,b,agent,speak,trace,requests,call,stub}
}
hostTest('真实 AgentLoop 收到两轮消息，空闲后应触发提取和整理',async t=>{
  const h=await init(t,{generate_memories:true,min_idle_minutes:0,min_session_messages:4,consolidate_every:1,phase1_model:'mock/extract',phase2_model:'mock/review'})
  const a=await h.agent('active')
  await h.speak(a,'Prefer teal')
  await h.speak(a,'Please remember the preference.')
  for(let i=0;i<100&&!h.requests.some(x=>x.model==='review');i++)await sleep(20)
  t.diagnostic(JSON.stringify({events:h.trace,models:h.requests.map(x=>x.model)}))
  assert.equal(h.trace.filter(x=>x==='assistant/message').length,2)
  assert.ok(h.requests.some(x=>x.model==='extract'),'两轮对话均结束，未触发 Stage 1')
  assert.ok(h.requests.some(x=>x.model==='review'),'没有完成 Stage 2')
  assert.equal((await h.call(a,'memory_list',{})).items[0]?.content,'Prefer teal')
})
hostTest('新会话的首个真实请求应自动注入本项目偏好，另一项目应隔离',async t=>{
  const h=await init(t)
  const stub=await h.stub()
  await h.call(stub,'memory_add',{scope:'project',type:'preference',content:'Local teal sample'})
  await h.speak(await h.agent('same'),'hello')
  await h.speak(await h.agent('other',h.b),'hello')
  assert.equal(h.requests.length,2)
  assert.ok(h.requests[0].body.includes('Local teal sample'))
  assert.ok(!h.requests[1].body.includes('Local teal sample'))
})
hostTest('明确写入 user 的偏好应该出现在另一项目首个真实请求中',async t=>{
  const h=await init(t)
  const item=await h.call(await h.stub(),'memory_add',{scope:'user',type:'preference',content:'Global teal sample'})
  await h.speak(await h.agent('other',h.b),'hello')
  assert.equal(h.requests.length,1)
  t.diagnostic('memory_add 实际返回 scope='+item.item.scope+'，另一项目首个请求包含全局偏好='+h.requests[0].body.includes('Global teal sample'))
  assert.equal(item.item.scope,'user')
  assert.ok(h.requests[0].body.includes('Global teal sample'))
})

for (const reverse of [false, true]) {
  hostTest(`官方 AgentLoop 同批重复偏好保留最新陈述与来源${reverse ? '（逆序）' : ''}`, async t => {
    const h = await init(t, { generate_memories: true, min_idle_minutes: 0, min_session_messages: 6, consolidate_every: 1, phase1_model: 'mock/extract', phase2_model: 'mock/review' }, { repeat: { reverse } })
    const a = await h.agent('origin')
    const waitForReview = async () => {
      const file = path.join(h.a, '../profiles/test/state.json')
      for (let i = 0; i < 250; i++) {
        if (fs.existsSync(file)) {
          const state = JSON.parse(fs.readFileSync(file, 'utf8'))
          if (state.stats.consolidations >= 1) return state
        }
        await sleep(20)
      }
      throw Error('No committed review in 5s')
    }
    await h.speak(a, 'Use npm')
    await h.speak(a, 'Use pnpm instead. Uses TypeScript.')
    await h.speak(a, 'Final decision: use npm.')
    const state = await waitForReview()
    await h.speak(await h.agent('reopened'), 'hello')
    const body = h.requests.filter(x => x.model === 'main').at(-1).body
    const notes = (await h.call(a, 'memory_list', {})).items
    const note = notes.find(x => x.key === 'manager')
    const evidence = note ? (await h.call(a, 'memory_get', { id: note.id })).item.evidence : []
    t.diagnostic(JSON.stringify({ reverse, notes: notes.map(x => x.content), evidence }))
    assert.equal(note?.content, 'Use npm')
    assert.ok(notes.some(x => x.key === 'typescript' && x.content === 'Uses TypeScript'))
    assert.ok(evidence.some(e => e.text.includes('Final decision')) && evidence.some(e => e.text.includes('Use npm')))
    assert.ok(body.includes('Use npm') && !body.includes('Use pnpm') && body.includes('Uses TypeScript'))
    const { sha } = await import('../src/pathing.js')
    assert.equal(state.items.find(x => x.key === 'manager').originSession, sha('origin', 24))
  })
}
