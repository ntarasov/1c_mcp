import test from 'node:test'
import assert from 'node:assert/strict'
import { Forms,decodeObject,decodeRows } from './forms.js'
import { target } from './form-tools.js'
import { commit,prepare,prepareFields } from './changes.js'

test('Navigation resolves only supported menu types',()=>{
  assert.equal(target('Документ.Заказ.Создать'),null)
  assert.equal(target('ОбщаяКоманда.Другая'),null)
  assert.deepEqual(target('ОбщаяКоманда.ОценкаПроизводительностиФормаСпискаРеализацияТоваровУслуг'),
    {type:'Документ',name:'РеализацияТоваровУслуг'})
  assert.equal(target('Справочник.Контрагенты.Команда.Контрагенты').type,'Справочник')
  assert.equal(target('ОбщаяКоманда.ОборотноСальдоваяВедомость').type,'Отчет')
})

function response(ids) {
  const field=['Ref','ЭтоГруппа','Код','КодCellAppearance'].map(name=>({name}))
  field[0].nameRu='Ссылка'
  return {refs:{item:[{ref:[{id:'one',valid:true,__content:'Первый'}]}]},forward:[{
    dataName:'row',key:'Ref',folder:'ЭтоГруппа',dataDescr:{structure:[{name:'row',field}]},
    rows:ids.map(id=>({v:[id,id==='one',11,0]}))
  }]}
}

test('Row parser preserves references, drops layout columns and rejects malformed rows',()=>{
  const data=response(['one'])
  const [row]=decodeRows(data)
  assert.equal(row.presentations.Ссылка,'Первый')
  assert.deepEqual(row.data,{Ссылка:'one',ЭтоГруппа:true,Код:11})
  data.forward[0].rows[0].v.pop()
  assert.throws(()=>decodeRows(data),/схеме/)
})

test('List validates page cursor, folder, filters, and per-session handles',async()=>{
  const forms=new Forms(null,'seller',{})
  forms.open=async()=>({fid:'f',remotekey:'rk',name:['','test'],property:[{id:'1'}],
    dd:{t:[{id:7,dlp:{}}]},props:{v:[{UsedField:[],FormUUID:'f',KeyType:'type'}]}})
  const {form}=await forms.list({type:'Справочник',name:'Контрагенты'})
  const requests=[]
  forms.post=async(path,cmd,req)=>{requests.push(req);return {response:response(['one','two'])}}
  const {next}=await forms.page({form,limit:1})
  assert.equal(next,'one')
  await forms.page({form,after:next})
  assert.equal(requests[1].current,'one')
  await forms.page({form,parent:next})
  assert.equal(requests[2].parent,'one')
  await assert.rejects(forms.page({form,after:next,search:'other'}))
  await assert.rejects(forms.page({form,parent:'two'}))
  assert.throws(()=>new Forms(null,'director',{}).get(form))
  await forms.close(form)
  assert.throws(()=>forms.get(form))
})

const descr={structure:[
  {name:'root',field:[{name:'Объект',type:{name:'root.Объект'}}]},
  {name:'root.Объект',field:[
    {name:'Ref',nameRu:'Ссылка',mode:'r',type:{}},
    {name:'Комментарий',type:{length:20}},
    {name:'Posted',nameRu:'Проведен',type:{}},
    {name:'Строки',type:{object:true,name:'root.Объект.Строки'}}
  ]},
  {name:'root.Объект.Строки.item',field:[{name:'Сумма',type:{}}]}
]}
const card={fid:'f',remotekey:'private',props:{v:[{v:['key','old',false,{count:1,item:[{v:[15]}]}]}]}}

test('Card decodes nested rows and prevents direct changes to protected fields',()=>{
  assert.equal(decodeObject(card,descr).Строки.rows[0].Сумма,15)
  for(const changes of [{Ссылка:'other'},{Проведен:true},{Комментарий:5},{Строки:'x'},{Нет:'a'}])
    assert.throws(()=>prepareFields(card,descr,changes))
})

test('Write preview, confirmation, single-use token and response verification',async t=>{
  const previous=process.env.ONEC_WRITE
  t.after(()=>{if(previous===undefined) delete process.env.ONEC_WRITE; else process.env.ONEC_WRITE=previous})
  process.env.ONEC_WRITE='1'
  const forms=new Forms(null,'director',{forms:new Map([['list',{kind:'list',type:'Документ',list:{MainTable:'t'}}]])})
  forms.objectForm=async()=>card
  forms.open=async()=>({...card,props:{v:[{v:['','',false,{count:0}]}]}})
  forms.schema=async()=>descr
  forms.release=async()=>{}
  const calls=[]
  forms.post=async(path,cmd,root)=>{calls.push(root);return {request:{prm:{ret:true}}}}
  const make=()=>prepare(forms,{form:'list',key:'key',operation:'update',changes:{Комментарий:'new'}})
  const {token}=await make()
  assert.equal(calls.length,0)
  await assert.rejects(commit(forms,token,false))
  assert.equal(calls.length,0)
  await commit(forms,token,true)
  assert.deepEqual(calls[0].pchs.structure.v[0],{fields:'1',v:['new']})
  await assert.rejects(commit(forms,token,true))
  const post=await prepare(forms,{form:'list',key:'key',operation:'post'})
  await commit(forms,post.token,true)
  assert.equal(calls[1].prm.param[0].Property[0].Value,'Posting')
  forms.objectForm=async()=>({ ...card,props:{v:[{v:['key','old',true,{count:0}]}]} })
  const unpost=await prepare(forms,{form:'list',key:'key',operation:'unpost'})
  await commit(forms,unpost.token,true)
  assert.equal(calls[2].prm.param[0].Property[0].Value,'UndoPosting')
  const create=await prepare(forms,{form:'list',operation:'create',changes:{Комментарий:'new'}})
  forms.post=async()=>({request:{prm:{ret:false}}})
  await assert.rejects(commit(forms,create.token,true),/не подтвердила/)
  await assert.rejects(commit(forms,create.token,true))
})

