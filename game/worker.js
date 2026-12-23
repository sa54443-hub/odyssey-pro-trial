'use strict';
const root=new URL(self.registration.scope),prefix=root.pathname+'run/',sessions=new Map(),pieces=new Map();
self.addEventListener('install',event=>event.waitUntil(self.skipWaiting()));
self.addEventListener('activate',event=>event.waitUntil(self.clients.claim()));
const wait=t=>new Promise(r=>setTimeout(r,t));
async function getBytes(path){
 for(let n=0;n<3;n++){
  try{
   const r=await fetch(new URL(path,root),{credentials:'omit',referrerPolicy:'no-referrer',cache:n?'reload':'default'});
   if(!r.ok)throw Error('file '+r.status);
   return new Uint8Array(await r.arrayBuffer());
  }catch(e){if(n===2)throw e;await wait(270*(1+n))}
 }
}
async function open(bytes,key){
 return new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.subarray(0,12)},key,bytes.subarray(12)));
}
async function register(d){
 const key=await crypto.subtle.importKey('raw',d.pass,'AES-GCM',false,['decrypt']);
 const data=await open(await getBytes('book-'+d.rev+'.bin'),key);
 const {index,partSize}=JSON.parse(new TextDecoder().decode(data));
 if(!index['index.html'])throw Error('Missing entry');
 const entry={index,partSize,key,rev:d.rev};sessions.set(d.id,entry);return entry;
}
self.addEventListener('message',event=>{
 const d=event.data;
 if(!event.source?.url||!d||d.type!=='od-session'||!/^[a-f0-9]{24}$/.test(d.id)||!/^[a-f0-9]{20}$/.test(d.rev))return;
 const u=new URL(event.source.url);
 if(u.origin!==root.origin||![root.pathname,root.pathname+'index.html'].includes(u.pathname))return;
 event.waitUntil(register(d).then(()=>event.ports[0]?.postMessage(true)).catch(()=>event.ports[0]?.postMessage(false)));
});
const pending=new Map();
async function recover(id){
 for(const target of await self.clients.matchAll({type:'window',includeUncontrolled:true})){
  if(new URL(target.url).pathname===root.pathname||new URL(target.url).pathname===root.pathname+'index.html')target.postMessage({request:id});
 }
 for(let i=0;i<70&&!sessions.has(id);i++)await wait(100);
 return sessions.get(id);
}
async function getSession(id){
 if(sessions.has(id))return sessions.get(id);
 if(!pending.has(id))pending.set(id,recover(id).finally(()=>pending.delete(id)));
 return pending.get(id);
}
function chunk(name,s){
 const tag=s.rev+name;
 if(pieces.has(tag))return pieces.get(tag);
 const p=getBytes('p/'+name+'.bin').then(b=>open(b,s.key)).catch(e=>{pieces.delete(tag);throw e});
 if(pieces.size>=12)pieces.delete(pieces.keys().next().value);
 pieces.set(tag,p);return p;
}
async function serve(req,route){
 const id=route.slice(0,24),file=decodeURIComponent(route.slice(25)),s=await getSession(id);
 if(!s||!Object.hasOwn(s.index,file))return new Response('Unavailable',{status:404});
 const [mime,length,zipped,parts]=s.index[file];
 const headers=new Headers({'Content-Type':mime+(mime.startsWith('text/')?'; charset=utf-8':''),'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Accept-Ranges':'bytes'});
 const match=/^bytes=(\d*)-(\d*)$/i.exec(req.headers.get('range')||'');
 const low=!match?0:match[1]?Number(match[1]):Math.max(length-Number(match[2]),0);
 const high=match&&match[2]&&match[1]?Math.min(Number(match[2]),length-1):length-1;
 if(low>high||low>=length)return new Response(null,{status:416,headers:{'Content-Range':'bytes */'+length}});
 if(match)headers.set('Content-Range','bytes '+low+'-'+high+'/'+length);
 headers.set('Content-Length',String(high-low+1));
 const opts={headers,status:match?206:200};
 if(req.method==='HEAD')return new Response(null,opts);
 let i=zipped?0:Math.floor(low/s.partSize),last=zipped?parts.length-1:Math.floor(high/s.partSize),cancelled=false;
 const stream=new ReadableStream({
  async pull(c){
   if(i>last){c.close();return}
   const n=i++,b=await chunk(parts[n],s);
   if(cancelled)return;
   const offset=n*s.partSize;
   c.enqueue(zipped?b:b.subarray(Math.max(0,low-offset),Math.min(b.length,high+1-offset)));
   if(i>last)c.close();
  },cancel(){cancelled=true}
 });
 if(!zipped)return new Response(stream,opts);
 const clear=stream.pipeThrough(new DecompressionStream('gzip'));
 if(!match)return new Response(clear,opts);
 const content=await new Response(clear).arrayBuffer();
 return new Response(content.slice(low,high+1),opts);
}
self.addEventListener('fetch',event=>{
 const u=new URL(event.request.url);
 if(u.origin!==root.origin||!u.pathname.startsWith(prefix))return;
 event.respondWith(serve(event.request,u.pathname.slice(prefix.length)).catch(()=>new Response('Load failed',{status:503})));
});
