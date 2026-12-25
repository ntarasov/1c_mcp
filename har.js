import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { endpoint, root } from './api.js'

// Export structure only. Never copy request values or response bodies.
export function fromHar(har) {
  const methods = {}
  let index = 0
  for (const {request:r} of har.log.entries) {
    const url = new URL(r.url)
    if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) continue
    if (!['POST','GET','DELETE','PATCH','PUT'].includes(r.method)) continue
    const path = decodeURIComponent(url.pathname.slice(root.pathname.length))
    if (!path || /\.(css|js|png|svg|ico|woff2?)$/i.test(path)) continue
    try { endpoint(path) } catch { continue }
    const query = Object.fromEntries([...new Set(url.searchParams.keys())].map((k,i)=>[k,'$arg:q'+i]))
    const headers = Object.fromEntries((r.headers ?? [])
      .filter(h=>/^x-[\w-]+$/i.test(h.name) && !/^x-forwarded-/i.test(h.name))
      .map((h,i)=>[h.name,'$arg:h'+i]))
    const spec = {description:r.method+' '+path,verb:r.method,path,query,headers,private:true}
    if (r.postData) {
      const mime = r.postData.mimeType?.split(';')[0]
      spec.format = mime === 'application/json' ? 'json' :
        mime === 'application/x-www-form-urlencoded' ? 'form' :
        mime === 'text/plain' ? 'text' : 'base64'
      spec.body = '$arg:payload'
      if (['text/plain','application/octet-stream'].includes(mime)) headers['Content-Type']=mime
      else if (spec.format === 'base64') headers['Content-Type']='$arg:mime'
    }
    methods['request_'+(++index)] = spec
  }
  return {profiles:{demo:{}},methods}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const har = JSON.parse(await readFile(process.argv[2],'utf8'))
  console.log(JSON.stringify(fromHar(har),null,2))
}
