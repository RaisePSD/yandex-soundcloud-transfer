const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const C=require('../core.js');
const code=fs.readFileSync(require.resolve('../dashboard.js'),'utf8');
class El{
  constructor(){this.children=[];this.handlers={};this.hidden=false;this.disabled=false;this.className='';this.classList={toggle(){}};this.value='';this.textContent='';}
  addEventListener(n,fn){this.handlers[n]=fn;}
  append(...v){for(const x of v){x.parent=this;this.children.push(x);}}
  replaceChildren(...v){this.children=v;}
  get firstElementChild(){return this.children[0];}
  focus(){}
  remove(){if(this.parent)this.parent.children=this.parent.children.filter(x=>x!==this);}
}
const settle=()=>new Promise(r=>setTimeout(r,5));
function setup(){
  const nodes=new Map();
  const el=id=>{if(!nodes.has(id))nodes.set(id,new El());return nodes.get(id);};
  const document={getElementById:el,querySelector:()=>el('file-label'),createElement:()=>new El(),body:new El()};
  const data={};let tab=null,doc=0,lock=false,failAt=2,manualAt=0,autoAt=0,createCalls=0,failCreate=false,fast=false,fastCalls=0,addCalls=[],emptyAt=0,issues=[],weakAt=0,belowAt=0,importSteps=0,editBlocks={},editAttempts={};
  function block(kind){editAttempts[kind]=(editAttempts[kind]||0)+1;if(editBlocks[kind]>0){editBlocks[kind]--;throw Error('Tabs cannot be edited right now (user may be dragging a tab).');}}
  const tabs=new Map();let nextId=0,maxTabs=0;
  function navigate(id,url){doc++;tab={id,windowId:2,url,status:'complete',doc,injected:false};tabs.set(id,tab);return tab;}
  const chrome={
    storage:{local:{
      get:async k=>Object.fromEntries((Array.isArray(k)?k:[k]).map(key=>[key,structuredClone(data[key])])),
      set:async v=>{Object.assign(data,structuredClone(v));}
    }},
    scripting:{executeScript:async({target,func,args})=>{if(func){assert.ok(tabs.get(target.tabId).url.startsWith('https://music.yandex.ru/'));if(args[1])return [{result:{ready:true,advertised:2}}];importSteps++;return [{result:{ready:true,advertised:2,rows:[{artist:'A — B',title:'Song 1'},{artist:'Artist 2',title:'Song 2'}],top:100,height:200,end:true}}];}tabs.get(target.tabId).injected=true;}},
    windows:{update:async()=>{}},
    tabs:{
      getCurrent:async()=>({id:99}),
      create:async opt=>{block('create');const t=navigate(++nextId,opt.url);maxTabs=Math.max(maxTabs,tabs.size);return t;},
      update:async(id,opt)=>{block('update');if(opt.url)navigate(id,opt.url);return id===99?{id:99,windowId:2}:tabs.get(id);},
      reload:async id=>{block('reload');navigate(id,tabs.get(id).url);},
      remove:async id=>{block('remove');tabs.delete(id);},
      get:async id=>{if(!tabs.has(id))throw Error('missing');return tabs.get(id);},
      sendMessage:async(id,m)=>{
        const tab=tabs.get(id);if(!tab?.injected)throw Error('No receiving end');
        if(m.action==='ping')return {ok:true,href:tab.url,documentId:String(tab.doc)};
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
          assert.equal(tab.url,m.expected,'Search must use matching tab');
          const q=new URL(m.expected).searchParams.get('q');
          const num=q.match(/Artist (\d+)/)[1];
          if(issues.includes(Number(num)))return {ok:false,code:'SEARCH_TIMEOUT',error:'search timeout'};
          if(emptyAt===Number(num))return {ok:true,status:'empty',candidates:[]};
          return {ok:true,candidates:[{artist:belowAt===Number(num)?'QQQQQQQQQ':weakAt===Number(num)?'QQQQQQQQQ':'Artist '+num,title:belowAt===Number(num)?'ZZZZZZZZ':'Song '+num,url:'https://soundcloud.com/artist-'+num+'/song-'+num}]};
        }
        if(m.action==='create'){createCalls++;if(failCreate)return {ok:false,error:'connection lost after Save'};autoAt=0;return {ok:true,status:'creation_submitted'};}
        if(m.action==='add'){
          assert.equal(tab.url,m.expected,'Add must happen on the same tab as its search results');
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
    get tab(){return tab;},setManual:n=>manualAt=n,setFail:n=>failAt=n,setAuto:n=>autoAt=n,setFailCreate:v=>failCreate=v,get createCalls(){return createCalls;},setFast:v=>fast=v,setEmpty:n=>emptyAt=n,setIssues:v=>issues=v,get fastCalls(){return fastCalls;},get docs(){return doc;},get maxTabs(){return maxTabs;},get openTabs(){return tabs.size;},setWeak:n=>weakAt=n,setBelow:n=>belowAt=n,get importSteps(){return importSteps;},blockEdits:(kind,n)=>editBlocks[kind]=n,get editAttempts(){return editAttempts;}};
}
async function load(f,count=7){
  await settle();
  f.el('paste').value=Array.from({length:count},(_,i)=>'Artist '+(i+1)+' — Song '+(i+1)).join('\n');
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

test('500 tracks with 5 tabs, no extra navigation per add, no remaining worker tabs',async()=>{
  const f=setup();await load(f,500);f.setFail(0);
  await f.invoke('all');
  assert.equal(C.counts(f.project).added,500);
  assert.equal(f.el('added').textContent,'500');
  assert.equal(f.maxTabs,5);
  assert.equal(f.openTabs,0);
  assert.equal(f.docs,505);
  assert.equal(new Set(f.addCalls).size,500);
});
test('one tab mode and invalid selection',async()=>{
  const f=setup();await load(f);f.setFail(0);
  f.el('searchTabs').value='1';await f.invoke('searchTabs','change');
  f.el('searchTabs').value='15';await f.invoke('searchTabs','change');
  assert.equal(f.el('searchTabs').value,'1');
  await f.invoke('all');
  assert.equal(f.maxTabs,1);
  assert.equal(C.counts(f.project).added,7);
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

test('auto adds an imperfect candidate above 30%, skips below 30%, records percentage',async()=>{
  const f=setup();await load(f);f.setFail(0);f.setWeak(2);f.setBelow(3);
  await f.invoke('all');
  assert.equal(f.project.items[1].status,'added');
  assert.ok(f.project.items[1].match.score>=.30&&f.project.items[1].match.score<1);
  assert.match(f.project.items[1].note,/60%/);
  assert.equal(f.project.items[2].status,'review');
  assert.ok(!f.addCalls.includes(3));
});
test('direct Yandex import collects metadata into same saved project model',async()=>{
  const f=setup();await settle();
  f.el('yandexUrl').value='https://music.yandex.ru/playlists/lk-test';
  await f.invoke('export');
  assert.equal(C.counts(f.project).total,2);
  assert.equal(f.project.tracks[0].artist,'A — B');
  assert.equal(f.openTabs,0);
  assert.ok(f.importSteps>=5);
});

test('temporary Chrome tab drag recovers create, update and cleanup without duplicate tabs or adds',async()=>{
  const f=setup();await load(f);f.setFail(0);f.blockEdits('create',2);f.blockEdits('update',3);f.blockEdits('remove',2);
  await f.invoke('all');
  assert.equal(C.counts(f.project).added,7);
  assert.equal(f.maxTabs,5);
  assert.equal(f.openTabs,0);
  assert.equal(new Set(f.addCalls).size,7);
  assert.ok(f.editAttempts.create>=7);
});
test('retry helper refuses non-tab errors and stops after bounded attempts',async()=>{
  let count=0;
  await assert.rejects(C.retryTabEdit(async()=>{count++;throw Error('Permission denied');},{wait:async()=>{}}),/Permission denied/);
  assert.equal(count,1);
  count=0;
  await assert.rejects(C.retryTabEdit(async()=>{count++;throw Error('Tabs cannot be edited right now (user may be dragging a tab).');},{wait:async()=>{},attempts:3}),/Chrome всё ещё/);
  assert.equal(count,3);
});
test('direct Yandex import recovers transient tab creation and cleanup error',async()=>{
  const f=setup();await settle();f.blockEdits('create',1);f.blockEdits('remove',1);
  f.el('yandexUrl').value='https://music.yandex.ru/playlists/lk-test';
  await f.invoke('export');
  assert.equal(C.counts(f.project).total,2);
  assert.equal(f.openTabs,0);
});
