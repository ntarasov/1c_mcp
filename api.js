import { CookieJar } from 'tough-cookie'
import { EnvHttpProxyAgent, fetch } from 'undici'
import { inspectPage, submission } from './web.js'
import { z } from 'zod'

export const root = new URL('https://accounting.demo.1c.ru/accounting/')
const name = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/)
const fields = z.record(z.string(), z.json())
const method = z.strictObject({
  description: z.string().min(1),
  verb: z.enum(['GET','POST','PUT','PATCH','DELETE']),
  path: z.string().min(1),
  query: fields.optional(),
  headers: fields.optional(),
  format: z.enum(['json','text','base64','form']).optional(),
  body: z.json().optional(),
  capture: z.record(name, z.string().regex(/^(header:.+|json:.+)$/)).optional(),
  output: z.record(name, z.string().regex(/^json:.+$/)).optional(),
  requires: z.array(name).optional(),
  clear: z.array(name).optional(),
  roles: z.array(name).nonempty().optional(),
  private: z.boolean().default(false),
  readOnly: z.boolean().default(false)
})
export const configSchema = z.strictObject({
  publicDemo: z.boolean().default(false),
  demoMethods: z.record(name, method).default({}),
  profiles: z.record(name, z.record(name, z.string().regex(/^ONEC_[A-Z0-9_]+$/))),
  methods: z.record(name, method)
}).refine(c => Object.keys(c.profiles).length > 0)

const marker = /^\$(arg|secret|session):([a-zA-Z][a-zA-Z0-9_]*)$/

function resolve(value, lookup) {
  if (typeof value === 'string') {
    const m = marker.exec(value)
    return m ? lookup(m[1], m[2]) : value
  }
  if (Array.isArray(value)) return value.map(v => resolve(v, lookup))
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, resolve(v, lookup)]))
  return value
}

export function parameters(spec) {
  const keys = new Set()
  resolve([spec.query, spec.headers, spec.body], (type,key) => {
    if (type === 'arg') keys.add(key)
  })
  return [...keys]
}

export function endpoint(path) {
  if (!/^[\p{L}\p{N}_.~/$()'=-]+$/u.test(path) || path.startsWith('/') ||
      path.split('/').some(s => s === '..' || s === '.')) throw Error('Недопустимый путь API')
  return new URL(path, root)
}

function scalar(value) {
  if (!['number','string','boolean'].includes(typeof value)) throw Error('Ожидается скалярное значение')
  return String(value)
}

function pairs(obj) {
  const params = new URLSearchParams()
  for (const [k,v] of Object.entries(obj ?? {}))
    for (const item of Array.isArray(v) ? v : [v]) params.append(k, scalar(item))
  return params
}

function payload(format, body, headers) {
  if (body === undefined) return
  if (format === 'json') {
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    return JSON.stringify(body)
  }
  if (format === 'form') return pairs(z.record(z.string(),z.json()).parse(body))
  if (format === 'base64') return Buffer.from(z.base64().parse(body), 'base64')
  if (format === 'text') return scalar(body)
  throw Error('Укажите format для тела запроса')
}

export function parseWebJSON(text) {
  // 1C serializes missing values as bare undefined. Ignore quoted strings.
  return JSON.parse(text.replace(/"(?:[^"\\]|\\.)*"|\bundefined\b/g,
    token=>token==='undefined' ? 'null' : token))
}

async function read(response,web) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > 8 * 1024 * 1024) throw Error('Ответ превышает 8 МиБ')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks)
  const type = response.headers.get('content-type') ?? ''
  if (/json/i.test(type) && bytes.length) {
    try { return {json:(web ? parseWebJSON : JSON.parse)(bytes.toString().trim())} }
    catch { throw Error('Некорректный JSON ответа') }
  }
  if (/^text\/|xml|javascript/i.test(type))
    return {text: new TextDecoder(/windows-1251/i.test(type) ? 'windows-1251' : 'utf-8').decode(bytes)}
  return {base64: bytes.toString('base64')}
}

export class Api {
  constructor(config, dispatcher = new EnvHttpProxyAgent()) {
    this.config = configSchema.parse(config)
    this.dispatcher = dispatcher
    this.sessions = new Map()
    this.busy = new Set()
    for (const spec of Object.values(this.config.methods)) endpoint(spec.path)
  }

  reset(role) {
    if (this.busy.has(role)) throw Error('Запрос ещё выполняется')
    this.sessions.delete(role)
  }

  available(role) {
    const session = this.sessions.get(role)
    return Object.entries(this.config.methods)
      .filter(([,spec]) => (!spec.roles || spec.roles.includes(role)) &&
        (spec.requires ?? []).every(k=>session?.values.has(k)))
      .map(([id])=>'front_'+id)
  }

  async call(role, id, args = {}, confirm = false) {
    const {profiles, methods} = this.config
    if (!Object.hasOwn(profiles, role) || !Object.hasOwn(methods,id)) throw Error('Неизвестный профиль или метод')
    return this.request(role, methods[id], args, confirm)
  }

