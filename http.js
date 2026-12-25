import express from 'express'
import {pathToFileURL} from 'node:url'
import {mcpAuthRouter,getOAuthProtectedResourceMetadataUrl} from '@modelcontextprotocol/sdk/server/auth/router.js'
import {requireBearerAuth} from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js'
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {createServer} from './mcp.js'
import {Menu} from './menu.js'
import {Api} from './api.js'
import {origin,state} from './connect.js'
import {oauth,scope} from './oauth.js'

// Only emit fixed labels. URLs, OAuth parameters and tool arguments are private.
const stages=new Set(['/register','/authorize','/approve','/token','/mcp'])
const methods=new Set(['initialize','notifications/initialized','tools/list','tools/call'])
const failures=new Set(['invalid_request','invalid_client','invalid_grant','invalid_target',
  'invalid_scope','invalid_token','invalid_client_metadata','server_error','unsupported_grant_type'])

function diagnostics(log) {
  return (req,res,next)=>{
    const path=req.path
    if(!stages.has(path)) return next()
    let failure=''
    const json=res.json
    res.json=function(body) {
      if(failures.has(body?.error)) failure=body.error
      return json.call(this,body)
    }
    res.once('finish',()=>{
      const action=path==='/mcp' && methods.has(req.body?.method)?req.body.method:''
      const reason=path==='/mcp' && res.statusCode===403?'origin_rejected':failure
      log(['[1C]',req.method,path,action,res.statusCode,reason].filter(Boolean).join(' '))
    })
    next()
  }
}

export function application(issuer=origin(),approve,stateDir,log) {
  const app=express()
  const resource=new URL('/mcp',issuer)
  const {provider,consent,sweep}=oauth(resource,approve,stateDir)
  const sessions=new Map()
  const api=new Api({profiles:{demo:{}},methods:{},publicDemo:true})
  const ttl=30*60*1000
  const cleanup=setInterval(()=>{
    sweep()
    for(const [key,session] of sessions) {
      if(!session.active && session.last<Date.now()-ttl) {
        sessions.delete(key)
        void session.menu.close()
      }
    }
  },60000).unref()

  // Codespaces forwards to the IPv4 loopback listener. Trust only that hop.
  if (process.env.CODESPACE_NAME) {
    app.set('trust proxy',(ip,hop)=>hop===0 && ip==='127.0.0.1')
  }
  app.disable('x-powered-by')
  if(log) app.use(diagnostics(log))
  app.get('/healthz',(_req,res)=>res.json({service:'one-c-mcp',ok:true}))
  // Some clients start discovery at the origin before checking the /mcp challenge.
  app.get('/.well-known/oauth-protected-resource',(req,res,next)=>{
    req.url=new URL(getOAuthProtectedResourceMetadataUrl(resource)).pathname
    next()
  })
  app.use(mcpAuthRouter({
    provider,issuerUrl:new URL(issuer),resourceServerUrl:resource,
    scopesSupported:[scope],resourceName:'1C Accounting Demo'
  }))
  app.post('/approve',express.urlencoded({extended:false,limit:'2kb'}),consent)
  const authenticate=requireBearerAuth({verifier:provider,requiredScopes:[scope],expectedResource:resource,
    resourceMetadataUrl:getOAuthProtectedResourceMetadataUrl(resource)})
  const discovery=new Set(['initialize','notifications/initialized','ping','tools/list'])
  async function respond(req,res,remoteMenu) {
    const server=createServer(api,{remoteMenu,oauthScope:scope})
    const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
    try {
      await server.connect(transport)
      await transport.handleRequest(req,res,req.body)
    } finally { await server.close() }
  }
  app.use('/mcp',(req,res,next)=>{
    const source=req.get('origin')
    if(source && ![issuer,'https://chatgpt.com','https://platform.openai.com'].includes(source))
      return res.sendStatus(403)
    res.set('Cache-Control','no-store')
    next()
  },express.json({limit:'256kb'}),async(req,res,next)=>{
    // Discovery has no Menu instance, session or access to the 1C backend.
    if(req.method==='POST' && !req.get('authorization') && !Array.isArray(req.body)
      && discovery.has(req.body?.method)) return respond(req,res,Object.freeze({}))
    return authenticate(req,res,next)
  })
  app.post('/mcp',async(req,res)=>{
    const owner=req.auth.extra.owner
    let session=sessions.get(owner)
    if(!session) {
      if(sessions.size>=20) return res.sendStatus(503)
      session={menu:new Menu(api.dispatcher),active:0,last:Date.now()}
      sessions.set(owner,session)
    }
    if(session.active>=4) return res.sendStatus(429)
    session.active++
    try {
      await respond(req,res,session.menu)
    } finally {session.active--;session.last=Date.now()}
  })
  app.all('/mcp',(_req,res)=>res.set('Allow','POST').sendStatus(405))
  app.use((err,req,res,next)=>{
    if(res.headersSent) return next(err)
    res.sendStatus(err.status===400?400:500)
  })
  return {app,async close(){
    clearInterval(cleanup)
    await Promise.allSettled([...sessions.values()].map(s=>s.menu.close()))
    await api.dispatcher.close()
  }}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const {app,close}=application(origin(),undefined,state,process.env.ONEC_DEBUG_AUTH==='1'?console.log:undefined)
  const server=app.listen(3000,'127.0.0.1',()=>{
    console.log(origin()+'/mcp')
    console.log('Для получения одноразового кода выполните npm run connect во втором терминале.')
  })
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>server.close(()=>void close()))
}
