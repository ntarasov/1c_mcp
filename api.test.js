import test from 'node:test'
import assert from 'node:assert/strict'
import { MockAgent } from 'undici'
import { Api, endpoint, root } from './api.js'
import { createServer } from './mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

async function setup(t,methods={}) {
  const agent = new MockAgent()
  agent.disableNetConnect()
  const pool = agent.get(root.origin)
  const api = new Api({profiles:{a:{},b:{}},methods},agent)
  const server = createServer(api)
  const [left,right] = InMemoryTransport.createLinkedPair()
  const client = new Client({name:'test',version:'1'})
  await server.connect(left)
  await client.connect(right)
  t.after(async()=>{
    await client.close()
    await agent.close()
    agent.assertNoPendingInterceptors()
  })
  const call = (name,args={})=>client.callTool({name,arguments:{role:'a',...args}})
  return {api,pool,call,client}
}

const json = {headers:{'content-type':'application/json'}}
const parse = r => {
  assert.ok(!r.isError,r.content[0].text)
  return JSON.parse(r.content[0].text)
}

test('Front methods use per-profile tokens and cookies and clear state',async t=>{
  const {call,pool} = await setup(t,{
    start:{description:'start',verb:'POST',path:'mock/start',capture:{sid:'json:result.id'}},
    list:{description:'list',verb:'POST',path:'mock/list',headers:{'x-session':'$session:sid'},
      body:{page:'$arg:page'},format:'json',readOnly:true},
    admin:{description:'admin',verb:'GET',path:'mock/admin',roles:['b'],readOnly:true}
  })
  pool.intercept({method:'POST',path:'/accounting/mock/start'}).reply(200,{result:{id:'session-a'}},
    {headers:{...json.headers,'set-cookie':'ID=a; Path=/accounting/; Secure; HttpOnly'}})
  pool.intercept({method:'POST',path:'/accounting/mock/list',headers:{cookie:'ID=a','x-session':'session-a'},
    body:'{"page":2}'}).reply(200,{items:[42]},json)
  assert.deepEqual(parse(await call('front_start',{args:{},confirm:true})),{status:200})
  const args = {page:2}
  assert.match((await call('front_list',{role:'b',args})).content[0].text,/session:sid/)
  assert.deepEqual(parse(await call('front_list',{args})).json.items,[42])
  assert.match((await call('front_admin',{args:{}})).content[0].text,/недоступен/)
  parse(await call('reset_session'))
  assert.match((await call('front_list',{args})).content[0].text,/session:sid/)
})

test('OData catalog and pagination',async t=>{
  const {call,pool} = await setup(t)
  pool.intercept({path:'/accounting/odata/standard.odata/$metadata'}).reply(200,
    '<edmx:Edmx><edmx:DataServices><Schema Namespace="Demo"><EntityType Name="Doc"><Key><PropertyRef Name="Ref_Key"/></Key><Property Name="Ref_Key" Type="Edm.Guid"/></EntityType><EntityContainer><EntitySet Name="Document_Счет" EntityType="Demo.Doc"/></EntityContainer></Schema></edmx:DataServices></edmx:Edmx>',
    {headers:{'content-type':'application/xml'}})
  const entity='Document_Счет'
  const schema = parse(await call('odata_catalog',{entity}))
  assert.deepEqual(schema.keys,['Ref_Key'])
  assert.equal(schema.fields[0].type,'Edm.Guid')
  pool.intercept({path:'/accounting/odata/standard.odata/'+encodeURIComponent(entity),
    query:{$format:'json',$filter:'Posted eq true',$top:'3',$skip:'6'}}).reply(200,{value:[{Posted:true}]},json)
  assert.equal(parse(await call('odata_read',{entity,filter:'Posted eq true',top:3,skip:6})).value[0].Posted,true)
})

test('Write and raw tools are opt-in. Confirm and validate before posting',async t=>{
  const disabled = await setup(t)
  const names = (await disabled.client.listTools()).tools.map(t=>t.name)
  assert.ok(!names.includes('odata_write') && !names.includes('web_request'))
  process.env.ONEC_WRITE='1'
  process.env.ONEC_RAW='1'
  const {call,pool} = await setup(t)
  delete process.env.ONEC_WRITE
  delete process.env.ONEC_RAW
  const key='12345678-1234-4123-a123-123456789abc'
  const args={operation:'post',entity:'Document_Test',key}
  assert.ok((await call('odata_write',args)).isError)
  pool.intercept({method:'POST',path:"/accounting/odata/standard.odata/Document_Test(guid'"+key+"')/Post",
    query:{$format:'json'}}).reply(204,'')
  assert.equal(parse(await call('odata_write',{...args,confirm:true})).status,204)
  pool.intercept({method:'POST',path:'/accounting/mock/binary',body:b=>Buffer.from(b).toString()==='abc'}).reply(200,Buffer.from('xyz'))
  assert.equal(parse(await call('web_request',{verb:'POST',path:'mock/binary',format:'base64',body:'YWJj',confirm:true})).base64,'eHl6')
})

