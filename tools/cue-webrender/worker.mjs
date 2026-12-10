// One process per Engine. Only the current frame and explicitly mounted assets are served.
import {spawn} from 'node:child_process'
import {existsSync, mkdtempSync, readFileSync, realpathSync, rmSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join, sep, extname} from 'node:path'
import {createInterface} from 'node:readline'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'

const browser = process.env.CUE_BROWSER || ['ProgramFiles','ProgramFiles(x86)','LOCALAPPDATA']
  .flatMap(k=>['Microsoft/Edge','Google/Chrome'].map(v=>join(process.env[k]||'',v,'Application',v.includes('Edge')?'msedge.exe':'chrome.exe')))
  .find(existsSync)
if (!browser) throw Error('Install Edge or Chrome or set CUE_BROWSER')
const profile = mkdtempSync(join(tmpdir(),'cue-cdp-'))
const child = spawn(browser, ['--headless=new','--no-first-run','--no-default-browser-check',
  '--disable-background-networking','--disable-extensions','--disable-sync','--disable-component-update',
  '--use-gl=angle','--use-angle=d3d11','--enable-webgl','--ignore-gpu-blocklist',
  '--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'], {windowsHide:true,stdio:'ignore'})
const secret = '/'+randomBytes(24).toString('hex')+'/'
let media = {}, origin
const roots = new Map()
const clockScript = `<script>
(() => {
  let seed = 12345, ms = 0
  const NativeDate = Date
  window.__cueClock = (frame, t) => { seed = 12345 ^ frame; ms = Math.round(t * 1000) }
  Math.random = () => ((seed = Math.imul(1664525, seed) + 1013904223 >>> 0) / 4294967296)
  objectClock()
  function objectClock() {
    window.Date = new Proxy(NativeDate, {
      apply: () => new NativeDate(ms).toString(),
      construct: (target, args, receiver) => Reflect.construct(target, args.length ? args : [ms], receiver),
      get: (target, key) => key === 'now' ? () => ms : Reflect.get(target,key),
    })
    Object.defineProperty(performance, 'now', { value: () => ms })
    window.requestAnimationFrame = () => { throw Error('use __cueRender') }
  }
})()
</script>`
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.png':'image/png','.jpg':'image/jpeg','.ttf':'font/ttf','.woff2':'font/woff2','.svg':'image/svg+xml'}
const server=createServer((req,res)=>{
  try {
    if(req.method!=='GET'||req.headers.host!==origin.host||!req.url.startsWith(secret)) throw Error()
    const path=decodeURIComponent(req.url.slice(secret.length))
    const [mount,...parts]=path.split('/')
    let data=media[path]
    if (!data) {
      const root=roots.get(mount), file=realpathSync(join(root,...parts))
      if(!file.startsWith(root+sep)||!types[extname(file)]) throw Error()
      data=readFileSync(file)
      if (extname(file)==='.html') {
        const entry=data.toString('utf8')
        const doctype=entry.match(/^\s*<!doctype[^>]*>/i)
        data=doctype ? doctype[0]+clockScript+entry.slice(doctype[0].length) : '<!doctype html>'+clockScript+entry
      }
    }
    res.writeHead(200,{'content-type':types[extname(path)],'cache-control':'no-store',
      'content-security-policy':"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"}).end(data)
  } catch {res.writeHead(404).end()}
})
const sessions=new Map(), pending=new Map()
let ws,seq=0
function call(method,params={},sessionId){
  return new Promise((resolve,reject)=>{
    const id=++seq
    const timer=setTimeout(()=>{pending.delete(id);reject(Error(method+' timeout'))},30000)
    pending.set(id,msg=>{
      clearTimeout(timer)
      if(msg.error) reject(Error(method+': '+msg.error.message))
      else resolve(msg.result)
    })
    ws.send(JSON.stringify({id,method,params,sessionId}))
  })
}
async function evaluate(session,expression){
  const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},session)
  if(r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text)
  return r.result.value
}
async function render({instance,dir,library,config,frame,images}){
  let session=sessions.get(instance)
  if(!session){
    const mount='scene'+sessions.size
    roots.set(mount,realpathSync(dir))
    for(const name of ['fonts','materials','vendor']){
      const path=join(library,name)
      if(existsSync(path)) roots.set(name,realpathSync(path))
    }
    const {targetId}=await call('Target.createTarget',{url:'about:blank'})
    session=(await call('Target.attachToTarget',{targetId,flatten:true})).sessionId
    const send=(m,p)=>call(m,p,session)
    await send('Fetch.enable',{patterns:[{urlPattern:'*'}]})
    await send('Network.enable')
    await send('Network.setBlockedURLs',{urls:['https://*','file://*','ftp://*','ws://*','wss://*']})
    await send('Emulation.setDeviceMetricsOverride',{width:config.width,height:config.height,deviceScaleFactor:1,mobile:false})
    await send('Emulation.setDefaultBackgroundColorOverride',{color:{r:0,g:0,b:0,a:0}})
    const url=origin.href+mount+'/scene.html'
    await send('Page.navigate',{url})
    for(let i=0;i<500;i++){
      if(await evaluate(session,'location.href==='+JSON.stringify(url)+' && document.readyState==="complete"')) break
      await new Promise(r=>setTimeout(r,10))
    }
    config.materialsBaseUrl=origin.href+'materials/'
    await evaluate(session,'(async()=>{await window.__cueInit('+JSON.stringify(config)+');await document.fonts.ready})()')
    sessions.set(instance,session)
  }
  media=Object.create(null)
  frame.crops={}
  for(const [name,b64] of Object.entries(images)){
    const key='frame/'+name+'/'+frame.frame_index+'.jpg'
    media[key]=Buffer.from(b64,'base64')
    if(name==='source') frame.source_frame_url=origin.href+key
    else frame.crops[name]=origin.href+key
  }
  await evaluate(session,'window.__cueClock('+Number(frame.frame_index)+','+(Number(frame.t)||0)+');window.__cueRender('+JSON.stringify(frame)+')')
  return (await call('Page.captureScreenshot',{format:'png',fromSurface:true,optimizeForSpeed:true},session)).data
}
try {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  origin=new URL('http://127.0.0.1:'+server.address().port+secret)
  const file=join(profile,'DevToolsActivePort')
  for(let i=0;i<400&&!existsSync(file)&&child.exitCode===null;i++) await new Promise(r=>setTimeout(r,50))
  const [port,path]=readFileSync(file,'utf8').trim().split(/\r?\n/)
  ws=new WebSocket('ws://127.0.0.1:'+port+path)
  ws.onmessage=e=>{
    const msg=JSON.parse(e.data)
    if(msg.method==='Fetch.requestPaused'){
      const {request,requestId}=msg.params
      const allowed=request.url.startsWith(origin.href)
      const params=allowed?{requestId}:{requestId,errorReason:'BlockedByClient'}
      void call(allowed?'Fetch.continueRequest':'Fetch.failRequest',params,msg.sessionId).catch(()=>{})
    }
    pending.get(msg.id)?.(msg)
    pending.delete(msg.id)
  }
  await once(ws,'open')
  for await(const line of createInterface({input:process.stdin})){
    try {process.stdout.write(await render(JSON.parse(line))+'\n')}
    catch(e){process.stdout.write('!'+String(e.stack).replaceAll(/\r?\n/g,' ')+'\n')}
  }
} finally {
  if(ws?.readyState===1) ws.send(JSON.stringify({id:++seq,method:'Browser.close'}))
  ws?.close()
  server.close()
  if(child.exitCode===null) await Promise.race([once(child,'exit'),new Promise(r=>setTimeout(r,1500))])
  if(child.exitCode===null) child.kill()
  try { rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:150}) }
  catch(e) { process.stderr.write('cue-webrender profile cleanup: '+e.message+'\n') }
}
