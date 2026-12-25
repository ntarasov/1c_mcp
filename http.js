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

export function application(issuer=origin(),approve,stateDir) {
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
  app.use('/mcp',(req,res,next)=>{
    const source=req.get('origin')
    if(source && ![issuer,'https://chatgpt.com','https://platform.openai.com'].includes(source))
      return res.sendStatus(403)
    res.set('Cache-Control','no-store')
    next()
  },requireBearerAuth({verifier:provider,requiredScopes:[scope],expectedResource:resource,
    resourceMetadataUrl:getOAuthProtectedResourceMetadataUrl(resource)}))
  app.post('/mcp',express.json({limit:'256kb'}),async(req,res)=>{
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
      // ChatGPT can use fresh HTTP connections for successive calls to the same form.
      const server=createServer(api,{remoteMenu:session.menu})
      const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
      try {
        await server.connect(transport)
        await transport.handleRequest(req,res,req.body)
      } finally { await server.close() }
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
  const {app,close}=application(origin(),undefined,state)
  const server=app.listen(3000,'127.0.0.1',()=>{
    console.log(origin()+'/mcp')
    console.log('Для получения одноразового кода выполните npm run connect во втором терминале.')
  })
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>server.close(()=>void close()))
}
