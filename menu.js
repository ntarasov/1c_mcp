import { Api } from './api.js'
import { accounts, login, startup, commands, handler, call } from './demo.js'

function flatten(node, category='', result=[]) {
  for (const group of node.group ?? []) {
    for (const cmd of group.command ?? []) {
      if (cmd.include===false || !cmd.id) continue
      result.push({id:cmd.id,title:cmd.text,category,group:group.text,name:cmd.nameRus,url:cmd.url})
    }
  }
  for (const child of node.section ?? [])
    if (child.include!==false) flatten(child,child.text,result)
  return result
}

// Keep authenticated demo sessions separate from configurable HTTP templates.
export class Menu {
  constructor(dispatcher) {
    this.api=new Api({profiles:Object.fromEntries(Object.keys(accounts).map(k=>[k,{}])),methods:{}},dispatcher)
    this.states=new Map()
    this.tails=new Map()
  }

  // 1C requires ordered calls within a session. An error must not poison the queue.
  async enqueue(role,task) {
    const previous=this.tails.get(role) ?? Promise.resolve()
    const result=previous.then(task)
    const tail=result.then(()=>{},()=>{})
    this.tails.set(role,tail)
    try { return await result }
    finally { if (this.tails.get(role)===tail) this.tails.delete(role) }
  }
  run(role,fn) {
    return this.enqueue(role,()=>this.withSession(role,fn))
  }
  async withSession(role,fn) {
    try {
      let state=this.states.get(role)
      if (!state) {
        this.api.reset(role)
        state=await login(this.api,role,role)
        this.states.set(role,state)
        state.start=(await startup(this.api,role,state)).response
        if (state.start.userName!==accounts[role]) throw Error('1С вернула другого пользователя')
        const root=(await commands(this.api,role,state)).response.section[0]
        const {section=[],...main}=root
        state.sections=[main,...section].filter(s=>s.include!==false).map(s=>({id:s.id,title:s.text}))
        state.cache=new Map([[main.id,flatten(main)]])
      }
      return await fn(state)
    } catch (e) {
      if (!this.states.get(role)?.cache || /HTTP 40[12]/.test(e.message))
        await this.closeSession(role).catch(()=>{})
      throw e
    }
  }

  async closeSession(role) {
    const state=this.states.get(role)
    try {
      if (state) await call(this.api,role,state,'logout')
      return {closed:Boolean(state)}
    } finally {
      this.states.delete(role)
      this.api.reset(role)
    }
  }
  logout(role) {
    return this.enqueue(role,()=>this.closeSession(role))
  }
  close() {
    const roles=new Set([...this.states.keys(),...this.tails.keys()])
    return Promise.allSettled([...roles].map(role=>this.logout(role)))
  }

  history(role,limit) {
    return this.run(role,async state=>{
      const result=await call(this.api,role,state,'history',{cmd:'getHistory'},{
        root:{maxcount:limit,uuid:'00000000-0000-0000-0000-000000000000'}
      })
      return (result.json.response.item ?? []).slice(0,limit).map(({date,presentation,url})=>({date,presentation,url}))
    })
  }
  custom(role,spec,args,confirm) {
    if (spec.roles && !spec.roles.includes(role)) throw Error('Метод недоступен профилю')
    if (!spec.readOnly && !confirm) throw Error('Требуется подтверждение')
    return this.run(role,state=>{
      const headers={Accept:'application/json',...spec.headers,'vrs-session':'$session:vrs'}
      if (spec.verb==='POST') headers.Pragma='sync='+(++state.sequence)
      return this.api.request(role,{...spec,headers,sessionResponse:true},args,confirm)
    })
  }

  sections(role) {
    return this.run(role,({start,version,sections})=>({
      user:start.userName,configuration:start.confName,version,sections
    }))
  }
  async load(role,state,section) {
    const match=state.sections.find(s=>s.id===section || s.title===section)
    if (!match) throw Error('Нет раздела в меню пользователя')
    if (!state.cache.has(match.id)) {
      const data=await commands(this.api,role,state,match.id)
      state.cache.set(match.id,flatten(data.response))
    }
    return state.cache.get(match.id)
  }
  list(role,section,search,skip,limit) {
    return this.run(role,async state=>{
      const list=await this.load(role,state,section)
      const hits=list.filter(c=>[c.title,c.name,c.group,c.category].join(' ').toLowerCase().includes(search.toLowerCase()))
      return {total:hits.length,commands:hits.slice(skip,skip+limit)}
    })
  }
  describe(role,section,id) {
    return this.run(role,async state=>{
      const command=(await this.load(role,state,section)).find(c=>c.id===id)
      if (!command) throw Error('Команды нет в разделе')
      const details=await handler(this.api,role,state,command.id)
      return {command,standard:details.standard,modifiesData:details.modifiesData,
        form:details.formId,handler:details.nameRu,usageMode:details.usageMode}
    })
  }
}
