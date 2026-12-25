import {readFileSync,mkdtempSync,statSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes,createHash} from 'node:crypto'
import {once} from 'node:events'
import {Client} from '@modelcontextprotocol/sdk/client/index.js'
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {application} from './http.js'
import {origin} from './connect.js'

test('Codespaces public origin uses the assigned name and forwarding domain',()=>{
  assert.equal(origin({CODESPACE_NAME:'blue-sky',GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN:'app.github.dev'}),
    'https://blue-sky-3000.app.github.dev')
})

test('Codespaces trusts only the local forwarding hop for OAuth rate limits',async t=>{
  const previous=process.env.CODESPACE_NAME
  t.after(()=>{
    if(previous===undefined) delete process.env.CODESPACE_NAME
    else process.env.CODESPACE_NAME=previous
  })
  delete process.env.CODESPACE_NAME
  const local=application()
  assert.equal(local.app.get('trust proxy'),false)
  await local.close()
  process.env.CODESPACE_NAME='blue-sky'
  const {app,close}=application()
  const trust=app.get('trust proxy fn')
  assert.equal(trust('192.0.2.1',0),false)
  assert.equal(trust('127.0.0.1',1),false)
  app.get('/test-ip',(req,res)=>res.send(req.ip))
  const server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{server.close();await close()})
  const base='http://127.0.0.1:'+server.address().port
  const headers={'X-Forwarded-For':'192.0.2.1, 198.51.100.2'}
  assert.equal(await (await fetch(base+'/test-ip',{headers})).text(),'198.51.100.2')
  const errors=t.mock.method(console,'error',()=>{})
  const response=await fetch(base+'/register',{method:'POST',headers:{...headers,'Content-Type':'application/json'},
    body:JSON.stringify({redirect_uris:['https://chatgpt.com/connector_platform_oauth_redirect'],token_endpoint_auth_method:'none'})})
  assert.equal(response.status,201)
  assert.equal(errors.mock.callCount(),0)
})

