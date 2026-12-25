import {setTimeout as delay} from 'node:timers/promises'
import {randomUUID} from 'node:crypto'
import {call} from './demo.js'
import {root as base} from './api.js'

const booleanType='5D4125AD-F6E7-4313-BE32-F71D0AB60915'
const periodType='64918FA8-6F26-4DC3-90E6-B6D3F5B0087F'
const noDate='0001-01-01T00:00:00'
const namePattern=/^[\p{L}_][\p{L}\p{N}_]*$/u

function identifier(value) {
  if (!namePattern.test(value)) throw Error('Укажите имя объекта метаданных без точек и пробелов')
  return value
}

export function decodeRows(response) {
  const refs=new Map()
  for (const group of response.refs?.item ?? [])
    for (const ref of group.ref ?? []) if (ref.valid) refs.set(ref.id,ref.__content)
  const rows=[]
  for (const block of response.forward ?? []) {
    const fields=block.dataDescr?.structure.find(s=>s.name===block.dataName)?.field
    for (const row of block.rows ?? []) {
      if (!fields || row.v.length!==fields.length) throw Error('Поля строки не соответствуют схеме 1С')
      const data={},presentations={}
      fields.forEach(({name,nameRu},i)=>{
        if (/CellAppearance$|^StandardRowPicture$/.test(name)) return
        const value=row.v[i]
        data[nameRu??name]=value
        if (refs.has(value)) presentations[nameRu??name]=refs.get(value)
      })
      const key=row.v[fields.findIndex(f=>f.name===block.key)]
      const folder=row.v[fields.findIndex(f=>f.name===block.folder)]===true
      rows.push({key,folder,data,presentations})
    }
  }
  return rows
}

export function decodeObject(form,descr) {
  const structures=new Map(descr.structure.map(s=>[s.name,s.field]))
  const root=structures.get('root')
  const index=root.findIndex(f=>f.name==='Объект' || f.name==='Object')
  if (index<0) throw Error('В форме отсутствует реквизит Объект')
  function decode(type,record) {
    const fields=structures.get(type)
    if (!fields || fields.length!==record?.v?.length) throw Error('Схема объекта изменилась, данные не сопоставлены')
    return Object.fromEntries(fields.map(({name,nameRu,type},i)=>{
      let value=record.v[i]
      if (value?.item && type?.object) {
        value={count:value.count,rows:value.item.map(item=>decode(type.name+'.item',item))}
      } else if (type?.object && value?.v) value=decode(type.name,value)
      else if (type?.object && value?.count===0) value={count:0,rows:[]}
      return [nameRu??name,value]
    }))
  }
  return decode(root[index].type.name,form.props.v[index])
}

function store(state,item) {
  state.forms??=new Map()
  const id=randomUUID()
  state.forms.set(id,item)
  return id
}

export class Forms {
  constructor(api,role,state) {
    this.api=api
    this.role=role
    this.state=state
  }
  post(path,cmd,root) {
    return call(this.api,this.role,this.state,path,{cmd},{root}).then(r=>r.json)
  }
  async open(params) {
    if (this.state.forms?.size>=20) throw Error('Закройте ненужные формы через demo_close')
    // The 1C serializer requires form parameters before the dimensions.
    const {response:form}=await this.post('logForm','query',{
      ...params,mw:0,mh:0,cw:0,ch:0,pres:false,trdata:false,cf:false
    })
    if (!form?.fid || !form.remotekey) throw Error('1С не вернула управляемую форму')
    return form
  }
  async release(form) {
    await this.post('logForm','processFormsClose',{id:[form.fid]})
  }
  get(id,kind) {
    const item=this.state.forms?.get(id)
    if (!item || (kind && item.kind!==kind)) throw Error('Не найдена форма этого типа в текущем сеансе')
    return item
  }
  async close(id) {
    await this.release(this.get(id).form)
    this.state.forms.delete(id)
    return {closed:true}
  }
  async schema(form) {
    const result=await this.api.request(this.role,{
      verb:'GET',path:'ru/e1cib/logForm',
      query:{cmd:'dataDescrWMethods',formId:form.id,...(form.altId?{altFormId:form.altId}:{}),
        sysver:this.state.version,confver:form.assemblyVersion,rolesId:this.state.info.rolesID},
      headers:{'vrs-session':'$session:vrs',Accept:'application/json'},readOnly:true,sessionResponse:true
    })
    return result.json.response.descr
  }

