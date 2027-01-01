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
const HEADINGS='h1,h2,h3,h4,h5,h6,[role="heading"],.modal__title,.modalTitle,.g-modal-title';
const CREATE_CONTROLS='button,a,[role="button"],[role="tab"]';
const TEXT_INPUTS='input[type="text"],input:not([type]),textarea';
const RADIOS='input[type="radio"],[role="radio"]';
const SAVES='button,input[type="submit"],[role="button"]';
class El{
  constructor(text='',attrs={},queries=()=>[],click=()=>{}){
    this.innerText=text;this.textContent=text;this.attrs=attrs;this.isConnected=true;this.disabled=false;this.queries=queries;
    this.classList={contains:cls=>(attrs.class||'').split(' ').includes(cls)};
    this.clicked=0;this.handler=click;this.parentElement=null;this.labels=[];
  }
  querySelectorAll(s){return this.queries(s);}
  querySelector(s){return this.querySelectorAll(s)[0]||null;}
  getAttribute(k){return this.attrs[k]??null;}
  getClientRects(){return [1];}
  scrollIntoView(){}
  click(){this.clicked++;this.handler();}
  contains(el){return el===this||el.parentElement===this;}
}
class Input extends El{
  constructor(value='',attrs={}){super('',attrs);this._value=value;this.tagName='INPUT';this.events=[];this.checked=false;}
  set value(v){this._value=v;}
  get value(){return this._value;}
  dispatchEvent(ev){this.events.push(ev.type);}
}
function fixture({initial='',canSelectPrivate=true,createFromList=false}={}){
  let dialog=false,formOpen=false,listener,time=10000;
  const title=new El('Blue Forest',{href:'/test-artist/blue-forest'});
  const artist=new El('Test Artist');
  const input=new Input(initial,{type:'text'});
  const publicRadio=new Input('public',{type:'radio',value:'public'});
  const privateRadio=new Input('private',{type:'radio',value:'private'});
  publicRadio.checked=true;
  const titleLabel=new El('Playlist title *');titleLabel.control=input;input.labels=[titleLabel];
  const publicLabel=new El('Public');publicLabel.control=publicRadio;publicRadio.labels=[publicLabel];
  const privateLabel=new El('Private',{},()=>[],()=>{if(canSelectPrivate){privateRadio.checked=true;publicRadio.checked=false;}});privateLabel.control=privateRadio;privateRadio.labels=[privateLabel];
  const heading=new El('Create a playlist');
  let saved=null;
  const save=new El('Save',{},()=>[],()=>{saved={name:input.value,privacy:privateRadio.checked?'private':'public'};formOpen=false;dialog=false;});
  const create=new El('Create playlist',{},()=>[],()=>{formOpen=true;});
  const open=new El('Add to playlist',{},()=>[],()=>{dialog=true;formOpen=!createFromList;});
  const scope=new El('',{},s=>{
    if(s===TEXT_INPUTS)return [input];
    if(s===RADIOS)return [publicRadio,privateRadio];
    if(s==='label')return [titleLabel,publicLabel,privateLabel];
    if(s===SAVES)return [save];
    return [];
  });
  const body={innerText:''};
  scope.parentElement=body;for(const e of [heading,input,publicRadio,privateRadio,titleLabel,publicLabel,privateLabel,save])e.parentElement=scope;
  const card=new El('',{},s=>s==='a.soundTitle__title'?[title]:s==='a.soundTitle__username'?[artist]:s==='button.sc-button-addtoset'?[open]:[]);
  const document={body,querySelector:()=>null,getElementById:()=>null,querySelectorAll:s=>{
    if(s===CARD)return [card];
    if(s===ROW)return [];
    if(s===HEADINGS)return formOpen?[heading]:[];
    if(s===CREATE_CONTROLS)return dialog&&!formOpen?[create]:[];
    return [];
  }};
  const context=vm.createContext({TransferCore:C,document,location:{href:SEARCH},performance:{timeOrigin:111},
    HTMLInputElement:Input,HTMLTextAreaElement:Input,Event:class{constructor(type){this.type=type;}},
    Date:{now:()=>time},getComputedStyle:()=>({display:'block',visibility:'visible'}),
    setTimeout:fn=>{time+=300;queueMicrotask(fn);return 1;},
    chrome:{runtime:{id:'testid',getURL:path=>'chrome-extension://testid/'+path,onMessage:{addListener:fn=>listener=fn}}}});
  vm.runInContext(code,context);
  function call(action,data={}){
    return new Promise(resolve=>listener({scope:'sc-transfer-v1',action,token:'token',trackUrl:URL,playlist:NAME,expected:SEARCH,fromSearch:true,...data},{id:'testid',url:'chrome-extension://testid/dashboard.html'},resolve));
  }
  return {call,input,save,create,privateRadio,publicRadio,get saved(){return saved;}};
}
test('direct Create a playlist modal, exact title, switches Public → Private, saves once',async()=>{
  const f=fixture(),opened=await f.call('add');
  assert.equal(opened.status,'create_ready');assert.equal(f.save.clicked,0);
  const created=await f.call('create');
  assert.equal(created.ok,true);assert.equal(created.status,'creation_submitted');
  assert.deepEqual(f.saved,{name:NAME,privacy:'private'});
  assert.equal(f.save.clicked,1);assert.deepEqual(f.input.events,['input','change']);
  assert.equal(f.privateRadio.checked,true);assert.equal(f.publicRadio.checked,false);
  const duplicate=await f.call('create');assert.equal(duplicate.ok,false);assert.equal(f.save.clicked,1);
});
test('existing playlist list allows one explicit create-button click',async()=>{
  const f=fixture({createFromList:true});
  assert.equal((await f.call('add')).status,'create_ready');
  assert.equal((await f.call('create')).status,'creation_submitted');
  assert.equal(f.create.clicked,1);assert.equal(f.saved.privacy,'private');
});
test('refuses to overwrite a different title typed by the user',async()=>{
  const f=fixture({initial:'Other playlist'});
  await f.call('add');const r=await f.call('create');
  assert.equal(r.status,'manual_required');assert.equal(f.save.clicked,0);assert.equal(f.input.value,'Other playlist');
});
test('if Private cannot be confirmed no Save is clicked',async()=>{
  const f=fixture({canSelectPrivate:false});
  await f.call('add');const r=await f.call('create');
  assert.equal(r.status,'manual_required');assert.equal(f.save.clicked,0);assert.equal(f.publicRadio.checked,true);
});
test('creation request must match selected track and exact playlist name',async()=>{
  const f=fixture();await f.call('add');
  const r=await f.call('create',{playlist:'Яндекс bbbbbbbbbb — 01'});
  assert.equal(r.ok,false);assert.equal(f.save.clicked,0);
});
