const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const C=require('../core.js');
const code=fs.readFileSync(require.resolve('../dashboard.js'),'utf8');
class El{
  constructor(){this.children=[];this.handlers={};this.hidden=false;this.disabled=false;this.className='';this.classList={toggle(){}};this.value='';this.textContent='';}
  addEventListener(n,fn){this.handlers[n]=fn;}
  append(...v){this.children.push(...v);}
  replaceChildren(...v){this.children=v;}
  get firstElementChild(){return this.children[0];}
  focus(){}
  remove(){}
}
const settle=()=>new Promise(r=>setTimeout(r,5));
function setup(){
  const nodes=new Map();
  const el=id=>{if(!nodes.has(id))nodes.set(id,new El());return nodes.get(id);};
  const document={getElementById:el,querySelector:()=>el('file-label'),createElement:()=>new El(),body:new El()};
  const data={};let tab=null,doc=0,injected=false,lock=false,failAt=2,manualAt=0,autoAt=0,createCalls=0,failCreate=false,fast=false,fastCalls=0,addCalls=[],emptyAt=0,issues=[];
  function navigate(url){doc++;injected=false;tab={id:1,windowId:2,url,status:'complete'};}
  const chrome={
    storage:{local:{
      get:async k=>({[k]:structuredClone(data[k])}),
      set:async v=>{Object.assign(data,structuredClone(v));}
    }},
    scripting:{executeScript:async()=>{injected=true;}},
    windows:{update:async()=>{}},
    tabs:{
      getCurrent:async()=>({id:99}),
      create:async opt=>{navigate(opt.url);return tab;},
      update:async(id,opt)=>{if(opt.url)navigate(opt.url);return id===99?{id:99,windowId:2}:tab;},
      reload:async()=>{navigate(tab.url);},
      get:async()=>{if(!tab)throw Error('missing');return tab;},
      sendMessage:async(id,m)=>{
        if(!injected)throw Error('No receiving end');
        if(m.action==='ping')return {ok:true,href:tab.url,documentId:String(doc)};
        if(m.action==='check'||m.action==='cancel')return {ok:true};
        if(m.action==='search_fast'){
          if(!fast)return {ok:true,status:'fallback'};
          fastCalls++;tab.url=m.expected;
          const q=new URL(m.expected).searchParams.get('q'),num=q.match(/Artist (\d+)/)[1];
          if(issues.includes(Number(num)))return {ok:false,code:'SEARCH_TIMEOUT',error:'search timeout'};
          if(emptyAt===Number(num))return {ok:true,status:'fast',candidates:[]};
          return {ok:true,status:'fast',candidates:[{artist:'Artist '+num,title:'Song '+num,url:'https://soundcloud.com/artist-'+num+'/song-'+num}]};
        }
        if(m.action==='search'){
          const q=new URL(m.expected).searchParams.get('q');
          const num=q.match(/Artist (\d+)/)[1];
          if(issues.includes(Number(num)))return {ok:false,code:'SEARCH_TIMEOUT',error:'search timeout'};
          if(emptyAt===Number(num))return {ok:true,status:'empty',candidates:[]};
          return {ok:true,candidates:[{artist:'Artist '+num,title:'Song '+num,url:'https://soundcloud.com/artist-'+num+'/song-'+num}]};
        }
        if(m.action==='create'){createCalls++;if(failCreate)return {ok:false,error:'connection lost after Save'};autoAt=0;return {ok:true,status:'creation_submitted'};}
        if(m.action==='add'){
          const num=Number(m.trackUrl.match(/song-(\d+)/)[1]);addCalls.push(num);
          if(failAt===num){failAt=0;return {ok:false,error:'browser error'};}
          if(autoAt===num)return {ok:true,status:'create_ready'};
          if(manualAt===num){manualAt=0;return {ok:true,status:'needs_playlist'};}
          return {ok:true,status:'already'};
        }
      },
      onRemoved:{addListener:()=>{}}
    }
  };
  const ctx=vm.createContext({
    TransferCore:C,document,chrome,crypto:globalThis.crypto,TextEncoder,URL,Blob,
    structuredClone,confirm:()=>true,window:{addEventListener:()=>{}},
    navigator:{locks:{request:async(name,opts,fn)=>{if(lock)return fn(null);lock=true;try{return await fn({});}finally{lock=false;}}},clipboard:{writeText:async()=>{}}},
    setTimeout:(fn,ms)=>ms>5000?setTimeout(fn,ms):setTimeout(fn,0),clearTimeout
  });
  vm.runInContext(code,ctx);
  function invoke(id,event='click'){return el(id).handlers[event]?.({});}
  return {el,invoke,data,addCalls,get project(){return data['project:'+data.lastProject];},
    get tab(){return tab;},setManual:n=>manualAt=n,setFail:n=>failAt=n,setAuto:n=>autoAt=n,setFailCreate:v=>failCreate=v,get createCalls(){return createCalls;},setFast:v=>fast=v,setEmpty:n=>emptyAt=n,setIssues:v=>issues=v,get fastCalls(){return fastCalls;},get docs(){return doc;}};
}
async function load(f){
  await settle();
  f.el('paste').value=Array.from({length:7},(_,i)=>'Artist '+(i+1)+' — Song '+(i+1)).join('\n');
  f.invoke('loadText');for(let i=0;i<100&&!f.project;i++)await settle();
  assert.ok(f.project);
}
test('dashboard saves first confirmation on failure and resumes without re-adding',async()=>{
  const f=setup();await load(f);
  await f.invoke('test');
  assert.equal(f.project.items[0].status,'added');
  assert.equal(f.project.items[1].status,'error');
  assert.deepEqual(f.addCalls,[1,2]);
  await f.invoke('all');
  assert.equal(C.counts(f.project).added,7);
  assert.deepEqual(f.addCalls,[1,2,2,3,4,5,6,7]);
});
test('dashboard asks for manual first playlist, then confirms and resumes batch',async()=>{
  const f=setup();await load(f);f.setFail(0);f.setManual(1);
  const run=f.invoke('test');
  for(let i=0;i<200&&(f.el('manual').hidden||!f.el('playlistName').textContent);i++)await settle();
  assert.match(f.el('playlistName').textContent,/^Яндекс [a-f0-9]{10} — 01$/);
  f.invoke('confirmPlaylist');
  await run;
  assert.equal(C.counts(f.project).added,5);
  assert.deepEqual(f.addCalls,[1,1,2,3,4,5]);
});