test('Origin restrictions, redirects and denied access',async t=>{
  for (const p of ['https://other.ru','//other','../foo','a/%2e%2e','a\\b','/']) assert.throws(()=>endpoint(p))
  const {pool,call} = await setup(t)
  for (const status of [302,403]) {
    pool.intercept({path:'/accounting/ru/'}).reply(status,'sensitive',{headers:{location:'https://other.ru'}})
    const result = await call('web_start')
    assert.ok(result.isError)
    assert.equal(result.content[0].text,'1С HTTP '+status)
  }
})

test('HAR import retains structure and drops payloads, query values and credentials',async()=>{
  const {fromHar} = await import('./har.js')
  const config = fromHar({log:{entries:[
    {request:{url:'https://example.com/',method:'GET'}},
    {request:{url:root.href+'mock?sid=hidden',method:'POST',
      headers:[{name:'Cookie',value:'hidden'},{name:'X-Session',value:'hidden'}],
      postData:{mimeType:'application/json',text:'hidden'}}}
  ]}})
  assert.equal(Object.keys(config.methods).length,1)
  assert.ok(!JSON.stringify(config).includes('hidden'))
  assert.equal(config.methods.request_1.query.sid,'$arg:q0')
})

test('1C login screen obtains the version, auth settings and offered users',async t=>{
  const {pool,call}=await setup(t)
  pool.intercept({path:'/accounting/ru/'}).reply(200,'var VERSION="8.3.27.1719";var E1CIB="e1cib";',{headers:{'content-type':'text/html'}})
  pool.intercept({method:'POST',path:'/accounting/ru/e1cib/additionalAuthSettings?version=1&sysver=8.3.27.1719'})
    .reply(200,{lcinfo:{authTypes:['standard']}},json)
  pool.intercept({path:'/accounting/ru/e1cib/users'}).reply(200,'\uFEFFПервый\r\nВторой\r\n',{headers:{'content-type':'text/plain'}})
  assert.deepEqual(parse(await call('web_users')),{version:'8.3.27.1719',users:['Первый','Второй'],authTypes:['standard']})
})

test('HTML POST form keeps hidden state private and scoped, rejects external actions and replay',async t=>{
  const {call,pool}=await setup(t)
  const html={headers:{'content-type':'text/html; charset=utf-8'}}
  pool.intercept({path:'/accounting/ru/'}).reply(200,`
    <script src="client.js?v=hidden"></script>
    <form method="post" action="login">
      <input type="hidden" name="csrf" value="hidden">
      <select name="user"><option value="1">Бухгалтер</option></select>
    </form>
    <form method="post" action="https://other.ru"></form>`,html)
  const page=parse(await call('web_inspect'))
  assert.ok(!JSON.stringify(page).includes('hidden'))
  assert.equal(page.forms[0].fields[0].options[0].label,'Бухгалтер')
  assert.equal(page.forms[1].supported,false)
  const input={id:page.forms[0].id,values:{user:'1'},confirm:true}
  assert.ok((await call('web_submit',{...input,role:'b'})).isError)
  assert.ok((await call('web_submit',{...input,values:{user:'2'}})).isError)
  pool.intercept({method:'POST',path:'/accounting/ru/login',body:'csrf=hidden&user=1'})
    .reply(200,'<title>Рабочий стол</title>',html)
  assert.equal(parse(await call('web_submit',input)).title,'Рабочий стол')
  assert.ok((await call('web_submit',input)).isError)
})

test('Dialog state gates methods, projects visible response and expires after answer',async t=>{
  const {call,pool}=await setup(t,{
    open:{description:'open',verb:'GET',path:'mock/open',readOnly:true,
      capture:{dialog:'json:id'},output:{message:'json:prompt'}},
    answer:{description:'answer',verb:'POST',path:'mock/answer',requires:['dialog'],
      body:{id:'$session:dialog',choice:'$arg:choice'},format:'json',clear:['dialog']}
  })
  assert.deepEqual(parse(await call('web_commands')),['front_open'])
  const args={args:{choice:'yes'},confirm:true}
  assert.ok((await call('front_answer',args)).isError)
  pool.intercept({path:'/accounting/mock/open'}).reply(200,{id:5,prompt:'Продолжить?'},json)
  assert.deepEqual(parse(await call('front_open',{args:{}})),{status:200,output:{message:'Продолжить?'}})
  assert.deepEqual(parse(await call('web_commands')),['front_open','front_answer'])
  pool.intercept({path:'/accounting/mock/answer',method:'POST',body:'{"id":5,"choice":"yes"}'}).reply(204,'')
  assert.equal(parse(await call('front_answer',args)).status,204)
  assert.deepEqual(parse(await call('web_commands')),['front_open'])
})

