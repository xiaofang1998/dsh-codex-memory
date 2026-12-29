// 官方 DSH 运行时 + 本地模拟模型。回归来源：Codex 联合复核新增的联合宿主用例。
import test from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as sleep} from 'node:timers/promises'
import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import {pathToFileURL,fileURLToPath} from 'node:url'
import * as plugin from '../index.js'
const base = process.env.CODEX_MEMORY_HOST_RUNTIME || path.join(os.tmpdir(),'dsh-codex-memory-host')
const lib = n=>import(pathToFileURL(path.join(base,'node_modules','@deepseek-ai',n,'lib','index.js')).href)
const ready = ['cordis','dsh-agent-loop-testkit','dsh-llm','dsh-user-approval'].every(n => fs.existsSync(path.join(base,'node_modules','@deepseek-ai',n,'lib','index.js')))
const skip = ready ? {} : { skip: `Official DSH packages not found at ${base}. Set CODEX_MEMORY_HOST_RUNTIME; see README.` }
let Context, kit, LlmAdapter, createUserMessage, Approval
if (ready) {
  const [cordis, testkit, llm, approval] = await Promise.all([lib('cordis'), lib('dsh-agent-loop-testkit'), lib('dsh-llm'), lib('dsh-user-approval')])
  Context = cordis.Context; kit = testkit; LlmAdapter = llm.LlmAdapter; createUserMessage = llm.createUserMessage; Approval = approval.default
}
const hostTest = (name, fn) => test(name, { ...skip, timeout: 45000 }, fn)
const budgetUrl = new URL('../../../dsh-tool-budget/index.js', import.meta.url)
const hasBudget = fs.existsSync(fileURLToPath(budgetUrl))
const bothHostTest = (name, fn) => test(name, { ...skip, ...(hasBudget ? {} : { skip: 'dsh-tool-budget plugin is not present beside this plugin' }), timeout: 45000 }, fn)
async function init(t,settings={},both=false,rewrite=false){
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
      const model=options.system?.includes('You extract durable')?'extract':options.system?.includes('You consolidate scoped')?'review':options.model
      requests.push({model,tools:(options.tools??[]).map(x=>x.name),body:JSON.stringify(options.messages)})
      if(model==='main' && JSON.stringify(options.messages.at(-1)).includes('request-consolidation-now')){
        const args=JSON.stringify({scope:'project'})
        yield {type:'block-start',index:0,blockType:'tool-call'}
        yield {type:'tool-call-delta',index:0,id:'ask1',name:'memory_consolidate',argumentsDelta:args}
        yield {type:'block-end',index:0,block:{type:'tool-call',id:'ask1',name:'memory_consolidate',arguments:args}}
        yield {type:'finish',reason:{kind:'tool-calls'}}
        return
      }
      let text=model==='main' && requests.length===1 && JSON.stringify(options.messages).includes('long-answer')?'long '.repeat(1500):'Understood.'

      if(model==='extract'){
        const seq=Number(/USER \[seq (\d+)\]/.exec(JSON.stringify(options.messages))?.[1])
        text=JSON.stringify({summary:'',items:[{type:'preference',content:'Prefer teal',confidence:.9,sourceSeqs:[seq]}]})
      }
      if(model==='review')text=JSON.stringify({summary:'',create:[],update:rewrite?[{id:/\[([a-f0-9]{12}) v/.exec(JSON.stringify(options.messages))[1],version:1,content:'Prefer teal themes'}]:[],delete:[]})
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  ctx.llm.registerAdapter(['mock'],new Adapter())
  await ctx.plugin(plugin,{memories_root:tmp.path,profile:'test',generate_memories:false,...settings})
  if(both) await ctx.plugin(await import(budgetUrl.href),{storage_dir:path.join(tmp.path,'snapshots')})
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
  return {a,b,agent,speak,trace,requests,call}
}

const options={generate_memories:true,min_idle_minutes:0,consolidate_every:1}
async function learn(h) {
  const active=await h.agent('live')
  await h.speak(active,'Prefer teal')
  await h.speak(active,'Please remember this preference.')
  for(let i=0;i<80&&!h.requests.some(x=>x.model==='review');i++)await sleep(20)
  await sleep(80)
  return active
}
bothHostTest('两个插件同时启用，沿用当前模型自动提取和整理，下一会话可查，另一项目隔离',async t=>{
  const h=await init(t,options,true)
  await learn(h)
  t.diagnostic(h.requests.map(x=>x.model).join(' -> '))
  assert.ok(h.requests.some(x=>x.model==='review'))
  const same=await h.agent('same')
  await h.speak(same,'hello')
  const q=h.requests.at(-1)
  assert.ok(q.body.includes('Prefer teal'))
  assert.ok(q.tools.includes('tool_budget')&&!q.tools.includes('memory_search'))
  assert.ok(q.body.includes('memory_search'))
  const promote=await h.call(same,'tool_budget',{action:'promote',name:'memory_search',scope:'session'})
  assert.ok(promote.results[0].ok)
  await h.speak(same,'Find the note')
  assert.ok(h.requests.at(-1).tools.includes('memory_search'))
  const found=await h.call(same,'memory_search',{query:'teal'})
  assert.equal(found.items[0].content,'Prefer teal')
  await h.speak(await h.agent('elsewhere',h.b),'hello')
  assert.ok(!h.requests.at(-1).body.includes('Prefer teal'))
})
hostTest('沿用当前模型，已无普通待办时主动请求 memory_consolidate 能触发第二次整理',async t=>{
  const h=await init(t,options)
  const a=await learn(h)
  assert.equal(h.requests.filter(x=>x.model==='review').length,1)
  await h.speak(a,'request-consolidation-now'); const result={requested:h.requests.some(x=>x.body.includes('Memory consolidation requested'))}
  assert.ok(result.requested)
  for(let i=0;i<70 && h.requests.filter(x=>x.model==='review').length<2;i++)await sleep(20)
  const state=JSON.parse(fs.readFileSync(path.join(h.a,'../profiles/test/state.json'),'utf8'))
  t.diagnostic(JSON.stringify({requested:result.requested,models:h.requests.map(x=>x.model),pending:state.pending.length,failed:state.stats.failed}))
  assert.equal(h.requests.filter(x=>x.model==='review').length,2)
})
hostTest('整理只改正文后，新会话自动召回改写后的偏好',async t=>{
  const h=await init(t,options,false,true)
  await learn(h)
  const state=JSON.parse(fs.readFileSync(path.join(h.a,'../profiles/test/state.json'),'utf8'))
  t.diagnostic(JSON.stringify({updated:state.items[0]?.content,provisional:state.items[0]?.needsVerification,pending:state.pending.length}))
  assert.equal(state.items[0].content,'Prefer teal themes')
  await h.speak(await h.agent('new'),'hello')
  assert.ok(h.requests.at(-1).body.includes('Prefer teal themes'))
})



hostTest('显式配置 phase2_model，已无普通待办时主动请求 memory_consolidate 能触发第二次整理',async t=>{
  const h=await init(t,{...options,phase2_model:'mock/review'})
  const a=await learn(h)
  assert.equal(h.requests.filter(x=>x.model==='review').length,1)
  await h.speak(a,'request-consolidation-now'); const result={requested:h.requests.some(x=>x.body.includes('Memory consolidation requested'))}
  assert.ok(result.requested)
  for(let i=0;i<70 && h.requests.filter(x=>x.model==='review').length<2;i++)await sleep(20)
  const state=JSON.parse(fs.readFileSync(path.join(h.a,'../profiles/test/state.json'),'utf8'))
  t.diagnostic(JSON.stringify({requested:result.requested,models:h.requests.map(x=>x.model),pending:state.pending.length,failed:state.stats.failed}))
  assert.equal(h.requests.filter(x=>x.model==='review').length,2)
})


hostTest('官方 AgentLoop 长回复后的第二轮用户偏好也要进入提取输入',async t=>{
  const h=await init(t,options)
  const a=await h.agent('long')
  await h.speak(a,'long-answer')
  await h.speak(a,'late preference marker')
  for(let i=0;i<60&&!h.requests.some(x=>x.model==='extract' && x.body.includes('late preference marker'));i++)await sleep(20)
  const jobs=h.requests.filter(x=>x.model==='extract')
  t.diagnostic(JSON.stringify(jobs.map(x=>({chars:x.body.length,second:x.body.includes('late preference marker')}))))
  assert.ok(jobs.some(x=>x.body.includes('late preference marker')))
})
