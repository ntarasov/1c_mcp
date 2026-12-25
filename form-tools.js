import { z } from 'zod'
import { prepare,commit } from './changes.js'
import { Forms } from './forms.js'

export function yearPeriods(year) {
  return [['01-01','12-31'],['01-01','03-31'],['04-01','06-30'],
    ['07-01','09-30'],['10-01','12-31']].map(([start,end])=>({from:year+'-'+start,to:year+'-'+end}))
}

export function registerForms(tool,menu,account) {
  const form=z.string().uuid()
  // Keep Unicode property escapes out of the JSON Schema sent to MCP clients.
  const name=z.string().min(1).refine(value=>/^[\p{L}_][\p{L}\p{N}_]*$/u.test(value))
    .describe('Имя метаданных 1С без пробелов и точек. Допустимы буквы, цифры и подчёркивания. Первая позиция — буква или подчёркивание.')
  const limit=z.int().min(1).max(100)
  function register(id,description,input,run) {
    tool('demo_'+id,description,{account,...input},({account,...args})=>
      menu.run(account,state=>run(new Forms(menu.api,account,state),args,state)))
  }
  register('find','Поиск команд во всех разделах меню. target указывает соответствующий список или отчёт.',{
    search:z.string().min(1),limit:limit.default(30),skip:z.int().nonnegative().default(0)
  },async(forms,{search,limit,skip},state)=>{
    const matches=[]
    for (const section of state.sections) {
      const commands=await menu.load(forms.role,state,section.id)
      for (const cmd of commands)
        if ([cmd.name,cmd.title].join(' ').toLowerCase().includes(search.toLowerCase()))
          matches.push({section:section.title,id:cmd.id,title:cmd.title,target:target(cmd.name)})
    }
    return {total:matches.length,commands:matches.slice(skip,skip+limit)}
  })
  register('open','Открыть соответствующий список или сформировать стандартный отчёт по идентификатору команды меню.',{
    section:z.string().min(1),id:z.string().min(1)
  },async(forms,{section,id},state)=>{
    const command=(await menu.load(forms.role,state,section)).find(c=>c.id===id)
    const match=target(command?.name)
    if (!match) throw Error('Для этой команды нет поддерживаемого списка или отчёта')
    if (match.type==='Отчет') return {kind:'report',...await forms.report(match.name)}
    return {kind:'list',...await forms.list(match)}
  })
  register('list_open','Открыть динамический список 1С. Например Справочник Контрагенты или Документ РеализацияТоваровУслуг.',{
    type:z.enum(['Справочник','Документ','ЖурналДокументов','РегистрСведений']),name,formName:name.optional()
  },(forms,args)=>forms.list(args))
  register('rows','Строки открытого списка. Для продолжения передайте next в after с теми же фильтрами. Для папки передайте её key в parent.',{
    form,limit:limit.default(25),after:z.string().uuid().optional(),parent:z.string().uuid().optional(),
    search:z.string().min(1).max(200).optional(),from:z.iso.date().optional(),to:z.iso.date().optional()
  },(forms,args)=>forms.page(args))
  register('card','Прочитать реквизиты объекта и загруженные табличные части по key из demo_rows.',{
    form,key:z.string().uuid()
  },(forms,args)=>forms.card(args))
  async function checkReport(forms,state,name) {
    const commands=await menu.load(forms.role,state,'Отчеты')
    if (!commands.some(c=>c.name==='ОбщаяКоманда.'+name || c.name?.startsWith('Отчет.'+name+'.')))
      throw Error('Отчёт не найден в меню пользователя')
  }
  register('report_batch','Для анализа нескольких периодов предпочтите один вызов. Передайте year для ОСВ за год и четыре квартала или periods для 1–5 периодов. Возвращает строки, закрывает форму. Проверьте complete.',{
    name:name.default('ОборотноСальдоваяВедомость'),organization:z.string().uuid().optional(),
    year:z.int().min(1000).max(9999).optional(),
    periods:z.array(z.object({from:z.iso.date(),to:z.iso.date()})).min(1).max(5).optional()
  },async(forms,{name,year,periods,organization},state)=>{
    if (Boolean(year)===Boolean(periods)) throw Error('Укажите либо year, либо periods')
    await checkReport(forms,state,name)
    return forms.batch(name,periods??yearPeriods(year),organization)
  })
  register('report','Сформировать стандартный отчёт с текущими настройками 1С. Пример имени ОборотноСальдоваяВедомость.',{
    name,organization:z.string().uuid().optional(),from:z.iso.date().optional(),to:z.iso.date().optional()
  },async(forms,{name,from,to,organization},state)=>{
    await checkReport(forms,state,name)
    return forms.report(name,from,to,organization)
  })
  register('report_export','Сохранить сформированный отчёт штатным механизмом 1С. Возвращает файл в base64.',{
    form,format:z.enum(['xlsx','pdf'])
  },(forms,{form,format})=>forms.exportReport(form,format))
  register('report_rows','Прочитать строки готового отчёта. Значения представлены как в 1С. Для продолжения передайте next в offset.',{
    form,offset:z.int().nonnegative().default(0),limit:limit.default(50),format:z.enum(['json','csv']).default('json')
  },(forms,args)=>forms.reportRows(args))
  if (process.env.ONEC_WRITE==='1') {
    register('prepare','Подготовить изменение без записи. Покажите пользователю объект и изменения. Для отмены передайте token в demo_close как form.',{
      form,key:z.string().uuid().optional(),operation:z.enum(['create','update','post','unpost']),
      changes:z.record(z.string(),z.union([z.string(),z.number(),z.boolean()])).optional()
    },prepare)
    register('commit','Экспериментальная запись в 1С. Только после явного согласия пользователя на показанные изменения. Не повторять автоматически.',{
      token:z.string().uuid(),confirm:z.literal(true)
    },(forms,{token,confirm})=>commit(forms,token,confirm))
  }
  register('close','Закрыть список или отчёт в текущем сеансе 1С.',{form},(forms,{form})=>forms.close(form))
}

// Resolve only navigation commands with a known correspondence to a list/report.
// A custom command may have business side effects even if its caption resembles a list.
export function target(name='') {
  const [type,object,action]=name.split('.')
  if (type==='ОбщаяКоманда') {
    const prefix='ОценкаПроизводительностиФормаСписка'
    if (object?.startsWith(prefix)) return {type:'Документ',name:object.slice(prefix.length)}
    if (['ОборотноСальдоваяВедомость','ГлавнаяКнига','ШахматнаяВедомость'].includes(object))
      return {type:'Отчет',name:object}
  }
  if (type==='Отчет' && action==='Открыть') return {type,name:object}
  if (['Документ','Справочник','РегистрСведений','ЖурналДокументов'].includes(type) &&
      (action==='ОткрытьСписок'||['Справочник.Контрагенты.Команда.Контрагенты','Справочник.ДоговорыКонтрагентов.Команда.Договоры'].includes(name)))
    return {type,name:object}
  return null
}
