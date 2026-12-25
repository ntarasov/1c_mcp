import {randomBytes,createHash,timingSafeEqual} from 'node:crypto'
import {mkdirSync,writeFileSync,readFileSync,unlinkSync,renameSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

export function origin(env=process.env) {
  if (env.CODESPACE_NAME) {
    const domain=env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN || 'app.github.dev'
    return 'https://'+env.CODESPACE_NAME+'-3000.'+domain
  }
  return 'http://127.0.0.1:3000'
}

export const state=join(process.env.XDG_STATE_HOME || join(homedir(),'.local/state'),'one-c-mcp')
const file=join(state,'approval')
const hash=code=>createHash('sha256').update(code).digest()

export function issueCode() {
  const code=randomBytes(24).toString('base64url')
  mkdirSync(state,{recursive:true,mode:0o700})
  const tmp=file+'.'+process.pid
  writeFileSync(tmp,JSON.stringify({expires:Date.now()+300000,hash:hash(code).toString('hex')}),{mode:0o600,flag:'wx'})
  renameSync(tmp,file)
  return code
}

export function consumeCode(code) {
  if(typeof code!=='string' || code.length!==32) return false
  try {
    const record=JSON.parse(readFileSync(file,'utf8'))
    if (Date.now()>=record.expires || !timingSafeEqual(hash(code),Buffer.from(record.hash,'hex'))) return false
    unlinkSync(file)
    return true
  } catch { return false }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  console.log(origin()+'/mcp')
  if (!process.argv.includes('--url')) {
    if (!process.stdout.isTTY) throw Error('Запустите npm run connect в терминале Codespace')
    console.log('Одноразовый код на 5 минут. Введите его только на странице авторизации своего Codespace.')
    console.log(issueCode())
  }
}
