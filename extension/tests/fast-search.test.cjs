const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const C=require('../core.js');
const code=fs.readFileSync(require.resolve('../content.js'),'utf8');
const CARD='.sound.searchItem__trackItem, .searchItem__trackItem';
const OLD=C.searchUrl({artist:'Old Artist',title:'Old Song'});
const NEW=C.searchUrl({artist:'New Artist',title:'New Song'});
class El{
  constructor(text='',attrs={},children=()=>[],action=()=>{}){
    this.innerText=text;this.textContent=text;this.attrs=attrs;this.isConnected=true;this.disabled=false;this.children=children;this.action=action;this.clicked=0;this.classList={contains:()=>false};this.labels=[];
  }
  getAttribute(k){return this.attrs[k]??null;}
  querySelectorAll(s){return this.children(s);}
  getClientRects(){return [1];}
  scrollIntoView(){}
  click(){this.clicked++;this.action();}
}
class Input extends El{
  constructor(){super('',{type:'search'});this._value='Old Artist Old Song';this.tagName='INPUT';}
  get value(){return this._value;}
  set value(v){this._value=v;}
  dispatchEvent(){}
}
function fixture({stale=false,blocked=false,empty=false,staleEmpty=false}={}){
  let listener,clock=10000,loc=new URL(OLD),cardName=staleEmpty?'':'Old',submits=0;
  const input=new Input();
  const submit=new El('Search',{type:'submit'},()=>[],()=>{
    submits++;loc=new URL(C.BASE+'/search/sounds?q='+encodeURIComponent(input.value));
    if(!stale&&!staleEmpty){
      cardName=empty?'':'New';
      doc.body.innerText=empty?"Sorry we didn't find any results for “New Artist New Song”":"";
    }
  });
  const form=new El('',{action:'/search',method:'get'},s=>s==='button[type="submit"],input[type="submit"],button.headerSearch__submit'?[submit]:[]);
  input.form=form;
  const card=()=>new El('',{},s=>s==='a.soundTitle__title'?[new El(cardName+' Song',{href:'/'+cardName.toLowerCase()+'/song'})]:s==='a.soundTitle__username'?[new El(cardName+' Artist')]:[]);
  const doc={body:{innerText:blocked?'Too many requests':staleEmpty?"Sorry we didn't find any results for “Old Artist Old Song”":''},querySelector:()=>null,querySelectorAll:s=>{
    if(s===CARD)return cardName?[card()]:[];
    if(s==='.headerSearch__input,.header__search input,header form input[type="search"],form.headerSearch input')return [input];
    return [];
  }};
  const location={get href(){return loc.href;},get pathname(){return loc.pathname;}};
  const context=vm.createContext({TransferCore:C,document:doc,location,URL,HTMLInputElement:Input,HTMLTextAreaElement:Input,
    Event:class{constructor(type){this.type=type;}},performance:{timeOrigin:111},Date:{now:()=>clock},
    getComputedStyle:()=>({display:'block',visibility:'visible'}),setTimeout:fn=>{clock+=300;queueMicrotask(fn);return 1;},
    chrome:{runtime:{id:'testid',getURL:path=>'chrome-extension://testid/'+path,onMessage:{addListener:fn=>listener=fn}}}});
  vm.runInContext(code,context);
  function call(){return new Promise(resolve=>listener({scope:'sc-transfer-v1',action:'search_fast',token:'token',expected:NEW},{id:'testid',url:'chrome-extension://testid/dashboard.html'},resolve));}
  return {call,get submits(){return submits;},input};
}
test('fast search submits real search form and accepts changed result cards',async()=>{
  const f=fixture(),r=await f.call();
  assert.equal(r.ok,true);assert.equal(r.status,'fast');assert.equal(r.candidates[0].title,'New Song');assert.equal(f.submits,1);
});
test('fast search refuses stale SPA result cards, triggers normal navigation fallback',async()=>{
  const f=fixture({stale:true}),r=await f.call();
  assert.equal(r.status,'fallback');assert.equal(f.submits,1);assert.equal(r.candidates,undefined);
});
test('fast search does not submit when a site limit is visible',async()=>{
  const f=fixture({blocked:true}),r=await f.call();
  assert.equal(r.ok,false);assert.equal(f.submits,0);
});

test('fast search accepts the new query’s explicit empty results',async()=>{
  const r=await fixture({empty:true}).call();
  assert.equal(r.ok,true);assert.equal(r.status,'fast');assert.equal(r.candidates.length,0);
});
test('fast search refuses stale empty results from the previous query',async()=>{
  const r=await fixture({staleEmpty:true}).call();
  assert.equal(r.ok,true);assert.equal(r.status,'fallback');assert.equal(r.candidates,undefined);
});
