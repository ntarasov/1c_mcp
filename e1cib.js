const headers = {Accept:'application/json','Content-Type':'application/json; charset=utf-8'}

export async function discover(api,role) {
  const page = await api.request(role,{verb:'GET',path:'ru/',readOnly:true})
  const version = page.text?.match(/\bvar\s+VERSION\s*=\s*["'](\d+(?:\.\d+){3})["']/)?.[1]
  if (!version || !/\bvar\s+E1CIB\s*=\s*["']e1cib["']/.test(page.text))
    throw Error('Не удалось определить версию веб-клиента 1С')
  const settings = await api.request(role,{
    verb:'POST',path:'ru/e1cib/additionalAuthSettings',headers,
    query:{version:1,sysver:version},format:'text',body:'',readOnly:true
  })
  const {text} = await api.request(role,{verb:'GET',path:'ru/e1cib/users',headers,readOnly:true})
  if (typeof text!=='string' || /<html/i.test(text)) throw Error('Недопустимый список пользователей')
  const users = text.replace(/^\uFEFF/,'').split(/\r?\n/).filter(Boolean)
  return {version,authTypes:settings.json?.lcinfo?.authTypes ?? [],users}
}
