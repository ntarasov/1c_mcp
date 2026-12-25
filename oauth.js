import {mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash,randomBytes} from 'node:crypto'
import {InvalidClientMetadataError,InvalidGrantError,InvalidScopeError,InvalidTargetError,InvalidTokenError,InvalidRequestError} from '@modelcontextprotocol/sdk/server/auth/errors.js'
import {consumeCode} from './connect.js'

export const scope='demo.read'
const callbacks=new Set([
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://platform.openai.com/apps-manage/oauth'
])
// New ChatGPT connections can use a connection-specific callback ID.
// Allow one unreserved path segment only, with no query, fragment or extra path.
function allowedCallback(uri) {
  return callbacks.has(uri) || (typeof uri==='string' &&
    /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/.test(uri))
}
const random=()=>randomBytes(32).toString('base64url')
const now=()=>Math.floor(Date.now()/1000)

// Persist token digests only. Never write raw tokens, approval codes or 1C sessions.
const digest=value=>createHash('sha256').update(value).digest('hex')
function registrations(resource,dir) {
  const clients=new Map(),access=new Map(),refresh=new Map()
  if(!dir) return {clients,access,refresh,save(){}}
  const key=createHash('sha256').update(resource.href).digest('hex')
  const file=join(dir,'clients-'+key+'.json')
  mkdirSync(dir,{recursive:true,mode:0o700})
  let rows=[]
  try {
    rows=JSON.parse(readFileSync(file,'utf8'))
  } catch(error) {
    if(error.code!=='ENOENT') throw new Error('Не удалось прочитать регистрации OAuth')
  }
  // Older versions stored just the client array.
  const stored=Array.isArray(rows)?{clients:rows}:rows
  for(const {client,expires} of stored.clients) {
    if(expires>now() && client.redirect_uris.length && client.redirect_uris.every(allowedCallback))
      clients.set(client.client_id,{client,expires})
  }
  for(const [name,map] of Object.entries({access,refresh})) {
    for(const [hash,record] of stored[name]??[]) {
      if(record.expires>now() && clients.has(record.clientId)) map.set(hash,record)
    }
  }
  function save() {
    const tmp=file+'.'+random()
    writeFileSync(tmp,JSON.stringify({clients:[...clients.values()],access:[...access],refresh:[...refresh]}),{mode:0o600,flag:'wx'})
    renameSync(tmp,file)
  }
  if(stored.clients.length!==clients.size || (stored.access?.length??0)!==access.size ||
     (stored.refresh?.length??0)!==refresh.size) save()
  return {clients,access,refresh,save}
}

