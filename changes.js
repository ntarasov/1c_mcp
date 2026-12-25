import {randomUUID} from 'node:crypto'
import {decodeObject} from './forms.js'

const structure='4238019D-7E49-4FC9-91DB-B6B951D5CF8E'
const bool='5D4125AD-F6E7-4313-BE32-F71D0AB60915'
const string='9B6ABF8B-0173-48E5-B0A0-83B21FCF63C5'
const modes={create:'Write',update:'Write',post:'Posting',unpost:'UndoPosting'}

export function writeParameters(type,operation) {
  const name='controller::write'
  if (type==='Справочник') return {name,'#param':[structure,bool,string],param:[{},false,'']}
  const Property=[{name:'РежимЗаписи','#Value':'27C7756C-E1CC-435E-962F-22DF9EEEE925',Value:modes[operation]}]
  if (operation==='post') Property.push({name:'РежимПроведения','#Value':'76665F04-21B6-4B9C-ABCE-ED319BDE7C6E',Value:'Regular'})
  return {name,'#param':[structure,bool,bool,string],param:[{Property},false,false,'']}
}

export function prepareFields(form,descr,changes) {
  const root=descr.structure.find(s=>s.name==='root').field
  const index=root.findIndex(f=>f.name==='Объект'||f.name==='Object')
  const fields=descr.structure.find(s=>s.name===root[index]?.type?.name)?.field
  const data=decodeObject(form,descr)
  const edits=Object.entries(changes).map(([field,value])=>{
    const i=fields.findIndex(f=>(f.nameRu??f.name)===field)
    const f=fields[i]
    if (!f || f.type?.object || f.mode==='r' || f.imode==='r' ||
        ['Ref','DataVersion','DeletionMark','Posted','IsFolder','Predefined','PredefinedDataName'].includes(f.name))
      throw Error('Поле недоступно для изменения: '+field)
    const before=data[field]
    if (!['string','number','boolean'].includes(typeof value) || typeof value!==typeof before)
      throw Error('Неверный тип поля '+field)
    if (f.type.length && value.length>f.type.length) throw Error('Превышена длина поля '+field)
    if (typeof before==='string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(before)
        && !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value)) throw Error('Требуется ссылка UUID')
    return {i,field,before,value}
  }).sort((a,b)=>a.i-b.i)
  const pchs=edits.length?{
    sinDesc:form.pdchs?.sin??0,sin:form.pdchs?.sinUo??0,seq:form.pdchs?.seqUo??0,
    structure:{fields:String(index),v:[{fields:edits.map(e=>e.i).join(' '),v:edits.map(e=>e.value)}]}
  }:{}
  return {edits,pchs,data}
}

export async function prepare(forms,{form:id,key,operation,changes={}}) {
  const entry=forms.get(id,'list')
  const {type}=entry
  const isNew=operation==='create'
  const posting=operation==='post'||operation==='unpost'
  if (!['Справочник','Документ'].includes(type) || (posting && type!=='Документ'))
    throw Error('Неподдерживаемая операция для вида объекта')
  if (isNew===Boolean(key)) throw Error('Для существующей записи нужен key, для новой не указывайте его')
  if (posting===Boolean(Object.keys(changes).length)) throw Error('Укажите изменения только для создания или редактирования')
  const form=isNew
    ? await forms.open({id:'urn:form:md:0:'+entry.list.MainTable,prms:{prm:[]}})
    : await forms.objectForm({form:id,key})
  try {
    const {edits,pchs,data}=prepareFields(form,await forms.schema(form),changes)
    const actualKey=data.Ссылка??data.Ref
    if (isNew && actualKey && actualKey!=='00000000-0000-0000-0000-000000000000')
      throw Error('Для создания требуется пустая карточка')
    if (!isNew && actualKey!==key) throw Error('Открыт другой объект')
    if (posting && (data.Проведен??data.Posted)!==(operation==='unpost')) throw Error('Неверное состояние проведения')
    if (operation==='update' && (data.Проведен??data.Posted)) throw Error('Нельзя редактировать проведённый документ')
    const token=randomUUID()
    const expires=Date.now()+120000
    forms.state.forms.set(token,{kind:'pending',form,type,operation,pchs,expires})
    return {token,expires:new Date(expires).toISOString(),operation,key,title:form.dd?.m?.attl,
      changes:edits.map(({field,before,value})=>({field,before,value}))}
  } catch (e) { await forms.release(form);throw e }
}

export async function commit(forms,token,confirm) {
  if (confirm!==true || process.env.ONEC_WRITE!=='1') throw Error('Запись не подтверждена')
  const {type,form,pchs,operation,expires}=forms.get(token,'pending')
  // Consume the token before I/O. A lost response must never cause automatic replay.
  forms.state.forms.delete(token)
  try {
    if (Date.now()>=expires) throw Error('Время подтверждения истекло')
    const payload={rKey:form.remotekey,id:form.id,fid:form.fid,
      ...(form.cacheformid?{cacheformid:form.cacheformid}:{}),
      ...(form.fop?.length?{fop:form.fop}:{}),fover:form.fover,
      ...(form.usver?{usver:form.usver}:{}),
      prm:writeParameters(type,operation),pchs,prms:form.prms,dd:form.dd}
    const result=await forms.post('logForm','call',payload).catch(()=>{
      throw Error('Статус записи неизвестен. Проверьте объект в 1С перед повтором.')
    })
    if (result?.request?.prm?.ret!==true) throw Error('1С не подтвердила запись. Проверьте объект.')
    return {operation,confirmed:true}
  } finally { await forms.release(form).catch(()=>{}) }
}