  async request(role, spec, args = {}, confirm = false) {
    const {profiles} = this.config
    if (!Object.hasOwn(profiles, role)) throw Error('Неизвестный профиль')
    if (spec.roles && !spec.roles.includes(role)) throw Error('Метод недоступен профилю')
    if (!spec.readOnly && !confirm) throw Error('Для операции требуется confirm=true')
    if (this.busy.has(role)) throw Error('Запрос ещё выполняется')
    this.busy.add(role)
    try {
      const session = this.sessions.get(role) ?? {jar: new CookieJar(), values: new Map()}
      this.sessions.set(role, session)
      if (spec.requires?.some(k=>!session.values.has(k))) throw Error('Нет нужного состояния сеанса')
      const lookup = (type,key) => {
        let v
        if (type === 'arg' && Object.hasOwn(args,key)) v = args[key]
        if (type === 'secret' && Object.hasOwn(profiles[role],key)) v = process.env[profiles[role][key]]
        if (type === 'session') v = session.values.get(key)
        if (v === undefined) throw Error('Не задано ' + type + ':' + key)
        return v
      }
      const form = spec.submit ? session.forms?.get(args.id) : undefined
      const formBody = spec.submit ? submission(form,args.values,args.secrets,lookup) : undefined
      const url = form?.action ?? endpoint(spec.path)
      if (!form) url.search = pairs(resolve(spec.query, lookup)).toString()
      const headers = new Headers()
      for (const [key,value] of Object.entries(resolve(spec.headers ?? {}, lookup))) {
        if (/^(host|cookie|content-length|connection|transfer-encoding|proxy-.*|forwarded|x-forwarded-.*)$/i.test(key))
          throw Error('Зарезервированный заголовок')
        try { headers.set(key, scalar(value)) } catch { throw Error('Некорректный заголовок') }
      }
      if (!headers.has('authorization') && Object.hasOwn(profiles[role],'authorization'))
        try { headers.set('authorization', lookup('secret','authorization')) }
        catch { throw Error('Проверьте настройку авторизации профиля') }
      if (spec.path?.startsWith('odata/') && !headers.has('authorization') && Object.hasOwn(profiles[role],'odataUser')) {
        const user = lookup('secret','odataUser')
        const password = lookup('secret','odataPassword')
        if (!user || user.includes(':')) throw Error('Проверьте имя пользователя OData')
        headers.set('authorization','Basic ' + Buffer.from(user+':'+password,'utf8').toString('base64'))
      }
      const cookies = await session.jar.getCookieString(url.href)
      if (cookies) headers.set('cookie', cookies)
      const body = formBody ?? payload(spec.format, resolve(spec.body, lookup), headers)
      if (spec.inspect) session.forms = undefined
      const response = await fetch(url, {
        method: spec.verb, headers, body, dispatcher: this.dispatcher,
        signal: AbortSignal.timeout(30000), redirect: 'manual'
      }).catch(() => { throw Error('Нет ответа 1С. Проверьте сеть и доступ к accounting.demo.1c.ru') })
      for (const c of response.headers.getSetCookie())
        await session.jar.setCookie(c,url.href,{ignoreError:true})
      if (!response.ok) {
        if (response.status === 401 && !spec.path?.startsWith('odata/')) this.sessions.delete(role)
        await response.body?.cancel()
        throw Error('1С HTTP ' + response.status)
      }
      if (spec.sessionResponse) {
        const sessionId = response.headers.get('vrs-session')
        if (sessionId) {
          session.values.set('vrs',sessionId)
          session.values.set('sid',sessionId.length===36 ? sessionId : Buffer.from(sessionId,'base64').toString().slice(0,36))
        }
      }
      const data = await read(response,spec.sessionResponse)
      if (spec.inspect) {
        if (typeof data.text !== 'string' || !/html/i.test(response.headers.get('content-type')))
          throw Error('Ожидалась HTML-страница')
        const {forms,view} = inspectPage(data.text,url,root)
        session.forms = forms
        return {status:response.status,...view}
      }
      const captured = new Map()
      for (const [key,source] of Object.entries(spec.capture ?? {})) {
        const value = source.startsWith('header:') ? response.headers.get(source.slice(7))
          : source.slice(5).split('.').reduce((obj,k) => obj != null && Object.hasOwn(obj,k) ? obj[k] : undefined, data.json)
        if (value == null) throw Error('В ответе нет поля для ' + key)
        captured.set(key,value)
      }
      const output = {}
      for (const [key,source] of Object.entries(spec.output ?? {})) {
        const value = source.slice(5).split('.').reduce((obj,k) => obj != null && Object.hasOwn(obj,k) ? obj[k] : undefined, data.json)
        if (value === undefined) throw Error('В ответе нет поля для ' + key)
        output[key] = value
      }
      for (const key of spec.clear ?? []) session.values.delete(key)
      for (const [k,v] of captured) session.values.set(k,v)
      if (spec.private) return {status:response.status}
      if (spec.output) return {status:response.status,output}
      return {status: response.status, ...(captured.size ? {} : data)}
    } finally {
      this.busy.delete(role)
    }
  }
}