export function oauth(resource,approve=consumeCode,stateDir) {
  const tunnel=Boolean(process.env.CODESPACE_NAME) && resource.protocol==='https:'
  const cookieName='__Host-onec-consent'
  const cookieOptions={secure:true,httpOnly:true,sameSite:'strict',path:'/'}
  const {clients,access,refresh,save}=registrations(resource,stateDir)
  const pending=new Map(),codes=new Map()
  function sweep() {
    const count=clients.size+access.size+refresh.size
    for(const map of [clients,pending,codes,access,refresh])
      for(const [id,value] of map) if(value.expires<=now()) map.delete(id)
    if(count!==clients.size+access.size+refresh.size) {
      try { save() } catch { console.error('Не удалось удалить истёкшие регистрации OAuth с диска') }
    }
  }
  function validate(requested,scopes) {
    if (requested && requested.href!==resource.href) throw new InvalidTargetError('Wrong resource')
    if (scopes?.some(s=>s!==scope)) throw new InvalidScopeError('Unsupported scope')
  }
  function grant(map,client,key) {
    const record=map.get(key)
    if(!record || record.expires<=now() || record.clientId!==client.client_id) throw new InvalidGrantError('Invalid or expired grant')
    return record
  }
  function tokens(clientId,owner=random(),previous) {
    const access_token=random(), refresh_token=random()
    const a=digest(access_token),r=digest(refresh_token)
    const old=refresh.get(previous)
    if(old) refresh.delete(previous)
    access.set(a,{clientId,owner,expires:now()+3600})
    refresh.set(r,{clientId,owner,expires:now()+86400})
    try { save() } catch(error) {
      access.delete(a)
      refresh.delete(r)
      if(old) refresh.set(previous,old)
      throw error
    }
    return {access_token,refresh_token,scope,token_type:'Bearer',expires_in:3600}
  }
  const provider={
    clientsStore:{
      getClient(id) { sweep();return clients.get(id)?.client },
      registerClient(client) {
        sweep()
        if (!client.redirect_uris.length || !client.redirect_uris.every(allowedCallback) ||
            !['none','client_secret_post',undefined].includes(client.token_endpoint_auth_method) || clients.size>=200)
          throw new InvalidClientMetadataError('Only ChatGPT OAuth callbacks are supported')
        clients.set(client.client_id,{client,expires:now()+86400*30})
        try { save() } catch(error) {
          clients.delete(client.client_id)
          throw error
        }
        return client
      }
    },
    authorize(client,params,res) {
      sweep()
      validate(params.resource,params.scopes)
      if(!allowedCallback(params.redirectUri) || !/^[\w-]{43}$/.test(params.codeChallenge) || pending.size>=100)
        throw new InvalidRequestError('Invalid authorization request')
      const id=random()
      const nonce=tunnel?random():undefined
      if(tunnel) res.cookie(cookieName,nonce,{...cookieOptions,maxAge:300000})
      pending.set(id,{...params,nonce,clientId:client.client_id,expires:now()+300})
      res.set({'Content-Security-Policy':"default-src 'none'; form-action 'self' https://chatgpt.com https://platform.openai.com; frame-ancestors 'none'; base-uri 'none'",
        'Referrer-Policy':'same-origin','Cache-Control':'no-store'})
      res.type('html').send(`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Подключение демо 1С</title><h1>Подключить демо 1С к ChatGPT?</h1>
<p>ChatGPT получит доступ к чтению данных и выгрузке отчётов всех трёх демонстрационных пользователей.</p>
<p>Форма действительна 5 минут. Выполните <code>npm run connect</code> во втором терминале своего Codespace. Вставьте последнюю строку без пробелов.</p>
<form action="/approve" method="post"><input type="hidden" name="id" value="${id}">
<label>Одноразовый код <input type="password" name="code" required autocomplete="off"></label>
<button>Разрешить чтение</button></form></html>`)
    },
    challengeForAuthorizationCode(client,code) {
      return grant(codes,client,code).codeChallenge
    },
    exchangeAuthorizationCode(client,code,verifier,redirectUri,requested) {
      const row=grant(codes,client,code)
      validate(requested)
      if(redirectUri!==row.redirectUri) throw new InvalidGrantError('Incorrect callback')
      codes.delete(code)
      return tokens(row.clientId)
    },
    exchangeRefreshToken(client,token,scopes,requested) {
      const key=digest(token)
      const row=grant(refresh,client,key)
      validate(requested,scopes)
      return tokens(row.clientId,row.owner,key)
    },
    verifyAccessToken(token) {
      const row=access.get(digest(token))
      if(!row || row.expires<=now()) throw new InvalidTokenError('Invalid access token')
      return {token,clientId:row.clientId,expiresAt:row.expires,resource,scopes:[scope],extra:{owner:row.owner}}
    }
  }
  function consent(req,res) {
    const row=pending.get(req.body?.id)
    res.set('Cache-Control','no-store')
    const reject=message=>res.status(403).type('text').send(message)
    if(!row || row.expires<=now())
      return reject('Форма истекла или уже использована. Начните подключение заново в ChatGPT.')
    // Codespaces may rewrite Origin. Require both browser Fetch Metadata and
    // an independent host-only nonce from this exact authorization page.
    const site=req.get('sec-fetch-site')
    const samePage=tunnel && site==='same-origin' &&
      req.get('cookie')?.split(';').some(pair=>pair.trim()===cookieName+'='+row.nonce)
    if((site && site!=='same-origin') || (req.get('origin')!==resource.origin && !samePage))
      return reject('Не удалось подтвердить источник формы. Разрешите cookie и откройте подключение заново в том же браузере.')
    const value=req.body.code
    if(typeof value!=='string' || !approve(value.trim()))
      return reject('Код не подошёл или истёк. Вернитесь к форме и выполните npm run connect во втором терминале этого Codespace.')
    if(tunnel) res.clearCookie(cookieName,cookieOptions)
    pending.delete(req.body.id)
    const code=random()
    codes.set(code,{...row,expires:now()+60})
    const dest=new URL(row.redirectUri)
    dest.searchParams.set('code',code)
    if (row.state) dest.searchParams.set('state',row.state)
    res.set('Cache-Control','no-store').redirect(303,dest.href)
  }
  return {provider,consent,sweep}
}