  async list({type,name,formName='ФормаСписка'}) {
    const form=await this.open({key:type+'.'+identifier(name)+'.Форма.'+identifier(formName)})
    try {
      const tables=(form.dd?.t??[]).filter(t=>t.dlp)
      const candidates=form.props.v.map((v,i)=>({v,i})).filter(({v})=>v?.UsedField && v.FormUUID)
      if (tables.length!==1 || candidates.length!==1)
        throw Error('Ожидалась форма с одним динамическим списком')
      const {v:list,i}=candidates[0]
      const entry={kind:'list',form,type,list,tableId:tables[0].id,property:form.property[i].id,keys:new Map()}
      return {form:store(this.state,entry),name:form.name[1],fields:list.UsedField.map(f=>f.Name)}
    } catch (e) { await this.release(form);throw e }
  }

  async page({form:id,limit=25,after,parent,search,from,to}) {
    const entry=this.get(id,'list')
    const {form,list,keys}=entry
    const scope=JSON.stringify([parent,search,from,to])
    if (parent && !keys.get(parent)?.folder) throw Error('Выберите папку из этого списка')
    if (after && keys.get(after)?.scope!==scope) throw Error('Курсор не соответствует списку или фильтру')
    if (from && to && from>to) throw Error('Начало периода позже окончания')
    const keyType=list.KeyType.toUpperCase()
    const {response}=await this.post('dlist','query',{
      remoteKey:form.remotekey,dataPath:{id:[entry.property]},tableId:entry.tableId,
      list:{ChangeState:0,SettingsComposer:{},ChangesVersion:list.ChangesVersion},choiceMode:false,
      ...(form.cacheformid?{cacheableFormId:form.cacheformid}:{}),
      formUUID:form.fid,refresh:true,forward:true,autopos:false,page:limit+1,
      ...(after?{'#current':keyType,current:after,includeCurrent:false}:{}),
      source:1,showTree:false,'#filter':[],filter:[],
      ...(parent?{'#parent':keyType,parent,level:0}:{autoParent:true,level:-1,autoLevel:true}),
      ...(from||to?{period:{startDate:from?from+'T00:00:00':noDate,endDate:to?to+'T23:59:59':noDate,
        '#variant':periodType,variant:'Custom'}}:{}),
      presents:true,...(search?{ftext:search}:{}),allowAsync:false,waitTime:200,needDataDescr:true
    })
    if (!response) throw Error('1С не вернула список')
    const rows=decodeRows(response).filter(row=>!after || row.key!==after)
    const page=rows.slice(0,limit)
    for (const {key,folder} of page) if (key) keys.set(key,{folder,scope})
    const next=rows.length>limit?page.at(-1)?.key:null
    return {rows:page,next}
  }

