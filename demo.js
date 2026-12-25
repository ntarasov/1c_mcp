import { createCipheriv, createDecipheriv, randomBytes, randomUUID, createHash, pbkdf2Sync } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { discover } from './e1cib.js'

// Public framing constants of the 8.3.27 web client. TLS authenticates the server.
const initialKey = Buffer.from([163,174,179,144,172,188,21,128,174,191,17,141,213,98,155,228,46,14,7,173,177,52,53,106,131,16,83,197,113,129,9,205])
const initialIV = Buffer.from([18,107,175,234,32,119,46,66,17,204,33,151,248,94,243,47])
const iv = Buffer.from([157,123,154,32,105,101,187,40,6,122,72,61,178,108,113,142])
const concat = parts => Buffer.concat(parts)
function number(n) {
  const b=Buffer.alloc(4)
  b.writeUInt32LE(n)
  return b
}
function frame(...parts) {
  const data=concat(parts)
  return concat([data,number(crc32(data))])
}
function validate(data) {
  if (data.length<5 || data.readUInt32LE(data.length-4)!==crc32(data.subarray(0,-4)))
    throw Error('Некорректный ответ авторизации 1С')
  return data.subarray(0,-4)
}
function encrypt(data,key,vector=iv) {
  const cipher=createCipheriv('aes-256-cbc',key,vector).setAutoPadding(false)
  const n=16-data.length%16
  return concat([cipher.update(concat([data,randomBytes(n-1),Buffer.of(n)])),cipher.final()])
}
function decrypt(data,key,vector=iv) {
  const cipher=createDecipheriv('aes-256-cbc',key,vector).setAutoPadding(false)
  const decrypted=concat([cipher.update(data),cipher.final()])
  const pad=decrypted.at(-1)
  if (!pad || pad>16) throw Error('Неверный формат сообщения авторизации')
  return decrypted.subarray(0,-pad)
}
const hash=(algorithm,v)=>createHash(algorithm).update(v).digest()

// The three public demo accounts have an explicitly empty password.
function demoKey(message) {
  const b=validate(decrypt(message,initialKey,initialIV))
  const offset=1+b[0]
  const mode=b[offset]
  const length=b[offset+1]
  if (b.length!==offset+3+length || b.at(-1)>1 || mode>3) throw Error('Неизвестный режим входа')
  const salt=b.subarray(offset+2,-1).toString('base64')
  const digest=mode===3 ? pbkdf2Sync(salt,'',16000,64,'sha256')
    : hash(['sha1','sha256','sha512'][mode],mode===0?'':salt)
  return hash('sha256',digest.toString('base64'))
}

export const accounts={
  director:'АбрамовГС (директор)',
  accountant:'ЛарионоваСВ (главбух)',
  seller:'ЛукинаЛП (продавец)'
}
export async function login(api,role,account) {
  const {users,version}=await discover(api,role)
  const user=accounts[account]
  if (!users.includes(user) || !version.startsWith('8.3.27.')) throw Error('Неизвестный демопользователь или версия')
  const client=randomUUID()
  const name=Buffer.from(user)
  const request = async (data,step) => {
    const headers={'Content-Type':'application/json; charset=utf-8',Accept:'application/json'}
    const query={version,clnId:client}
    if (step>1) query.sid='$session:sid'
    const result=await api.request(role,{
      path:'ru/e1cib/login',verb:'POST',format:'json',headers,query,
      body:{cred:data.toString('base64')},readOnly:true,sessionResponse:true
    })
    return result.json
  }
  const first=await request(encrypt(frame(Buffer.of(1,16),randomBytes(16),number(name.length),name),initialKey,initialIV),1)
  const challenge=randomBytes(32)
  const encrypted=encrypt(challenge,demoKey(Buffer.from(first.cred,'base64')))
  const second=await request(frame(Buffer.of(3,encrypted.length),encrypted),2)
  const answer=validate(Buffer.from(second.cred,'base64'))
  if (answer.length!==answer[0]+2 || ![48,49].includes(answer.at(-1))) throw Error('Некорректный ответ 1С')
  const key=decrypt(answer.subarray(1,-1),challenge)
  const last=await request(encrypt(frame(Buffer.of(32),randomBytes(32),number(0)),key),3)
  if (Buffer.from(last.response?.credAns6??'','base64').toString()!=='suc') throw Error('1С не подтвердила вход')
  return {client,user,version,info:last.response,sequence:0}
}

export function call(api,role,state,path,query={},body={root:{}}) {
  return api.request(role,{
    verb:'POST',path:'ru/e1cib/'+path,query,
    headers:{'vrs-session':'$session:vrs',Accept:'application/json',Pragma:'sync='+(++state.sequence)},
    format:'json',body:'$arg:payload',sessionResponse:true
  },{payload:body},true)
}

export async function startup(api,role,state) {
  const clientTime=new Date().toISOString().replace(/\D/g,'').slice(0,14)
  const result=await call(api,role,state,'misc',{
    cmd:'startInfo',clnId:state.client,connSpeed:'normal',clnOS:'Linux',clientTime
  },{
    '#request':'4500381B-DB30-4A10-9DB4-990038032ACF',
    request:{'#Value':['686A0E1D-8946-4583-B31C-0B39AA16A6AC'],Value:[{x:1440,y:900,dpi:0}]}
  })
  return result.json
}

export async function commands(api,role,state,section) {
  const {start,info,version}=state
  const fragment=section ?? start.navStartPoint.fragment
  const query={
    categories:5,fragment,
    ...(section ? {user:30,asList:true,fo:true} : {subswochildcmd:false,start:true,user:31,levels:2,types:7,interfaceVariant:16}),
    sysver:version,confver:info.assemblyVersion,fover:start.foVer,rolesId:info.rolesID,
    subsystemVer:start.subsystemsPanelVer,clang:info.langs.current,fillsubsimgsize:true,taxi:1
  }
  const panel=start.subsystemVer?.find(s=>s.id===fragment)
  if (panel) Object.assign(query,{actionVer:panel.actionPanelVer,navVer:panel.navPanelVer})
  const result=await api.request(role,{
    path:'ru/e1cib/cmi/commands',verb:'GET',query,readOnly:true,
    headers:{'vrs-session':'$session:vrs',Accept:'application/json'},sessionResponse:true
  })
  return result.json
}

export async function handler(api,role,state,id) {
  const result=await api.request(role,{
    path:'ru/e1cib/cmi/handlerEx/'+id.toUpperCase().replaceAll(':','_'),verb:'GET',
    query:{sysver:state.version,confver:state.info.assemblyVersion,fover:state.start.foVer,taxi:1},
    headers:{'vrs-session':'$session:vrs',Accept:'application/json'},readOnly:true,sessionResponse:true
  })
  return result.json.response
}
