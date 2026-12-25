import {checkForms} from './smoke-forms.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'

const client = new Client({name:'one-c-check',version:'1'})
const env = getDefaultEnvironment()
for (const k of Object.keys(process.env))
  if (/^(https?_proxy|no_proxy|node_extra_ca_certs|onec_.*)$/i.test(k)) env[k]=process.env[k]
await client.connect(new StdioClientTransport({
  command:process.execPath, args:[fileURLToPath(new URL('./server.js',import.meta.url))],env
}))
try {
  const {tools} = await client.listTools()
  console.log(tools.map(t=>t.name))
  const result = await client.callTool({name:'profiles',arguments:{}})
  if (result.isError) throw Error('Ошибка profiles')
  const [first] = JSON.parse(result.content[0].text)
  if (!first?.profile) throw Error('Нет профилей')
  if (process.argv.includes('--demo')) {
    async function invoke(name,args) {
      const result=await client.callTool({name,arguments:args})
      if(result.isError) throw Error(result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    for (const account of ['director','accountant','seller']) {
      try {
        const {user,sections}=await invoke('demo_sections',{account})
        console.log(account,user,sections.map(s=>s.title))
        const section=sections.find(s=>s.title==='Продажи')?.title ?? sections[0].title
        const {total,commands}=await invoke('demo_commands',{account,section})
        if (!total) throw Error('Нет команд в разделе '+section)
        const command=commands.find(c=>c.title.includes('Реализация')) ?? commands[0]
        const info=await invoke('demo_describe',{account,section,id:command.id})
        console.log(section,total,info.command.title,info.handler)
        const history=await invoke('demo_history',{account,limit:3})
        if (!Array.isArray(history) || history.length>3) throw Error('Неверный формат истории')
        console.log('history count',history.length)
        if (process.argv.includes('--forms')) await checkForms(invoke,account)
        if (process.argv.includes('--example') && account==='director') {
          const form=await invoke('e1cib_list_form',{account,args:{},confirm:true})
          console.log('form',form.output.names)
        }
      } catch(e) {
        console.error(account,e.message)
        process.exitCode=1
      } finally {
        console.log('logout',await invoke('demo_logout',{account}))
      }
    }
  }
  if (process.argv.includes('--live')) {
    for (const name of ['web_users','odata_catalog']) {
      const r = await client.callTool({name,arguments:{role:first.profile}})
      if (r.isError) {
        console.error(name,r.content[0].text)
        process.exitCode = 1
      } else {
        const value = JSON.parse(r.content[0].text)
        console.log(name, name === 'web_users' ? {version:value.version,users:value.users.length,authTypes:value.authTypes} : {sets:value.length})
      }
    }
  }
} finally {
  await client.close()
}