  async objectForm({form:id,key}) {
    const {list,keys,type}=this.get(id,'list')
    const row=keys.get(key)
    if (!row) throw Error('Сначала получите строку через demo_rows')
    const prm=[{name:'Ключ','#val':list.KeyType.toUpperCase(),val:key}]
    if (type==='Справочник' && list.HierAvailable)
      prm.push({name:'ЭтоГруппа','#val':booleanType,val:row.folder})
    return this.open({id:'urn:form:md:0:'+list.MainTable,prms:{prm}})
  }
  async card({form:id,key}) {
    const form=await this.objectForm({form:id,key})
    try {
      const data=decodeObject(form,await this.schema(form))
      if (data.Ссылка!==key && data.Ref!==key) throw Error('Ссылка в карточке не совпала с выбранной строкой')
      return {title:form.dd?.m?.attl,name:form.name[1],data}
    } finally { await this.release(form) }
  }
  async report(name,from,to,organization) {
    if (Boolean(from)!==Boolean(to) || from>to) throw Error('Укажите обе границы периода в хронологическом порядке')
    const form=await this.open({key:'Отчет.'+identifier(name)+'.Форма',prms:{prm:[]}})
    try {
      const {sheet,resultIndex}=await this.buildReport(form,await this.schema(form),from,to,organization)
      return {form:store(this.state,{kind:'report',form,sheet,resultIndex}),title:form.dd?.m?.attl,height:sheet.height}
    } catch (e) { await this.release(form);throw e }
  }

  async buildReport(form,{structure},from,to,organization) {
    let changes={}
    const root=structure.find(s=>s.name==='root')?.field
    const resultIndex=root?.findIndex(f=>f.name==='Результат')
    if (from || organization) {
      const index=root?.findIndex(f=>f.name==='Отчет')
      const fields=structure.find(s=>s.name===root?.[index]?.type?.name)?.field
      const update=new Map()
      function set(field,value) {
        const i=fields?.findIndex(f=>f.name===field)
        if (!(i>=0)) throw Error('Нет параметра отчёта '+field)
        update.set(i,value)
      }
      if (from) {
        set('НачалоПериода',from+'T00:00:00')
        set('КонецПериода',to+'T00:00:00')
      }
      if (organization) {
        const choices=root?.findIndex(f=>f.name==='СоответствиеОрганизаций')
        const allowed=form.props.v[choices]?.Property?.some(p=>p.Value?.Property?.some(
          item=>item.name==='Организация' && item.Value===organization))
        if (!allowed) throw Error('Организация отсутствует в настройках отчёта')
        set('Организация',organization)
      }
      const keys=[...update.keys()].sort((a,b)=>a-b)
      changes={sinDesc:0,sin:0,seq:0,structure:{fields:String(index),v:[
        {fields:keys.join(' '),v:keys.map(i=>update.get(i))}
      ]}}
    }
    const invoke=async (name,types=[],params=[],pchs={})=>{
      const result=await this.post('logForm','call',{
        rKey:form.remotekey,id:form.id,fid:form.fid,fover:form.fover,
        prm:{name,'#param':types,param:params},pchs,prms:form.prms,dd:form.dd
      })
      return result?.request
    }
    const job=await invoke('СформироватьОтчетНаСервере',[],[],changes)
    const status=job?.prm?.ret?.Property?.find(p=>p.name==='Статус')?.Value
    if (!['Выполнено','Выполняется'].includes(status)) throw Error('1С не подтвердила формирование отчёта')
    // Poll only the result of the same job. Never start a second report on retry.
    let empty=false
    for (const wait of status==='Выполняется'?[500,2000,3000]:[0]) {
      if (wait) await delay(wait)
      const result=await invoke('ЗагрузитьПодготовленныеДанныеНаСервере',[job.prm['#ret']],[job.prm.ret])
      const document=result?.pchs?.structure?.v?.find(v=>v?.changes?.fullDocumentWithoutContent || v?.changes?.fullDocument)?.changes
      const sheet=document?.fullDocumentWithoutContent??document?.fullDocument
      empty=sheet?.height===0 || (sheet?.height==null && sheet?.rowsItem?.length===1 && sheet.rowsItem[0].row?.empty===true)
      if ((sheet?.distributedKey || sheet?.rowsItem) && Number.isSafeInteger(sheet.height) && sheet.height>0)
        return {sheet,resultIndex}
    }
    if (empty) throw Error('1С вернула пустой табличный документ. Проверьте настройки отчёта. Это не нулевые обороты.')
    throw Error('Нет готового табличного документа')
  }