test('OAuth, PKCE, read-only MCP, refresh rotation and connection isolation',async t=>{
  const previous=process.env.CODESPACE_NAME
  process.env.CODESPACE_NAME='blue-sky'
  t.after(()=>{
    if(previous===undefined) delete process.env.CODESPACE_NAME
    else process.env.CODESPACE_NAME=previous
  })
  const issuer='https://blue-sky-3000.app.github.dev'
  const code=randomBytes(24).toString('base64url')
  const lines=[]
  const dir=mkdtempSync(join(tmpdir(),'one-c-tokens-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const {app,close}=application(issuer,v=>v===code,dir,line=>lines.push(line))
  const server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port
  t.after(async()=>{server.close();await close()})
  const request=(path,options={})=>fetch(base+path,{redirect:'manual',...options})
  const anonymous=new Client({name:'catalog-test',version:'1'})
  t.after(()=>anonymous.close())
  await anonymous.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp')))
  const catalog=await anonymous.listTools()
  assert.equal(catalog.tools.length,15)
  for(const tool of catalog.tools) {
    for(const field of Object.values(tool.inputSchema.properties)) {
      if(field.pattern) assert.doesNotMatch(field.pattern,/\\[pP]\{/,tool.name)
    }
  }
  assert.ok(catalog.tools.every(tool=>tool._meta.securitySchemes[0].type==='oauth2'
    && tool._meta.securitySchemes[0].scopes[0]==='demo.read'))
  assert.ok(lines.includes('[1C] POST /mcp tools/list 200'))
  const rpc=body=>request('/mcp',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify(body)})
  const call={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'demo_sections',arguments:{account:'seller'}}}
  assert.equal((await rpc([{jsonrpc:'2.0',method:'tools/list',id:2},call])).status,401)
  const denied=await rpc(call)
  assert.equal(denied.status,401)
  assert.ok(denied.headers.get('www-authenticate').includes(issuer+'/.well-known/oauth-protected-resource/mcp'))
  assert.equal((await (await request('/.well-known/oauth-protected-resource/mcp')).json()).resource,issuer+'/mcp')
  assert.deepEqual(await (await request('/.well-known/oauth-protected-resource')).json(),
    await (await request('/.well-known/oauth-protected-resource/mcp')).json())
  const metadata=await (await request('/.well-known/oauth-authorization-server')).json()
  assert.equal(metadata.registration_endpoint,issuer+'/register')
  const register=uri=>request('/register',{method:'POST',headers:{'Content-Type':'application/json'},
    body:JSON.stringify({redirect_uris:[uri],token_endpoint_auth_method:'none',client_name:'test'})})
  assert.equal((await register('https://example.com/callback')).status,400)
  assert.equal((await register('https://chatgpt.com/connector_platform_oauth_redirect')).status,201)
  const redirect_uri='https://chatgpt.com/connector/oauth/callback_123-abc'
  for (const bad of [redirect_uri+'/extra',redirect_uri+'?next=evil',redirect_uri+'#fragment',
    redirect_uri.replace('.com/','.com.example.org/'),redirect_uri.replace('https:', 'http:'),
    redirect_uri.replace('callback_123-abc','%2F')]) {
    assert.equal((await register(bad)).status,400)
  }
  const {client_id}=await (await register(redirect_uri)).json()
  assert.ok(client_id)
  async function connect(proxy=false) {
    const verifier=randomBytes(32).toString('base64url')
    const query=new URLSearchParams({client_id,redirect_uri,resource:issuer+'/mcp',state:'test',
      response_type:'code',code_challenge_method:'S256',scope:'demo.read',
      code_challenge:createHash('sha256').update(verifier).digest('base64url')})
    const page=await request('/authorize?'+query)
    const cookie=page.headers.get('set-cookie').split(';')[0]
    assert.match(cookie,/^__Host-onec-consent=/)
    const html=await page.text()
    const id=html.match(/name="id" value="([^"]+)"/)?.[1]
    assert.ok(id)
    const allow=(value,source=issuer,extra={})=>request('/approve',{method:'POST',headers:{Origin:source,...extra},body:new URLSearchParams({code:value,id})})
    assert.equal((await allow('invalid')).status,403)
    assert.equal((await allow(code,'https://other.invalid')).status,403)
    const local='http://localhost:3000'
    const forwarded={'Sec-Fetch-Site':'same-origin',Cookie:cookie}
    assert.equal((await allow(code,local,{'Sec-Fetch-Site':'same-origin'})).status,403)
    assert.equal((await allow(code,local,{...forwarded,Cookie:cookie+'x'})).status,403)
    assert.equal((await allow(code,local,{...forwarded,'Sec-Fetch-Site':'cross-site'})).status,403)
    const redirect=proxy?await allow(' '+code+' ',local,forwarded):await allow(code)
    assert.equal(redirect.status,303)
    assert.equal((await allow(code)).status,403)
    const result=new URL(redirect.headers.get('location'))
    assert.equal(result.origin+result.pathname,redirect_uri)
    assert.equal(result.searchParams.get('state'),'test')
    const token=(data)=>request('/token',{method:'POST',body:new URLSearchParams({client_id,resource:issuer+'/mcp',...data})})
    const exchange=code_verifier=>token({grant_type:'authorization_code',code:result.searchParams.get('code'),code_verifier,redirect_uri})
    assert.equal((await exchange('a'.repeat(43))).status,400)
    const auth=await (await exchange(verifier)).json()
    assert.ok(auth.access_token)
    assert.equal((await exchange(verifier)).status,400)
    const refresh=()=>token({grant_type:'refresh_token',refresh_token:auth.refresh_token})
    const newAuth=await (await refresh()).json()
    assert.ok(newAuth.access_token)
    assert.equal((await refresh()).status,400)
    return {newAuth,old:auth.refresh_token}
  }
  const {newAuth,old}=await connect(true)
  const access=newAuth.access_token
  const stored=readFileSync(join(dir,readdirSync(dir)[0]),'utf8')
  for(const value of [access,newAuth.refresh_token,old,code]) assert.ok(!stored.includes(value))
  const {oauth}=await import('./oauth.js')
  const reload=()=>oauth(new URL(issuer+'/mcp'),undefined,dir).provider
  const restored=reload()
  assert.equal(restored.verifyAccessToken(access).clientId,client_id)
  const registration=restored.clientsStore.getClient(client_id)
  assert.throws(()=>restored.exchangeRefreshToken(registration,old))
  const rotated=restored.exchangeRefreshToken(registration,newAuth.refresh_token)
  assert.throws(()=>reload().exchangeRefreshToken(registration,newAuth.refresh_token))
  assert.equal(reload().verifyAccessToken(rotated.access_token).clientId,client_id)
  const authorization='Bearer '+access
  assert.equal((await request('/mcp',{headers:{authorization,origin:'https://other.invalid'}})).status,403)
  const client=new Client({name:'one-c-http-test',version:'1'})
  t.after(()=>client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{authorization}}}))
  const {tools}=await client.listTools()
  assert.deepEqual(tools,catalog.tools)
  const invalid=await client.callTool({name:'demo_list_open',
    arguments:{account:'seller',type:'Справочник',name:'Некорректное.Имя'}})
  assert.ok(invalid.isError)
  assert.match(invalid.content[0].text,/Invalid arguments/i)
  assert.ok(tools.some(t=>t.name==='demo_sections'))
  assert.ok(tools.every(t=>t.name.startsWith('demo_') && t.annotations.readOnlyHint && !['demo_commit','demo_prepare'].includes(t.name)))
  if(process.env.TEST_BATCH_LIVE==='1') {
    try {
      const result=await client.callTool({name:'demo_report_batch',arguments:{account:'director',year:2025}})
      assert.ok(!result.isError,result.isError?result.content[0].text:undefined)
      const batch=JSON.parse(result.content[0].text)
      assert.ok(batch.complete,batch.error)
      assert.equal(batch.reports.length,5)
      batch.reports.forEach(({rows},i)=>{
        assert.ok(rows[1][0].includes(i?i+' квартал 2025':'за 2025'))
        assert.equal(rows.at(-1)[0],'Итого')
      })
    } finally {await client.callTool({name:'demo_logout',arguments:{account:'director'}})}
  }
  if(process.env.TEST_HTTP_LIVE==='1') {
    const run=async(name,args)=>{
      const result=await client.callTool({name,arguments:{account:'seller',...args}})
      assert.ok(!result.isError,result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    try {
      const {form}=await run('demo_list_open',{type:'Справочник',name:'Контрагенты'})
      assert.ok((await run('demo_rows',{form,limit:1})).rows.length)
      await run('demo_close',{form})
    } finally { await run('demo_logout',{}) }
  }
})