test('OData Basic uses profile credentials only for OData and requires explicit password',async t=>{
  const {api,pool}=await setup(t)
  api.config.profiles.a={odataUser:'ONEC_TEST_USER',odataPassword:'ONEC_TEST_PASSWORD'}
  process.env.ONEC_TEST_USER='Пользователь'
  t.after(()=>{delete process.env.ONEC_TEST_USER;delete process.env.ONEC_TEST_PASSWORD})
  const request = {path:'odata/standard.odata/',verb:'GET',readOnly:true}
  await assert.rejects(api.request('a',request),/odataPassword/)
  process.env.ONEC_TEST_PASSWORD=''
  pool.intercept({path:'/accounting/odata/standard.odata/',headers:{
    authorization:'Basic '+Buffer.from('Пользователь:').toString('base64')
  }}).reply(200,{value:[]},json)
  assert.equal((await api.request('a',request)).status,200)
  pool.intercept({path:'/accounting/ru/',headers:h=>!h.authorization}).reply(200,'')
  assert.equal((await api.request('a',{...request,path:'ru/'})).status,200)
})

test('1C JSON supports undefined tokens without evaluating code or modifying strings', async()=>{
  const {parseWebJSON}=await import('./api.js')
  assert.deepEqual(parseWebJSON('{"a":undefined,"b":"undefined","c":[undefined,1]}'),
    {a:null,b:'undefined',c:[null,1]})
  assert.throws(()=>parseWebJSON('{"a":process.exit()}'))
})

test('Menu scopes commands and authenticated requests to the selected account',async t=>{
  const {Menu}=await import('./menu.js')
  const agent=new MockAgent()
  agent.disableNetConnect()
  const pool=agent.get(root.origin)
  const menu=new Menu(agent)
  t.after(async()=>{ await agent.close();agent.assertNoPendingInterceptors() })
  const state={
    start:{userName:'test',foVer:'f',subsystemsPanelVer:'p'},
    info:{rolesID:'r',assemblyVersion:'v',langs:{current:'ru'}},version:'8.3.27.1719',
    sections:[{id:'sales',title:'Продажи'}],cache:new Map(),sequence:0
  }
  menu.states.set('seller',state)
  menu.api.sessions.set('seller',{jar:new (await import('tough-cookie')).CookieJar(),values:new Map([['vrs','test-session']])})
  const headers={'vrs-session':'test-session'}
  pool.intercept({path:/^\/accounting\/ru\/e1cib\/cmi\/commands\?/,headers}).reply(200,{response:{
    section:[{text:'Документы',group:[{text:'Продажи',command:[
      {id:'1',text:'Акт',include:true},{id:'2',text:'Скрыто',include:false}
    ]}]}]
  }},json)
  await assert.rejects(menu.list('seller','Администрирование','',0,10),/Нет раздела/)
  assert.equal((await menu.list('seller','Продажи','АКТ',0,10)).total,1)
  await assert.rejects(menu.describe('seller','sales','2'),/Команды нет/)
  assert.equal((await menu.list('seller','sales','',0,10)).commands[0].category,'Документы')
  const spec={verb:'POST',path:'ru/e1cib/logForm',body:{root:{}},format:'json'}
  assert.throws(()=>menu.custom('seller',spec,{},false),/подтверждение/)
  pool.intercept({path:'/accounting/ru/e1cib/logForm',method:'POST',headers:{...headers,pragma:'sync=1'}})
    .reply(200,{response:{name:'Example',internal:42}},json)
  const result=await menu.custom('seller',{...spec,output:{form:'json:response.name'}},{},true)
  assert.deepEqual(result,{status:200,output:{form:'Example'}})
  pool.intercept({path:'/accounting/ru/e1cib/logout',method:'POST',headers}).reply(200,'')
  assert.deepEqual(await menu.logout('seller'),{closed:true})
  assert.ok(!menu.api.sessions.has('seller'))
})

test('Menu orders requests and logout per role and recovers after failure',async()=>{
  const {Menu}=await import('./menu.js')
  const menu=new Menu(new MockAgent())
  for(const role of ['director','seller']) menu.states.set(role,{cache:new Map()})
  const events=[]
  const gate=Promise.withResolvers()
  menu.closeSession=async role=>events.push('logout '+role)
  const first=menu.run('director',async()=>{
    events.push('first')
    await gate.promise
    throw Error('failed')
  })
  const next=menu.run('director',()=>events.push('next'))
  const logout=menu.logout('director')
  await menu.run('seller',()=>events.push('seller'))
  assert.deepEqual(events,['first','seller'])
  gate.resolve()
  await assert.rejects(first,/failed/)
  await Promise.all([next,logout])
  assert.deepEqual(events,['first','seller','next','logout director'])
  assert.equal(menu.tails.size,0)
  await menu.api.dispatcher.close()
})
