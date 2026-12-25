import { XMLParser } from 'fast-xml-parser'
import { z } from 'zod'

const base = 'odata/standard.odata/'
const array = v => v == null ? [] : Array.isArray(v) ? v : [v]
const identifier = /^[\p{L}_][\p{L}\p{N}_]*$/u
const accept = {Accept:'application/json'}

export async function metadata(api, role) {
  const {text} = await api.request(role, {verb:'GET',path:base+'$metadata',readOnly:true})
  if (!text || /<!DOCTYPE/i.test(text)) throw Error('Не получена схема OData')
  const xml = new XMLParser({
    ignoreAttributes:false, attributeNamePrefix:'@', removeNSPrefix:true, processEntities:false
  }).parse(text)
  const schemas = array(xml.Edmx?.DataServices?.Schema)
  if (!schemas.length) throw Error('Ответ не содержит метаданные OData')
  const types = new Map()
  const sets = new Map()
  for (const schema of schemas) {
    for (const type of array(schema.EntityType)) {
      types.set(schema['@Namespace']+'.'+type['@Name'], {
        keys:array(type.Key?.PropertyRef).map(k=>k['@Name']),
        fields:array(type.Property).map(p=>({name:p['@Name'],type:p['@Type'],nullable:p['@Nullable']!=='false'})),
        links:array(type.NavigationProperty).map(p=>p['@Name'])
      })
    }
    for (const container of array(schema.EntityContainer))
      for (const set of array(container.EntitySet)) sets.set(set['@Name'],set['@EntityType'])
  }
  return new Map([...sets].map(([key,type])=>[key,{type,...types.get(type)}]))
}

export const entity = z.string().regex(identifier)
export const key = z.string().uuid()
export const readSchema = {
  entity, key:key.optional(), filter:z.string().optional(), select:z.string().optional(),
  expand:z.string().optional(), orderby:z.string().optional(),
  top:z.number().int().min(1).max(500).default(50), skip:z.number().int().nonnegative().default(0)
}

function path({entity,key}) {
  return base + entity + (key ? "(guid'" + key + "')" : '')
}

export async function read(api,role,input) {
  const query = {$format:'json'}
  for (const field of ['select','expand','orderby','filter','top','skip']) {
    if (input.key && !['select','expand'].includes(field)) continue
    if (input[field] != null) query['$'+field] = input[field]
  }
  const result = await api.request(role,{verb:'GET',path:path(input),headers:accept,query,readOnly:true})
  if (!result.json) throw Error('Ожидался JSON OData. Проверьте авторизацию и публикацию API')
  return result.json
}

export const writeSchema = {
  entity, key:key.optional(), operation:z.enum(['create','update','delete','post','unpost']),
  data:z.record(z.string(),z.json()).optional(), confirm:z.literal(true)
}

export async function write(api,role,input) {
  const {operation,key,data,confirm} = input
  if ((operation === 'create') !== !key) throw Error('Для создания key не нужен, для остальных операций обязателен')
  const needsData = ['create','update'].includes(operation)
  if (needsData !== (data !== undefined)) throw Error('data требуется только при создании и изменении')
  const verb = {create:'POST',update:'PATCH',delete:'DELETE',post:'POST',unpost:'POST'}[operation]
  const suffix = {post:'/Post',unpost:'/Unpost'}[operation] ?? ''
  return api.request(role,{
    verb,path:path(input)+suffix,headers:accept,query:{$format:'json'},
    ...(needsData ? {format:'json',body:'$arg:data'} : {})
  },{data},confirm)
}
