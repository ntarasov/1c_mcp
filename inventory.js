import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js'
import { fileURLToPath } from 'node:url'
import { accounts } from './demo.js'

const env=getDefaultEnvironment()
for (const k of Object.keys(process.env)) if (/^(https?_proxy|no_proxy|node_extra_ca_certs)$/i.test(k)) env[k]=process.env[k]
const client=new Client({name:'one-c-menu-check',version:'1'})
await client.connect(new StdioClientTransport({
  command:process.execPath,env,args:[fileURLToPath(new URL('./server.js',import.meta.url))]
}))
async function invoke(name,args) {
  const result=await client.callTool({name,arguments:args})
  if (result.isError) throw Error(result.content[0].text)
  return JSON.parse(result.content[0].text)
}
const catalog={}
try {
  for (const [account,expected] of Object.entries(accounts)) {
    try {
      const {user,sections}=await invoke('demo_sections',{account})
      if (user!==expected || !sections.length) throw Error('Нет подтверждения пользователя или меню')
      const seen=new Set()
      const counts={}
      catalog[account]={}
      for (const {title,id} of sections) {
        const rows=[]
        let skip=0
        do {
          const {total,commands}=await invoke('demo_commands',{account,section:id,skip,limit:200})
          for (const cmd of commands) {
            if (!cmd.id) throw Error('Нет идентификатора команды')
            seen.add(cmd.id)
            rows.push(cmd)
          }
          skip+=commands.length
          if (skip===total) break
          if (!commands.length) throw Error('Пустая страница команд')
        } while (true)
        counts[title]=skip
        catalog[account][title]=rows
      }
      console.error(account,seen.size,counts)
      if (!seen.size) throw Error('Нет команд')
    } catch (e) { console.error(account,e.message);process.exitCode=1 } finally {
      const result=await invoke('demo_logout',{account})
      if (!result.closed) throw Error('Нет подтверждения выхода')
    }
  }
  if (process.argv.includes('--json') && !process.exitCode) console.log(JSON.stringify(catalog,null,2))
} finally { await client.close() }
