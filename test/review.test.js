// Node 24.4+ 运行 node --test test/review.test.js。与外部审核文件同源，导入路径适配到插件自身 test/ 目录。
// 仅使用临时目录、虚构样本与模拟模型。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {apply} from '../index.js'
import {normalizeConfig} from '../src/config.js'
import {Ledger} from '../src/ledger.js'
import {MemoryEngine} from '../src/engine.js'
import {addItem,deleteItem,injectText} from '../src/store.js'
import {projectId} from '../src/pathing.js'
import {user,assistant,session} from './helpers.js'
const empty=JSON.stringify({summary:'',items:[]})
const review=JSON.stringify({summary:'',create:[],update:[],delete:[]})
function init(t,opts={}) {
  const tmp=fs.mkdtempDisposableSync(path.join(os.tmpdir(),'memory-review-'))
  assert.equal(path.dirname(tmp.path),path.resolve(os.tmpdir()))
  assert.ok(path.basename(tmp.path).startsWith('memory-review-'))
  t.after(()=>tmp.remove())
  const root=tmp.path, s=session(root), scope='project:'+projectId(s.header).id
  const config=normalizeConfig({memories_root:root,profile:'audit',min_session_messages:2,consolidate_cooldown_hours:0,...opts})
  const ledger=new Ledger({root:path.join(root,'profiles','audit'),config})
  const calls=[]
  const e=new MemoryEngine({ledger,config,profile:'audit',mockModel:async req=>{
    calls.push(req)
    return req.phase==='phase1'?empty:review
  }})
  t.after(async()=>{e.stop();await ledger.tail})
  const w=e.attach(s)
  function pair(seq,text,answer='OK'){
    e.ingest(s,user(seq,text),{schedule:false})
    e.ingest(s,assistant(seq+1,answer),{schedule:false})
  }
  const put=(state,content,more={})=>addItem(state,{type:'fact',scope,content,...more},config,Date.now())
  const auto=(state,content)=>{const item=put(state,content,{sourceKind:'transcript',confidence:.95});item.needsVerification=true;return item}
  const pending=(state,ids)=>state.pending.push({id:'batch',scope,itemIds:ids,sessionId:s.id,createdAt:1,force:false})
  function plugin(){
    const tools=new Map(),effects=[]
    apply({tools:{register:d=>tools.set(d.name,d)},systemPrompt:{section(){}},on(){},get(){},effect(fn){effects.push(fn())}}, {...config,generate_memories:false})
    t.after(()=>{for(const fn of effects.reverse())fn?.()})
    return (name,args)=>tools.get(name).execute(args,{agent:{session:s},callId:name})
  }
  return {root,scope,s,config,ledger,e,w,pair,put,auto,pending,plugin,calls}
}
test('01 中文密码与令牌标记应在送模及写盘之前过滤',async t=>{
  const h=init(t)
  const content='临时样本 密码：MockOnly9900 令牌为MockOnly2299'
  h.pair(0,content)
  await h.e.phase1Job(h.w)
  assert.ok(h.calls.length>0)
  await h.ledger.transact(st=>{h.put(st,content)})
  const sent=h.calls[0].input.includes('MockOnly'), saved=JSON.stringify(h.ledger.snapshotSync()).includes('MockOnly')
  t.diagnostic('模拟请求含未过滤值='+sent+'，临时状态含未过滤值='+saved)
  assert.ok(!sent&&!saved)
})
test('02 关闭按项目分区后写入的记忆下次仍应可读',async t=>{
  const h=init(t,{scoped_project_memory:false}), call=h.plugin()
  const {item}=await call('memory_add',{content:'shared note',type:'fact'})
  assert.equal((await call('memory_get',{id:item.id})).item.content,'shared note')
})
test('03 修改摘要预算后仍能读取原有记忆',async t=>{
  const h=init(t)
  await h.ledger.transact(st=>{h.put(st,'long statement '.repeat(40))})
  const changed=new Ledger({root:h.ledger.root,config:normalizeConfig({...h.config,max_summary_chars:256})})
  assert.equal(changed.snapshotSync().items.length,1)
})
test('04 user 范围的搜索不能返回项目条目',async t=>{
  const h=init(t)
  await h.ledger.transact(st=>{h.put(st,'project marker'); h.put(st,'user marker',{scope:'user'})})
  const result=await h.plugin()('memory_search',{scope:'user',query:'marker'})
  assert.deepEqual(result.items.map(x=>x.scope),['user'])
})
test('05 搜索总数和截断标记应基于命中条数',async t=>{
  const h=init(t)
  await h.ledger.transact(st=>{h.put(st,'anchorword'); h.put(st,'unrelated')})
  const result=await h.plugin()('memory_search',{query:'anchorword',limit:1})
  assert.deepEqual([result.total,result.truncated],[1,false])
})
test('搜索在分页前合并同一条目的派生主题，保留 PTC 片段和独立来源',async t=>{
  const h=init(t)
  const content='falcon 以两份清单交接'
  await h.ledger.transact(st=>{
    h.put(st,content,{tags:['falcon-project']})
    h.put(st,content,{scope:'user',tags:['falcon-user']})
  })
  const call=h.plugin()
  const found=await call('memory_search',{query:'falcon',limit:2})
  assert.deepEqual([found.total,found.truncated,found.items.length],[2,false,2])
  assert.deepEqual(found.items.map(i=>i.scope).sort(),['project','user'])
  for(const i of found.items) {
    assert.equal(i.kind,'entry')
    assert.equal(i.snippet,content)
    assert.equal(i.content,content)
  }
  const page=await call('memory_search',{query:'falcon',limit:1})
  assert.deepEqual([page.total,page.truncated,page.items[0].id],[2,true,found.items[0].id])
  const userOnly=await call('memory_search',{query:'falcon',scope:'user'})
  assert.deepEqual(userOnly.items.map(i=>i.scope),['user'])
})
test('仅标题命中的单条目主题仍可发现，按 ID 读取不受合并影响',async t=>{
  const h=init(t)
  const entry=await h.ledger.transact(st=>h.put(st,'Use pinecone for offline export'))
  const call=h.plugin()
  const byTitle=await call('memory_search',{query:'Project facts'})
  assert.deepEqual(byTitle.items.map(i=>i.kind),['topic'])
  const both=await call('memory_search',{query:'Project facts pinecone'})
  assert.deepEqual(both.items.map(i=>i.id),[entry.id])
  const topic=await call('memory_get',{id:byTitle.items[0].id,kind:'topic'})
  assert.deepEqual(topic.item.itemIds,[entry.id])
})
test('多来源主题仍可搜索并通过原 ID 读取所有来源',async t=>{
  const h=init(t)
  await h.ledger.transact(st=>{
    h.put(st,'steelblue offline transfer',{tags:['steelblue']})
    h.put(st,'steelblue duplicate checklist',{tags:['steelblue']})
  })
  const call=h.plugin()
  const result=await call('memory_search',{query:'steelblue'})
  const topic=result.items.find(i=>i.kind==='topic')
  assert.ok(topic)
  const detail=await call('memory_get',{id:topic.id})
  assert.deepEqual(detail.item.itemIds.sort(),result.items.filter(i=>i.kind==='entry').map(i=>i.id).sort())
  assert.equal(detail.item.itemIds.length,2)
})
test('06 更正自动条目后，旧说法不能通过 evidence 再次返回',async t=>{
  const h=init(t)
  const item=await h.ledger.transact(st=>h.put(st,'Use old-manager',{sourceKind:'transcript',confidence:.9,events:[{seq:1,redacted:'Use old-manager'}]}))
  const call=h.plugin()
  await call('memory_update',{id:item.id,version:item.version,content:'Use new-manager'})
  const read=await call('memory_get',{id:item.id})
  assert.equal(read.item.content,'Use new-manager')
  assert.ok(!JSON.stringify(read).includes('old-manager'))
})
test('07 Stage 2 不能激活没有出现在本次模型输入中的候选',async t=>{
  const h=init(t,{max_model_input_chars:320})
  await h.ledger.transact(st=>{h.pending(st,[h.auto(st,'first '.repeat(85)).id,h.auto(st,'unseen note').id])})
  await h.e.consolidateScopes()
  const exposed=injectText(h.ledger.snapshotSync(),h.config,h.scope).includes('unseen note')
  const seen=h.calls.some(x=>x.input.includes('unseen note'))
  t.diagnostic('模型收到第二条='+seen+'，第二条已注入='+exposed)
  assert.ok(seen||!exposed)
})
test('08 Stage 2 分页时不能把未处理的候选从待办中移除',async t=>{
  const h=init(t,{max_snapshot_entries:1})
  await h.ledger.transact(st=>{h.pending(st,[h.auto(st,'first note').id,h.auto(st,'second note').id])})
  await h.e.consolidateScopes()
  const st=h.ledger.snapshotSync()
  const orphaned=st.items.filter(i=>i.needsVerification&&!st.pending.some(p=>p.itemIds.includes(i.id)))
  assert.equal(orphaned.length,0)
})
test('09 超长首轮不能永久卡住后续完整对话',async t=>{
  const h=init(t,{max_model_input_chars:512})
  h.pair(0,'first','long '.repeat(500)); h.pair(2,'later preference')
  await h.e.phase1Job(h.w)
  await h.e.phase1Job(h.w)
  assert.ok(h.calls.some(x=>x.input.includes('later preference')))
})
test('10 已处理的消息不能继续占用暂存配额，导致后续轮次丢失',async t=>{
  const h=init(t,{max_session_chars:256})
  h.pair(0,'x'.repeat(175))
  await h.e.phase1Job(h.w)
  h.pair(2,'next preference '+'y'.repeat(90))
  await h.e.phase1Job(h.w)
  assert.equal(h.calls.filter(x=>x.phase==='phase1').length,2)
})
test('11 首条放不下时仍应注入其他能放下的高优先级记忆',async t=>{
  const h=init(t,{max_inject_chars:600})
  await h.ledger.transact(st=>{h.put(st,'short fact'); h.put(st,'P'.repeat(450),{type:'preference'})})
  assert.match(injectText(h.ledger.snapshotSync(),h.config,h.scope),/short fact/)
})
test('12 原会话 Agent 已关闭时不能自动借用其他项目的模型路由',async t=>{
  const h=init(t)
  h.e.mockModel=null
  h.e.agents=()=>[{id:'other',model:{current:()=>({provider:'foreign',model:'foreign'})}}]
  const route=await h.e.modelRoute('phase1_model',h.s.id)
  assert.ok(!route||route.provider!=='foreign')
})
test('13 删除记忆后重启不再注入，精确相同的自动条目不会恢复',async t=>{
  const h=init(t)
  const item=await h.ledger.transact(st=>h.put(st,'delete sample'))
  await h.ledger.transact(st=>deleteItem(st,item.id,h.config,Date.now(),{scope:h.scope}))
  const reopened=new Ledger({root:h.ledger.root,config:h.config})
  assert.ok(!JSON.stringify(reopened.snapshotSync()).includes('delete sample'))
  assert.equal(injectText(reopened.snapshotSync(),h.config,h.scope),'')
  await assert.rejects(reopened.transact(st=>h.auto(st,'delete sample')),/tombstoned_content/)
})
test('14 同批含已删除的旧条目和有效新条目，应保留新条目',async t=>{
  const h=init(t)
  const old=await h.ledger.transact(st=>h.put(st,'old note'))
  await h.ledger.transact(st=>deleteItem(st,old.id,h.config,Date.now(),{scope:h.scope}))
  h.pair(0,'old note and new note')
  h.e.mockModel=async()=>JSON.stringify({summary:'',items:['old note','new note'].map((content,i)=>({type:'fact',content,confidence:.95,key:'note'+i,sourceSeqs:[0]}))})
  await h.e.phase1Job(h.w)
  const st=h.ledger.snapshotSync()
  t.diagnostic('lastError='+st.sessions[h.s.id]?.lastError)
  assert.deepEqual(st.items.map(x=>x.content),['new note'])
})
test('15 无引用依据的 Stage 2 新事实不应直接进入提示词',async t=>{
  const h=init(t)
  await h.ledger.transact(st=>h.pending(st,[h.auto(st,'Project uses tabs').id]))
  h.e.mockModel=async()=>JSON.stringify({summary:'',create:[{type:'fact',content:'Unsupported extra claim',confidence:.95}],update:[],delete:[]})
  await h.e.consolidateScopes()
  assert.ok(!injectText(h.ledger.snapshotSync(),h.config,h.scope).includes('Unsupported extra claim'))
})
test('16 注入预算默认值下，显式新增、纠正与删除应在下一次组装生效',async t=>{
  const h=init(t), call=h.plugin()
  const prompt=()=>injectText(h.ledger.snapshotSync(),h.config,h.scope)
  const {item}=await call('memory_add',{type:'preference',content:'使用方案甲',key:'plan'})
  assert.match(prompt(),/方案甲/)
  const edited=await call('memory_update',{id:item.id,version:item.version,content:'使用方案乙'})
  assert.match(prompt(),/方案乙/)
  assert.doesNotMatch(prompt(),/方案甲/)
  await call('memory_delete',{id:item.id,version:edited.item.version})
  assert.doesNotMatch(prompt(),/方案乙/)
})

test('a ticking clock cannot reorder equal memories between commit and reload', async t => {
  const h = init(t)
  const now = Date.UTC(2026,0,1)
  const clock = Date.now
  let tick = now
  try {
    Date.now = () => tick++
    await h.ledger.transact(st => {
      for (const content of ['anchorword','unrelated']) addItem(st,{type:'fact',scope:'user',content},h.config,now)
      st.items.sort((a,b)=>b.id.localeCompare(a.id))
    })
    Date.now = () => now + 10000
    assert.equal(h.ledger.snapshotSync().items.length,2)
  } finally { Date.now = clock }
})
test('persisted summaries survive aging past the recency window', async t => {
  const h = init(t)
  const now = Date.UTC(2026,0,1)
  const clock = Date.now
  try {
    Date.now = () => now
    await h.ledger.transact(st => {
      for (const content of ['recent','old']) addItem(st,{type:'fact',scope:'user',content},h.config,now)
      st.items.sort((a,b)=>a.id.localeCompare(b.id))
      st.items[0].updatedAt = now - 7*86400000
    })
    Date.now = () => now + 45*86400000
    assert.equal(h.ledger.snapshotSync().items.length,2)
  } finally { Date.now = clock }
})