test('dashboard automatically creates, then reopens Add dialog to verify actual membership',async()=>{
  const f=setup();await load(f);f.setFail(0);f.setAuto(1);
  await f.invoke('test');
  assert.equal(f.createCalls,1);
  assert.deepEqual(f.addCalls,[1,1,2,3,4,5]);
  assert.equal(C.counts(f.project).added,5);
  assert.equal(f.project.creationAttempts[C.playlistName(f.project,0)],'confirmed');
});
test('uncertain Save recorded before submission; resume does not create twice',async()=>{
  const f=setup();await load(f);f.setFail(0);f.setAuto(1);f.setFailCreate(true);
  await f.invoke('test');
  assert.equal(f.createCalls,1);
  assert.equal(f.project.creationAttempts[C.playlistName(f.project,0)],'attempted');
  assert.equal(f.project.items[0].status,'error');
  f.setFailCreate(false);
  const run=f.invoke('all');
  for(let i=0;i<200&&(f.el('manual').hidden||!f.el('playlistName').textContent);i++)await settle();
  assert.match(f.el('manualNote').textContent,/уже мог быть/);
  assert.equal(f.createCalls,1);
  await f.invoke('stop');
  await run;
  assert.equal(f.createCalls,1);
});

test('successful fast search keeps the same working document for following tracks',async()=>{
  const f=setup();await load(f);f.setFail(0);f.setFast(true);
  await f.invoke('test');
  assert.equal(C.counts(f.project).added,5);
  assert.equal(f.fastCalls,4);
  assert.equal(f.docs,2);
});

test('not-found track is skipped; all remaining tracks continue',async()=>{
  const f=setup();await load(f);f.setFail(0);f.setFast(true);f.setEmpty(2);
  await f.invoke('all');
  assert.equal(f.project.items[1].status,'missing');
  assert.equal(C.counts(f.project).added,6);
  assert.deepEqual(f.addCalls,[1,3,4,5,6,7]);
});
test('one isolated search timeout is recorded for review; remaining tracks continue',async()=>{
  const f=setup();await load(f);f.setFail(0);f.setIssues([2]);
  await f.invoke('all');
  assert.equal(f.project.items[1].status,'review');
  assert.equal(C.counts(f.project).added,6);
  assert.deepEqual(f.addCalls,[1,3,4,5,6,7]);
});
test('three consecutive search failures stop before further searches',async()=>{
  const f=setup();await load(f);f.setFail(0);f.setIssues([2,3,4]);
  await f.invoke('all');
  assert.equal(f.project.items[1].status,'review');
  assert.equal(f.project.items[2].status,'review');
  assert.equal(f.project.items[3].status,'review');
  assert.equal(f.project.items[4]?.status??'pending','pending');
  assert.deepEqual(f.addCalls,[1]);
});