test('OAuth client survives restart on the same issuer only',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'one-c-test-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const issuer='https://blue-sky-3000.app.github.dev'
  async function start(host) {
    const {app,close}=application(host,undefined,dir)
    const server=app.listen(0,'127.0.0.1')
    await once(server,'listening')
    const base='http://127.0.0.1:'+server.address().port
    return {base,async stop(){server.close();await close()}}
  }
  const redirect_uri='https://chatgpt.com/connector/oauth/persistence-test'
  const first=await start(issuer)
  let client_id
  try {
    const response=await fetch(first.base+'/register',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({redirect_uris:[redirect_uri],token_endpoint_auth_method:'client_secret_post'})})
    assert.equal(response.status,201)
    client_id=(await response.json()).client_id
    assert.ok(client_id)
    assert.equal(statSync(join(dir,readdirSync(dir)[0])).mode & 0o777,0o600)
  } finally {await first.stop()}
  for(const host of [issuer,'https://different.example.org']){
    const next=await start(host)
    try {
      const query=new URLSearchParams({client_id,redirect_uri,response_type:'code',
        code_challenge_method:'S256',code_challenge:randomBytes(32).toString('base64url')})
      const r=await fetch(next.base+'/authorize?'+query,{redirect:'manual'})
      if(host===issuer) {
        assert.equal(r.status,200)
        assert.match(await r.text(),/action="\/approve"/)
      } else {
        assert.equal(r.status,400)
        assert.equal((await r.json()).error,'invalid_client')
      }
    } finally {await next.stop()}
  }
})

test('connection diagnostics exclude secrets, URLs and arbitrary parameters',async t=>{
  const lines=[]
  const {app,close}=application('https://example.org',undefined,undefined,line=>lines.push(line))
  const server=app.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{server.close();await close()})
  const base='http://127.0.0.1:'+server.address().port
  await fetch(base+'/token?state=private',{method:'POST',
    body:new URLSearchParams({client_id:'private',client_secret:'private',code:'private'})})
  await fetch(base+'/mcp',{method:'POST',headers:{authorization:'Bearer private'},body:'private'})
  assert.deepEqual(lines,['[1C] POST /token 400 invalid_client','[1C] POST /mcp 401 invalid_token'])
})
