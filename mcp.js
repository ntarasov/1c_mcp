import {registerForms} from './form-tools.js'
import { Menu } from './menu.js'
import { accounts } from './demo.js'
import { discover } from './e1cib.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { endpoint, parameters } from './api.js'
import * as odata from './odata.js'

const remoteTools=new Set([
  'demo_sections','demo_commands','demo_describe','demo_history','demo_logout',
  'demo_find','demo_open','demo_list_open','demo_rows','demo_card','demo_close',
  'demo_report','demo_report_batch','demo_report_export','demo_report_rows'
])

export function createServer(api,{remoteMenu,oauthScope}={}) {
  const server = new McpServer({name:'one-c-accounting',version:'0.1.0'})
  const profiles = Object.keys(api.config.profiles)
  const role = z.enum(profiles).describe('Профиль подключения. Права назначает сервер 1С.')
  function tool(name,description,inputSchema,run) {
    if (remoteMenu && !remoteTools.has(name)) return
    const options={description,inputSchema}
    if (remoteMenu) options.annotations={readOnlyHint:true,destructiveHint:false,openWorldHint:true}
    if (oauthScope) options._meta={securitySchemes:[{type:'oauth2',scopes:[oauthScope]}]}
    server.registerTool(name,options,async args => {
      try {
        const value = await run(args)
        return {content:[{type:'text',text:JSON.stringify(value)}]}
      } catch (e) {
        return {isError:true,content:[{type:'text',text:e instanceof z.ZodError ? 'Неверный формат данных' : e.message}]}
      }
    })
  }
  if (api.config.publicDemo) {
    const menu=remoteMenu ?? new Menu(api.dispatcher)
    const account=z.enum(Object.keys(accounts))
    registerForms(tool,menu,account)
    const section=z.string().min(1)
    if (!remoteMenu) server.server.onclose=()=>{ void menu.close().finally(()=>api.dispatcher.close()) }
    tool('demo_sections','Войти без пароля в демонстрационную 1С и получить разделы меню.',{account},
      ({account})=>menu.sections(account))
    tool('demo_commands','Получить команды по названию или идентификатору раздела. Поиск по заголовкам и именам.',{
      account,section,search:z.string().default(''),skip:z.int().nonnegative().default(0),limit:z.int().min(1).max(200).default(50)
    },({account,section,search,skip,limit})=>menu.list(account,section,search,skip,limit))
    tool('demo_describe','Прочитать сведения об обработчике команды без её выполнения.',{
      account,section,id:z.string()
    },({account,section,id})=>menu.describe(account,section,id))
    tool('demo_history','Последние записи истории выбранного демопользователя.',{
      account,limit:z.int().min(1).max(100).default(20)
    },({account,limit})=>menu.history(account,limit))
    for (const [id,spec] of Object.entries(api.config.demoMethods)) {
      if (!endpoint(spec.path).pathname.startsWith('/accounting/ru/e1cib/') ||
          ['login','logout'].includes(spec.path.split('/')[2]) ||
          ['sid','vrs'].some(key=>Object.hasOwn(spec.capture??{},key) || spec.clear?.includes(key)))
        throw Error('Недопустимый шаблон e1cib')
      const args=z.strictObject(Object.fromEntries(parameters(spec).map(k=>[k,z.json()])))
      tool('e1cib_'+id,spec.description,{
        account,args,...(spec.readOnly ? {} : {confirm:z.literal(true)})
      },({account,args,confirm})=>menu.custom(account,spec,args,confirm))
    }
    tool('demo_logout','Завершить сеанс демопользователя на сервере 1С.',{account},({account})=>menu.logout(account))
  }
  if (remoteMenu) return server
  tool('profiles','Локальные профили и настроенные методы. Список не доказывает наличие прав в базе.',{},()=>
    profiles.map(profile=>({profile,methods:Object.entries(api.config.methods)
      .filter(([,spec])=>!spec.roles || spec.roles.includes(profile)).map(([id])=>'front_'+id)})))
  tool('reset_session','Забыть локальные cookie и параметры сеанса профиля.',{role},({role})=>{
    api.reset(role)
    return {cleared:true}
  })
  tool('web_users','Версия 1С, способы входа и пользователи из списка веб-клиента. Не выполняет вход.',{role},({role})=>discover(api,role))
  tool('web_inspect','Загрузить страницу входа, показать HTML-формы, варианты выбора и ссылки на скрипты. Обновляет идентификаторы форм.',{role},
    ({role})=>api.request(role,{verb:'GET',path:'ru/',readOnly:true,inspect:true}))
  tool('web_submit','Отправить поддерживаемую HTML-форму. Для паролей укажите имя секрета профиля в secrets. Запросите согласие пользователя.',{
    role,id:z.string().uuid(),values:z.record(z.string(),z.string()).default({}),
    secrets:z.record(z.string(),z.literal('password')).default({}),confirm:z.literal(true)
  },({role,confirm,...args})=>api.request(role,{verb:'POST',inspect:true,submit:true},args,confirm))
  tool('web_commands','Настроенные команды, для которых выполнены локальные условия сеанса. Права проверяет 1С.',{role},
    ({role})=>api.available(role))
  tool('web_start','Открыть стартовую страницу 1С по HTTP и получить HTML без выполнения JavaScript.',{role},
    ({role})=>api.request(role,{verb:'GET',path:'ru/',readOnly:true}))
  if (process.env.ONEC_RAW === '1') tool('web_request','Прямой вызов известного метода веб-клиента относительно /accounting/. Не передавайте секреты. Только с согласия пользователя.',{
    role, path:z.string(), verb:z.enum(['GET','POST','PUT','PATCH','DELETE']),
    query:z.record(z.string(),z.string()).optional(),
    contentType:z.string().optional(), format:z.enum(['json','text','form','base64']).optional(),
    body:z.json().optional(), confirm:z.literal(true)
  },({role,path,verb,query,contentType,format,body,confirm})=>{
    const params = Object.fromEntries(Object.keys(query ?? {}).map((k,i)=>[k,'$arg:q'+i]))
    const args = Object.fromEntries(Object.values(query ?? {}).map((v,i)=>['q'+i,v]))
    return api.request(role,{
      path,verb,query:params,headers:contentType ? {'Content-Type':'$arg:mime'} : {},
      format,body:body === undefined ? undefined : '$arg:body'
    },{...args,body,mime:contentType},confirm)
  })
  tool('odata_catalog','Проверить публикацию стандартного API 1С. Список наборов или схема одного набора.',{
    role, entity:odata.entity.optional(), search:z.string().default('')
  },async ({role,entity,search})=>{
    const catalog = await odata.metadata(api,role)
    if (entity) {
      if (!catalog.has(entity)) throw Error('Набор не найден')
      return catalog.get(entity)
    }
    return [...catalog.keys()].filter(k=>k.toLowerCase().includes(search.toLowerCase()))
  })
  tool('odata_read','Читать опубликованный набор 1С по GUID или с фильтром и постранично.',{role,...odata.readSchema},
    ({role,...input})=>odata.read(api,role,input))
  if (process.env.ONEC_WRITE === '1')
    tool('odata_write','Создать, изменить, удалить, провести или отменить проведение. Запросите подтверждение пользователя.',{role,...odata.writeSchema},
      ({role,...input})=>odata.write(api,role,input))

  for (const [id,spec] of Object.entries(api.config.methods)) {
    const input = z.strictObject(Object.fromEntries(parameters(spec).map(k=>[k,z.json()])))
    tool('front_'+id,spec.description,{
      role, args:input, ...(spec.readOnly ? {} : {confirm:z.literal(true)})
    },({role,args,confirm})=>api.call(role,id,args,confirm))
  }
  return server
}
