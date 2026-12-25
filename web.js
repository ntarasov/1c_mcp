import { parse } from 'parse5'
import { randomUUID } from 'node:crypto'

function* nodes(root) {
  for (const child of root.childNodes ?? []) {
    yield child
    yield* nodes(child)
  }
}
function attr(node, name) {
  return node.attrs?.find(a=>a.name===name)?.value
}
function label(node) {
  return [...nodes(node)].map(n=>n.value ?? '').join('').trim()
}

// Only handle forms that can be represented faithfully by a URL-encoded POST.
export function inspectPage(html, url, root) {
  const elements = [...nodes(parse(html))].filter(n=>n.tagName)
  const base = new URL(attr(elements.find(n=>n.tagName==='base') ?? {},'href') ?? url,url)
  const forms = new Map()
  const scripts = []
  const publicForms = []
  for (const node of elements) {
    if (node.tagName==='script' && attr(node,'src')) {
      const src = URL.parse(attr(node,'src'),base)
      if (src?.href.startsWith(root.href)) scripts.push(src.pathname.slice(root.pathname.length))
    }
    if (node.tagName!=='form') continue
    const action = URL.parse(attr(node,'action') || url,base)
    const method = (attr(node,'method') || 'get').toLowerCase()
    const fields = []
    const hidden = new URLSearchParams()
    const names = new Set()
    let supported = method==='post' && action?.href.startsWith(root.href) &&
      (!attr(node,'enctype') || attr(node,'enctype')==='application/x-www-form-urlencoded')
    for (const input of nodes(node)) {
      if (!['input','select','textarea','button'].includes(input.tagName)) continue
      const name = attr(input,'name')
      if (attr(input,'disabled')!==undefined) continue
      if (attr(input,'formaction')!==undefined || attr(input,'formmethod')!==undefined) supported=false
      if (!name) continue
      const type = (input.tagName==='input' ? attr(input,'type') || 'text' : input.tagName).toLowerCase()
      if (type==='hidden') {
        hidden.append(name,attr(input,'value') ?? '')
        continue
      }
      if (names.has(name) || !['text','email','password','select','textarea','number','search','tel'].includes(type)
        || attr(input,'multiple')!==undefined) supported=false
      names.add(name)
      const field = {name,type,required:attr(input,'required')!==undefined}
      if (type==='select') {
        field.options = [...nodes(input)].filter(n=>n.tagName==='option' && attr(n,'disabled')===undefined)
          .map(n=>({label:label(n),value:attr(n,'value') ?? label(n)}))
      }
      fields.push(field)
    }
    const form = {fields,method,supported:Boolean(supported)}
    if (supported) {
      form.id=randomUUID()
      forms.set(form.id,{action,hidden,fields})
    }
    publicForms.push(form)
  }
  const title = elements.find(n=>n.tagName==='title')
  return {forms,view:{title:title ? label(title) : '',scripts,forms:publicForms}}
}

export function submission(form,values,secrets,lookup) {
  if (!form) throw Error('Форма устарела или принадлежит другому профилю')
  const body = new URLSearchParams(form.hidden)
  for (const key of [...Object.keys(values),...Object.keys(secrets)])
    if (!form.fields.some(f=>f.name===key)) throw Error('Неизвестное поле формы')
  for (const {name,type,options,required} of form.fields) {
    const secret = Object.hasOwn(secrets,name)
    const plain = Object.hasOwn(values,name)
    if (secret && type!=='password') throw Error('Секрет допустим только в поле пароля')
    if (plain && (secret || type==='password')) throw Error('Используйте только ссылку на секрет профиля')
    if (!plain && !secret) {
      if (required || type==='select') throw Error('Не заполнено поле ' + name)
      continue
    }
    const value = secret ? lookup('secret',secrets[name]) : values[name]
    if (options && !options.some(o=>o.value===value)) throw Error('Недопустимый вариант выбора')
    body.append(name,value)
  }
  return body
}