  async batch(name,periods,organization) {
    if (periods.some(({from,to})=>from>to)) throw Error('Начало периода позже окончания')
    const started=Date.now(),reports=[]
    const form=await this.open({key:'Отчет.'+identifier(name)+'.Форма',prms:{prm:[]}})
    let bytes=0,error
    try {
      const schema=await this.schema(form)
      for (const {from,to} of periods) {
        const {sheet}=await this.buildReport(form,schema,from,to,organization)
        if (sheet.height>500) throw Error('Больше 500 строк. Используйте demo_report и demo_report_rows')
        const rows=[]
        for(let offset=0;offset<sheet.height;offset+=100) {
          const page=await this.sheetRows(sheet,offset,100,'json')
          bytes+=Buffer.byteLength(JSON.stringify(page.rows))
          if(bytes>65536) throw Error('Превышен размер пакета. Используйте demo_report и demo_report_rows')
          rows.push(...page.rows)
        }
        reports.push({from,to,rows})
      }
    } catch (e) {
      if (/HTTP 40[12]/.test(e.message)) throw e
      error=e.message
    } finally { await this.release(form) }
    const remaining=periods.slice(reports.length)
    return {name,complete:!remaining.length,reports,remaining,error,elapsedMs:Date.now()-started}
  }

  async exportReport(id,format) {
    const {form,resultIndex}=this.get(id,'report')
    if (!(resultIndex>=0)) throw Error('Нет поля Результат в отчёте')
    const fileName='report.'+format
    const response=await this.post('moxel','write',{
      rKey:form.remotekey,formuuid:form.fid,props:{},path:String(resultIndex),
      fileName,fileType:format.toUpperCase(),fse:false
    })
    const location=response.request?.l?.[0]?.location
    if (!location) throw Error('Сервер не предоставил файл отчёта')
    const url=new URL(location,new URL('ru/',base))
    if (url.origin!==base.origin || !/^\/accounting\/ru\/e1cib\/tempstorage\/[a-f0-9-]{36}$/i.test(url.pathname))
      throw Error('Некорректная ссылка на временный файл')
    const file=await this.api.request(this.role,{
      path:url.pathname.slice(base.pathname.length),verb:'GET',readOnly:true,
      query:Object.fromEntries(url.searchParams),headers:{'vrs-session':'$session:vrs'}
    })
    const pdf=format==='pdf'
    if (!file.base64?.startsWith(pdf?'JVBER':'UEsDB')) throw Error('1С вернула другой формат файла')
    return {fileName,base64:file.base64,mimeType:pdf?'application/pdf':'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}
  }

  async reportRows({form,offset=0,limit=50,format='json'}) {
    const {sheet}=this.get(form,'report')
    return this.sheetRows(sheet,offset,limit,format)
  }

  async sheetRows(sheet,offset,limit,format) {
    const count=Math.max(0,Math.min(sheet.height-offset,limit))
    if (!count) return {rows:[],next:null}
    const indexes=Array.from({length:count},(_,i)=>offset+i)
    let data
    if (sheet.distributedKey) {
      const result=await this.post('moxel','getRowContents',{key:sheet.distributedKey,r:indexes,ro:[],o:[]})
      data=result.response?.row
    } else {
      data=indexes.map(i=>sheet.rowsItem.find(row=>row.index<=i && i<=(row.indexTo??row.index))?.row??{})
    }
    if (data?.length!==count) throw Error('1С вернула неполную страницу отчёта')
    const rows=data.map(row=>(row.c??[]).map(cell=>cell.t??''))
    const next=offset+count<sheet.height?offset+count:null
    if (format==='csv') return {next,csv:rows.map(row=>row.map(csvCell).join(';')).join('\r\n')}
    return {rows,next}
  }
}

function csvCell(value) {
  let text=String(value)
  if (/^\s*[=+@-]/.test(text) && !/^[+-]?[\d\s]+([.,]\d+)?$/.test(text)) text="'"+text
  return '"'+text.replaceAll('"','""')+'"'
}
