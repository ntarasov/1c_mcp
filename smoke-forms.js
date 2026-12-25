import assert from 'node:assert/strict'

export async function checkForms(invoke,account) {
  const run=(name,args)=>invoke('demo_'+name,{account,...args})
  const checks=account==='seller'
    ? [['Справочник','Контрагенты']]
    : [['Документ','РеализацияТоваровУслуг']]
  for (const [type,name] of checks) {
    const {form}=account==='seller'
      ? await run('open',{section:'Справочники',id:(await run('find',{search:'Контрагенты'})).commands.find(c=>c.target?.name===name).id})
      : await run('list_open',{type,name})
    try {
      const first=await run('rows',{form,limit:1})
      assert.ok(first.rows[0].key)
      if (first.next) {
        const second=await run('rows',{form,limit:1,after:first.next})
        assert.notEqual(first.rows[0].key,second.rows[0].key)
      }
      const row=first.rows[0]
      const obj=row.folder?(await run('rows',{form,parent:row.key})).rows[0]:row
      const {data}=await run('card',{form,key:obj.key})
      assert.equal(data.Ссылка,obj.key)
      console.log(account,name,'fields',Object.keys(data).length)
      if (type==='Справочник') {
        const found=await run('rows',{form,search:'Банк'})
        assert.ok(found.rows.some(r=>r.data.Наименование.toLowerCase().includes('банк')))
      }
    } finally { assert.ok((await run('close',{form})).closed) }
  }
  if (account==='accountant') {
    const {form,height}=await run('report',{name:'ОборотноСальдоваяВедомость',from:'2025-01-01',to:'2025-12-31'})
    try {
      const {rows}=await run('report_rows',{form})
      assert.ok(rows.flat().some(s=>s.includes('Оборотно-сальдовая ведомость') && s.includes('2025')))
      const {csv}=await run('report_rows',{form,format:'csv'})
      assert.ok(csv.includes('Оборотно-сальдовая ведомость'))
      for (const format of ['xlsx','pdf']) {
        const file=await run('report_export',{form,format})
        assert.ok(file.base64.startsWith(format==='pdf'?'JVBER':'UEsDB'))
      }
      console.log('report height',height)
    } finally { assert.ok((await run('close',{form})).closed) }
  }
}
