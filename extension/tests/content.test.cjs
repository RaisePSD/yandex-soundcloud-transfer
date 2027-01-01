const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const C=require('../core.js');
const code=fs.readFileSync(require.resolve('../content.js'),'utf8');
const URL='https://soundcloud.com/test-artist/blue-forest';
const SEARCH=C.searchUrl({artist:'Test Artist',title:'Blue Forest'});
const NAME='Яндекс abcdef1234 — 01';
const ROW='.addToPlaylistItem, .addToPlaylistList__item';
const CARD='.sound.searchItem__trackItem, .searchItem__trackItem';
const BUTTONS='button,[role="button"]';
class Element{
  constructor(text='',attrs={},queries=()=>[],click=()=>{}){
    this.innerText=text;this.textContent=text;this.attrs=attrs;this.isConnected=true;this.disabled=false;this.queries=queries;
    this.classList={contains:cls=>(attrs.class||'').split(' ').includes(cls)};
    this.clicked=0;this.handler=click;
  }
  querySelectorAll(s){return this.queries(s);}
  getAttribute(k){return this.attrs[k]??null;}
  getClientRects(){return [1];}
  scrollIntoView(){}
  click(){this.clicked++;this.handler();}
}
function fixture({already=false,missing=false,blocked=false,duplicate=false,login=false,emptySearch=false,unknownSearch=false}={}){
  let dialog=false,listener,time=10000;
  const title=new Element('Blue Forest',{href:'/test-artist/blue-forest'});
  const artist=new Element('Test Artist');
  const create=new Element('Create playlist');
  const signIn=new Element('Sign in');
  const action=new Element('Add to playlist',{},()=>[],()=>{dialog=true;});
  let added=already;
  const add=new Element(already?'Added':'Add to playlist',{},()=>[],()=>{added=true;add.textContent=add.innerText='Added';});
  const link=new Element(NAME,{title:NAME});
  const row=new Element('',{class:'addToPlaylistItem'},s=>{
    if(s==='.addToPlaylistItem__titleLink, a[title], a.addToPlaylistItem__title')return [link];
    if(s==='button.addToPlaylistButton'||s===BUTTONS)return [add];return [];
  });
  const row2=new Element('',{class:'addToPlaylistItem'},row.queries);
  const card=new Element('',{},s=>s==='a.soundTitle__title'?[title]:s==='a.soundTitle__username'?[artist]:s==='button.sc-button-addtoset'?[action]:[]);
  const emptyCopy="Sorry we didn’t find any\\nresults for “Test Artist Blue Forest”";
  const body={innerText:blocked?'Too many requests':emptySearch?emptyCopy:'',textContent:blocked?'Too many requests':emptySearch?emptyCopy:''};
  const document={body,querySelector:()=>null,querySelectorAll:s=>{
    if(s===CARD)return emptySearch||unknownSearch?[]:[card];
    if(s===ROW)return dialog&&!missing?(duplicate?[row,row2]:[row]):[];
    if(s.includes('button')||s.includes('role'))return [...(dialog?[create]:[]),...(login?[signIn]:[])];
    return [];
  }};
  const context=vm.createContext({TransferCore:C,document,location:{href:SEARCH},performance:{timeOrigin:111},
    Date:{now:()=>time},getComputedStyle:()=>({display:'block',visibility:'visible'}),setTimeout:fn=>{time+=300;queueMicrotask(fn);return 1;},
    chrome:{runtime:{id:'testid',getURL:path=>'chrome-extension://testid/'+path,onMessage:{addListener:fn=>listener=fn}}}});
  vm.runInContext(code,context);
  function call(action,data={}){
    return new Promise(resolve=>listener({scope:'sc-transfer-v1',action,token:'token',...data},{id:'testid',url:'chrome-extension://testid/dashboard.html'},resolve));
  }
  return {call,add,action,get added(){return added;}};
}
test('content script reads visible result metadata only',async()=>{
  const f=fixture(),r=await f.call('search',{expected:SEARCH});
  assert.equal(r.ok,true);assert.equal(r.candidates.length,1);assert.equal(r.candidates[0].url,URL);
});
test('exact track and exact playlist, confirmed added',async()=>{
  const f=fixture(),r=await f.call('add',{trackUrl:URL,playlist:NAME,expected:SEARCH,fromSearch:true});
  assert.equal(r.ok,true);assert.equal(r.status,'added');assert.equal(f.add.clicked,1);
});
test('already added is not toggled',async()=>{
  const f=fixture({already:true}),r=await f.call('add',{trackUrl:URL,playlist:NAME,expected:SEARCH,fromSearch:true});
  assert.equal(r.status,'already');assert.equal(f.add.clicked,0);
});
test('missing playlist makes create action available without clicking save',async()=>{
  const f=fixture({missing:true}),r=await f.call('add',{trackUrl:URL,playlist:NAME,expected:SEARCH,fromSearch:true});
  assert.equal(r.status,'create_ready');assert.equal(f.add.clicked,0);
});
test('ambiguous playlist stops without modification',async()=>{
  const f=fixture({duplicate:true}),r=await f.call('add',{trackUrl:URL,playlist:NAME,expected:SEARCH,fromSearch:true});
  assert.equal(r.ok,false);assert.equal(f.add.clicked,0);assert.match(r.error,/Несколько/);
});
test('site rate limit stops instead of bypassing',async()=>{
  const f=fixture({blocked:true}),r=await f.call('add',{trackUrl:URL,playlist:NAME,expected:SEARCH,fromSearch:true});
  assert.equal(r.ok,false);assert.equal(f.action.clicked,0);assert.match(r.error,/ограничение/);
});
test('logged out browser stops instead of reading or entering credentials',async()=>{
  const f=fixture({login:true}),r=await f.call('search',{expected:SEARCH});
  assert.equal(r.ok,false);assert.match(r.error,/просит войти/);
});
test('changed page and foreign track are refused',async()=>{
  const f=fixture(),r=await f.call('add',{trackUrl:'https://other.invalid/a/b',playlist:NAME,expected:SEARCH,fromSearch:true});
  assert.equal(r.ok,false);assert.equal(f.action.clicked,0);
  const r2=await f.call('search',{expected:'https://soundcloud.com/search/sounds?q=other'});assert.equal(r2.ok,false);
});

test('explicit empty search responds immediately, with no candidates',async()=>{
  const r=await fixture({emptySearch:true}).call('search',{expected:SEARCH});
  assert.equal(r.ok,true);assert.equal(r.status,'empty');assert.equal(r.candidates.length,0);
});
test('unknown empty page returns a typed search timeout, not a confirmed missing track',async()=>{
  const r=await fixture({unknownSearch:true}).call('search',{expected:SEARCH});
  assert.equal(r.ok,false);assert.equal(r.code,'SEARCH_TIMEOUT');
});
test('rate limit remains fatal when there are no result cards',async()=>{
  const r=await fixture({blocked:true,emptySearch:true}).call('search',{expected:SEARCH});
  assert.equal(r.ok,false);assert.equal(r.code,'STOP');
});