test('Report output respects bounds and protects CSV from formula injection',async()=>{
  const forms=new Forms(null,'director',{forms:new Map([['doc',{kind:'report',sheet:{height:3,distributedKey:'key'}}]])})
  forms.post=async(path,cmd,req)=>{
    assert.deepEqual(req.r,[2])
    return {response:{row:[{c:[{t:'=A1'},{t:'-10,23'},{t:'"x"'}]}]}}
  }
  const last=await forms.reportRows({form:'doc',offset:2,format:'csv'})
  assert.equal(last.csv,'"\'=A1";"-10,23";"""x"""')
  assert.equal(last.next,null)
  await assert.rejects(forms.report('test','2026-03-01','2026-02-01'))
})

test('Export uses the 1C session and accepts only temporary files on the demo host',async()=>{
  const forms=new Forms({request:async (role,spec)=>{
    assert.equal(spec.path,'ru/e1cib/tempstorage/00000000-0000-0000-0000-000000000001')
    return {base64:'JVBERi0xLg=='}
  }},'director',{forms:new Map([['doc',{kind:'report',form:{fid:'1'},resultIndex:1}]])})
  let location='https://example.com/other'
  forms.post=async()=>({request:{l:[{location}]}})
  await assert.rejects(forms.exportReport('doc','pdf'),/ссылка/)
  location='e1cib/tempstorage/00000000-0000-0000-0000-000000000001'
  assert.equal((await forms.exportReport('doc','pdf')).mimeType,'application/pdf')
  await assert.rejects(forms.exportReport('doc','xlsx'),/формат/)
})

test('Small reports use inline spreadsheet cells and preserve empty rows',async()=>{
  const sheet={height:3,rowsItem:[{index:0,row:{c:[{t:'Отчет'}]}},{index:1,indexTo:2,row:{}}]}
  const forms=new Forms(null,'director',{forms:new Map([['doc',{kind:'report',sheet}]])})
  assert.deepEqual(await forms.reportRows({form:'doc'}),{rows:[['Отчет'],[],[]],next:null})
})

test('Batch reuses a single form and reads complete pages before changing period',async()=>{
  const {yearPeriods}=await import('./form-tools.js')
  const periods=yearPeriods(2025)
  assert.equal(periods.length,5)
  assert.deepEqual(periods[0],{from:'2025-01-01',to:'2025-12-31'})
  const forms=new Forms({},'director',{})
  let opened=0,closed=0,schemas=0
  forms.open=async()=>({id:++opened})
  forms.schema=async()=>({id:++schemas})
  forms.buildReport=async(form,schema,from,to,organization)=>{
    assert.equal(form.id,1)
    assert.equal(schema.id,1)
    assert.equal(organization,'org')
    return {sheet:{height:101,rowsItem:[{index:100,row:{c:[{t:from},{t:to}]}}]}}
  }
  forms.release=async()=>{closed++}
  await assert.rejects(forms.batch('test',[{from:'2025-02-01',to:'2025-01-01'}]),/Начало периода/)
  const result=await forms.batch('test',periods,'org')
  assert.ok(result.complete)
  assert.deepEqual(result.reports.map(r=>r.rows[100]),periods.map(p=>[p.from,p.to]))
  assert.deepEqual([opened,closed,schemas],[1,1,1])
  assert.equal(forms.state.forms,undefined)
})

test('Batch closes on failure, preserves complete periods only and bounds response size',async()=>{
  const forms=new Forms({},'director',{})
  const periods=['01','02'].map(month=>({from:'2025-'+month+'-01',to:'2025-'+month+'-28'}))
  let closed=0
  forms.open=forms.schema=async()=>({})
  forms.release=async()=>{closed++}
  forms.buildReport=async()=>({sheet:{height:1}})
  let calls=0
  forms.sheetRows=async()=>{
    if(++calls===2) throw Error('failed')
    return {rows:[['ok']]}
  }
  const r=await forms.batch('test',periods)
  assert.equal(r.complete,false)
  assert.equal(r.error,'failed')
  assert.deepEqual(r.remaining,[periods[1]])
  assert.equal(r.reports.length,1)
  forms.sheetRows=async()=>({rows:[['я'.repeat(40000)]]})
  assert.match((await forms.batch('test',periods)).error,/размер/)
  forms.schema=async()=>{throw Error('HTTP 401')}
  await assert.rejects(forms.batch('test',periods),/401/)
  assert.equal(closed,3)
})

test('An empty 1C document is not a successful zero balance',async()=>{
  const forms=new Forms({},'director',{})
  forms.post=async(path,cmd,{prm})=>({request:prm.name==='СформироватьОтчетНаСервере'
    ?{prm:{ret:{Property:[{name:'Статус',Value:'Выполнено'}]}}}
    :{pchs:{structure:{v:[{changes:{fullDocument:{rowsItem:[{index:0,row:{empty:true}}]}}}]}}}})
  await assert.rejects(forms.buildReport({},{structure:[]}),/пустой табличный документ/)
})
