/* Runs only when the dashboard injects it into its own SoundCloud work tab.
   Interacts with visible SoundCloud controls, never accesses cookies or APIs. */
(function(){
'use strict';
if(globalThis.__scTransferInstalled)return;
globalThis.__scTransferInstalled=true;
const C=globalThis.TransferCore;
const CARD='.sound.searchItem__trackItem, .searchItem__trackItem';
const TITLE='a.soundTitle__title';
const ARTIST='a.soundTitle__username';
const ROW='.addToPlaylistItem, .addToPlaylistList__item';
const ADD=/^(?:add to playlist|add|добавить в плейлист|добавить)$/i;
const ADDED=/^(?:added|remove from playlist|добавлено|добавлен|уже добавлено|удалить из плейлиста)$/i;
const CREATE=/^(?:create (?:a )?playlist|создать плейлист|создание плейлиста)$/i;
const TITLE_LABEL=/^(?:playlist title|playlist name|название плейлиста|название)\s*\*?$/i;
const SAVE=/^(?:save|сохранить)$/i;
const PRIVATE=/^(?:private|приватный|закрытый|личный|непубличный)$/i;
const PUBLIC=/^(?:public|публичный|открытый)$/i;
let active=null,aborted=false,creationContext=null;
const pause=ms=>new Promise(r=>setTimeout(r,ms));
function trackIssue(code,message){const e=Error(message);e.code=code;return e;}
function visible(el){
  if(!el||!el.isConnected||!el.getClientRects().length)return false;
  const s=getComputedStyle(el);
  return s.display!=='none'&&s.visibility!=='hidden'&&el.getAttribute('aria-hidden')!=='true';
}
function all(sel,scope=document){return [...scope.querySelectorAll(sel)].filter(visible);}
function label(el){return String(el?.innerText||el?.textContent||'').trim().replace(/\s+/g,' ');}
function labels(el){return [label(el),el.getAttribute('aria-label')||'',el.getAttribute('title')||''].map(s=>s.trim());}
function named(pattern,scope=document,selector='button,[role="button"],[role="menuitem"],a'){
  return all(selector,scope).filter(e=>labels(e).some(v=>pattern.test(v)));
}
function unique(elements,note){
  const list=[...new Set(elements)];
  if(list.length!==1)throw Error(note);
  return list[0];
}
function check(){
  if(aborted)throw Error('Остановлено пользователем.');
  if(!C.isSoundCloud(location.href))throw Error('Рабочая вкладка уже не на SoundCloud.');
  const body=(document.body?.innerText||'').slice(0,16000);
  if(/(?:verify you are human|please verify that you are human|access denied|too many requests|rate limit exceeded|you have been blocked|доступ запрещ[её]н|доступ временно ограничен|почему эта блокировка|поведении браузера нас насторожило|свяжитесь со службой поддержки|слишком много запросов|our robots think you)/i.test(body))
    throw Error('SoundCloud показывает проверку или ограничение доступа. Перенос остановлен.');
  const login=named(/^(?:sign in|log in|войти)$/i);
  if(login.length)throw Error('SoundCloud просит войти. Откройте рабочую вкладку и войдите обычным способом, затем продолжите.');
}
async function waitFor(fn,timeout=20000){
  const until=Date.now()+timeout;
  do{
    check();
    const result=fn();
    if(result)return result;
    await pause(100);
  }while(Date.now()<until);
  return null;
}
function click(el){
  check();
  if(!visible(el)||el.disabled||el.getAttribute('aria-disabled')==='true')throw Error('Нужная кнопка недоступна.');
  el.scrollIntoView({block:'center',inline:'nearest'});
  // Standard DOM activation; no interception of site requests, no hidden API calls.
  el.click();
}
function dismissCookie(){
  const el=document.querySelector('#onetrust-reject-all-handler');
  if(visible(el))click(el);
}
function getCards(){
  const cards=[];
  for(const card of all(CARD).slice(0,18)){
    const a=all(TITLE,card)[0],b=all(ARTIST,card)[0];
    const url=a&&C.canonicalTrackUrl(a.getAttribute('href'));
    if(!a||!b||!url||!label(a)||!label(b))continue;
    if(named(/^(?:unavailable|недоступно)$/i,card,'button,[role="button"]').length)continue;
    cards.push({card,artist:label(b),title:label(a),url});
  }
  return cards;
}
function isExplicitNoResults(){
  // SoundCloud renders its empty-state copy in nested spans and may insert
  // line breaks into innerText. Inspect both rendered text and textContent,
  // normalize apostrophes/whitespace, then match the known empty-state phrase.
  const raw=[document.body?.innerText||'',document.body?.textContent||''].join(' ');
  const body=raw.replace(/[’ʼ]/g,"'").replace(/[“”]/g,'"').replace(/\u00a0/g,' ').replace(/\s+/g,' ').trim();
  return /sorry\s*,?\s*we\s+did(?:n't| not)\s+find\s+any\s+results(?:\s+for)?|we\s+could(?:n't| not)\s+find\s+(?:any\s+)?(?:tracks|results)|no\s+(?:tracks|results|matches)\s*(?:found)?|found\s+0\s+tracks|nothing\s+found|ничего\s+не\s+найдено|найдено\s+0\s+трек/i.test(body);
}
async function getSearchResults(expected){
  if(!C.samePage(location.href,expected))throw Error('Открылась другая страница, поиск остановлен.');
  dismissCookie();
  const result=await waitFor(()=>{
    const cards=getCards();
    if(cards.length)return {cards};
    if(isExplicitNoResults())return {cards:[],empty:true};
    return null;
  },25000);
  if(!result)throw trackIssue('SEARCH_TIMEOUT','Результаты поиска не загрузились или интерфейс SoundCloud изменился.');
  if(result.cards.length)await pause(120);
  check();
  const current=getCards();
  if(result.cards.length&&!current.length)throw trackIssue('RESULTS_DISAPPEARED','Карточки исчезли во время загрузки.');
  return {status:current.length?'results':'empty',candidates:current.map(({artist,title,url})=>({artist,title,url}))};
}
function playlistButtons(row){
  const exact=all('button.addToPlaylistButton',row);
  if(exact.length)return exact;
  return all('button,[role="button"]',row).filter(e=>labels(e).some(v=>ADD.test(v)||ADDED.test(v)));
}
function isAdded(button){
  return labels(button).some(v=>ADDED.test(v))||button.classList.contains('sc-button-selected')||button.getAttribute('aria-pressed')==='true';
}
function exactRow(name){
  const rows=all(ROW).filter(row=>
    all('.addToPlaylistItem__titleLink, a[title], a.addToPlaylistItem__title',row)
      .some(a=>label(a)===name||a.getAttribute('title')===name)&&playlistButtons(row).length);
  const specific=rows.filter(r=>r.classList.contains('addToPlaylistItem'));
  if(specific.length===1)return specific[0];
  if(rows.length===1)return rows[0];
  if(rows.length>1)throw Error('Несколько плейлистов с одним именем. Устраните дубликат вручную.');
  return null;
}
function cardSignature(){return getCards().slice(0,5).map(c=>c.url).join('|');}
function closeKnownPlaylistDialog(){
  if(!all(ROW).length)return true;
  const row=all(ROW)[0],modal=row?.closest?.('[role="dialog"],.modal,.g-modal,.modal__content');
  const selectors='button.modal__closeButton,button.modal__close,button.g-modal-close,.modal__closeButton,.g-modal-close,.modal__close,.modal__closeButton button';
  let buttons=all(selectors);
  if(modal&&!buttons.length)buttons=named(/^(?:close|закрыть)$/i,modal,'button,[role="button"],a');
  // Never dismiss another modal with an unrelated close control.
  if(buttons.length!==1)return false;
  click(buttons[0]);
  return true;
}
async function searchFast(expected){
  check();
  const target=new URL(expected);
  if(!C.isSoundCloud(expected)||target.pathname!=='/search/sounds'||!target.searchParams.get('q'))
    throw Error('Некорректная цель поиска.');
  if(!location.pathname.startsWith('/search')||createHeadings().length)return {status:'fallback'};
  if(!closeKnownPlaylistDialog())return {status:'fallback'};
  if(all(ROW).length&&!await waitFor(()=>!all(ROW).length,1800))return {status:'fallback'};
  const previous=cardSignature();
  const inputs=all('.headerSearch__input,.header__search input,header form input[type="search"],form.headerSearch input');
  if(inputs.length!==1)return {status:'fallback'};
  const input=inputs[0],form=input.form||input.closest('form');
  if(!form||!C.isSoundCloud(new URL(form.getAttribute('action')||location.href,location.href).href)||String(form.getAttribute('method')||'get').toLowerCase()!=='get')return {status:'fallback'};
  setInput(input,target.searchParams.get('q'));
  if(input.value!==target.searchParams.get('q'))return {status:'fallback'};
  const submit=all('button[type="submit"],input[type="submit"],button.headerSearch__submit',form);
  if(submit.length===1)click(submit[0]);
  else if(submit.length===0&&typeof form.requestSubmit==='function')form.requestSubmit();
  else return {status:'fallback'};
  const route=await waitFor(()=>{
    const current=new URL(location.href);
    return current.pathname.startsWith('/search')&&current.searchParams.get('q')===target.searchParams.get('q');
  },3500);
  if(!route)return {status:'fallback'};
  if(!C.samePage(location.href,expected)){
    // If the header opens "Everything", use SoundCloud's own Tracks filter.
    const filters=all('a[href]').filter(a=>{
      try{return C.samePage(new URL(a.getAttribute('href'),location.href).href,expected)&&/^(?:tracks|треки)$/i.test(label(a));}catch(_){return false;}
    });
    if(filters.length!==1)return {status:'fallback'};
    click(filters[0]);
    if(!await waitFor(()=>C.samePage(location.href,expected),3500))return {status:'fallback'};
  }
  // Never trust the stale result cards from the previous SPA search.
  const changed=await waitFor(()=>{
    const next=cardSignature();
    if(next&&next!==previous)return true;
    const body=(document.body?.innerText||'').slice(0,20000);
    return !next&&C.noResults(body,target.searchParams.get('q'));
  },3500);
  if(!changed)return {status:'fallback'};
  return {...await getSearchResults(expected),status:'fast'};
}
function escName(name){return /^Яндекс [a-f0-9]{6,12} — \d{2,3}$/.test(name);}
function createHeadings(){
  return named(CREATE,document,'h1,h2,h3,h4,h5,h6,[role="heading"],.modal__title,.modalTitle,.g-modal-title');
}
function createButtons(){
  return named(CREATE,document,'button,a,[role="button"],[role="tab"]');
}
function controlForLabel(lbl,scope){
  const control=lbl.control||(lbl.htmlFor?document.getElementById(lbl.htmlFor):null)||lbl.querySelector('input,[role="radio"]');
  return control&&scope.contains(control)?control:null;
}
function inputLabel(input){
  return [input.getAttribute('aria-label')||'',input.getAttribute('placeholder')||'',...[...(input.labels||[])].map(label)];
}
function titleInput(scope){
  const inputs=all('input[type="text"],input:not([type]),textarea',scope).filter(e=>!e.readOnly&&!e.disabled);
  const labelled=inputs.filter(e=>inputLabel(e).some(v=>TITLE_LABEL.test(v)));
  if(labelled.length===1)return labelled[0];
  const explicit=all('label',scope).filter(e=>TITLE_LABEL.test(label(e))).map(e=>controlForLabel(e,scope)).filter(e=>e&&inputs.includes(e));
  if(new Set(explicit).size===1)return explicit[0];
  // A single text field within the exact create form is safe only when the form's
  // Save and Private controls are also visible and unambiguous (verified below).
  return inputs.length===1?inputs[0]:null;
}
function radioChoice(scope,pattern){
  const labelsHere=all('label',scope).filter(e=>pattern.test(label(e)));
  const controls=[...scope.querySelectorAll('input[type="radio"],[role="radio"]')];
  let choices=[];
  for(const lbl of labelsHere){
    const radio=controlForLabel(lbl,scope);
    if(radio&&controls.includes(radio))choices.push({control:radio,target:lbl});
  }
  for(const radio of controls){
    const name=labels(radio).concat(radio.getAttribute('value')||'',[...(radio.labels||[])].map(label));
    if(!name.some(v=>pattern.test(v)))continue;
    const target=[...(radio.labels||[])].find(x=>scope.contains(x)&&visible(x))||radio;
    if(visible(target))choices.push({control:radio,target});
  }
  const byControl=new Map();for(const x of choices)if(!byControl.has(x.control))byControl.set(x.control,x);
  return byControl.size===1?[...byControl.values()][0]:null;
}
function checked(choice){
  return Boolean(choice&&(choice.control.checked===true||choice.control.getAttribute('aria-checked')==='true'));
}
function findCreateForm(){
  // Scope all edits to the smallest ancestor containing the exact dialog heading,
  // the playlist title field, the explicit Private radio, and a single Save button.
  const possible=[];
  for(const heading of createHeadings()){
    let scope=heading.parentElement;
    for(let depth=0;scope&&scope!==document.body&&depth<10;scope=scope.parentElement,depth++){
      const input=titleInput(scope),priv=radioChoice(scope,PRIVATE);
      const saves=all('button,input[type="submit"],[role="button"]',scope).filter(e=>labels(e).concat(e.getAttribute('value')||'').some(v=>SAVE.test(v)));
      if(input&&priv&&saves.length===1){possible.push({scope,input,priv,pub:radioChoice(scope,PUBLIC),save:saves[0]});break;}
    }
  }
  const uniqueForms=[...new Map(possible.map(x=>[x.input,x])).values()];
  return uniqueForms.length===1?uniqueForms[0]:null;
}
function setInput(input,value){
  // Use native input semantics rather than injecting code into SoundCloud.
  const proto=input.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
  const setter=Object.getOwnPropertyDescriptor(proto,'value')?.set;
  if(setter)setter.call(input,value);else input.value=value;
  input.dispatchEvent(new Event('input',{bubbles:true}));
  input.dispatchEvent(new Event('change',{bubbles:true}));
}
async function createPlaylist(data){
  // Respect SoundCloud's anti-abuse limits: pause before opening/saving a new playlist.
  await pause(3500);check();
  const name=String(data.playlist||''),url=C.canonicalTrackUrl(data.trackUrl);
  const ctx=creationContext;
  creationContext=null; // Never reuse consent for two saves.
  if(!ctx||ctx.token!==data.token||ctx.name!==name||ctx.trackUrl!==url||!C.samePage(location.href,ctx.expected)||!escName(name))
    throw Error('Форма создания не связана с последним выбранным треком. Начни продолжение заново.');
  if(exactRow(name))return {status:'exists'};
  let form=findCreateForm();
  if(!form){
    const buttons=createButtons();
    if(buttons.length===1){
      click(buttons[0]);
      form=await waitFor(findCreateForm,12000);
    }
  }
  if(!form)return {status:'manual_required',note:'Не распознаны все поля создания плейлиста.'};
  if(String(form.input.value||'').trim()&&form.input.value!==name)return {status:'manual_required',note:'В поле уже введено другое название.'};
  setInput(form.input,name);
  await pause(450);check();
  form=findCreateForm();
  if(!form||form.input.value!==name)return {status:'manual_required',note:'Сайт не принял название.'};
  if(!checked(form.priv))click(form.priv.target);
  const confirmed=await waitFor(()=>{
    const f=findCreateForm();
    return f&&f.input.value===name&&checked(f.priv)&&!checked(f.pub)&&!f.save.disabled&&f.save.getAttribute('aria-disabled')!=='true'?f:null;
  },8000);
  if(!confirmed)return {status:'manual_required',note:'Не удалось подтвердить, что выбран Private и кнопка Save доступна.'};
  // Click exactly once; a later fresh navigation verifies actual membership.
  click(confirmed.save);
  const closed=await waitFor(()=>!createHeadings().length||exactRow(name),20000);
  if(!closed)throw Error('Save нажат один раз, но SoundCloud не подтвердил закрытие формы. Проверь плейлисты перед повтором.');
  return {status:'creation_submitted'};
}
async function openDialog(trackUrl,expected,fromSearch){
  if(!C.samePage(location.href,expected))throw Error('Страница изменилась. Ничего не добавлено.');
  dismissCookie();
  let scope;
  if(fromSearch){
    const cards=await waitFor(()=>{const r=getCards().filter(c=>c.url===trackUrl);return r.length?r:null;},20000);
    if(!cards)throw trackIssue('TRACK_UNAVAILABLE','Выбранная карточка трека больше не найдена.');
    scope=unique(cards.map(x=>x.card),'Найдено несколько одинаковых карточек, добавление остановлено.');
  }else{
    if(C.canonicalTrackUrl(location.href)!==trackUrl)throw Error('SoundCloud перенаправил на другой трек.');
    scope=await waitFor(()=>all('.listenEngagement__actions')[0]||all('.soundActions')[0],20000);
    if(!scope)throw trackIssue('TRACK_UNAVAILABLE','Панель действий выбранного трека не найдена.');
  }
  // Prefer the known button inside the exact selected track card.
  let direct=all('button.sc-button-addtoset',scope);
  if(!direct.length)direct=named(/^(?:add to playlist|добавить в плейлист)$/i,scope,'button,[role="button"]');
  if(direct.length)click(unique(direct,'Неоднозначная кнопка добавления.'));
  else{
    let more=all('button.sc-button-more',scope);
    if(!more.length)more=named(/^(?:more|ещё|еще|больше)$/i,scope,'button,[role="button"]');
    click(unique(more,'Кнопка More / Ещё не найдена в карточке трека.'));
    const menu=await waitFor(()=>{
      // Item rendered by the site; restrict fallback to actionable controls.
      const options=named(/^(?:add to playlist|добавить в плейлист)$/i,document,'button,[role="menuitem"],[role="button"],a');
      return options.length?options:null;
    },8000);
    if(!menu)throw Error('Меню «Add to playlist» не открылось.');
    click(unique(menu,'Найдено несколько кнопок добавления; остановлено.'));
  }
  const dialog=await waitFor(()=>all(ROW).length||createHeadings().length||createButtons().length||named(CREATE,document,'li,span').length,18000);
  if(!dialog)throw Error('Окно выбора плейлиста не загрузилось. Проверьте рабочую вкладку.');
  await pause(120);
  check();
}
async function addToPlaylist(data){
  // Pace playlist writes; concurrent searches must not become concurrent writes.
  await pause(2200);check();
  const trackUrl=C.canonicalTrackUrl(data.trackUrl);
  const name=String(data.playlist||'');
  if(!trackUrl||!escName(name))throw Error('Недопустимый трек или плейлист.');
  creationContext=null;
  await openDialog(trackUrl,data.expected,Boolean(data.fromSearch));
  let row=exactRow(name);
  // A list can render after its tab. Wait only when the exact target is absent.
  // A direct Create a playlist modal needs no extra delay.
  if(!row&&!createHeadings().length)row=await waitFor(()=>exactRow(name)||null,1400);
  if(!row){
    // SoundCloud can go directly to the Create a playlist modal, without any rows.
    if(findCreateForm()||createButtons().length===1){
      creationContext={token:data.token,name,trackUrl,expected:data.expected};
      return {status:'create_ready'};
    }
    return {status:'needs_playlist'};
  }
  let button=unique(playlistButtons(row),'Не удалось определить кнопку в нужном плейлисте.');
  if(isAdded(button))return {status:'already'};
  if(!labels(button).some(v=>ADD.test(v)))throw Error('Неизвестный статус кнопки добавления.');
  click(button);
  const confirmed=await waitFor(()=>{
    row=exactRow(name);
    if(!row)return false;
    const buttons=playlistButtons(row);
    return buttons.length===1&&isAdded(buttons[0]);
  },16000);
  if(!confirmed)throw Error('SoundCloud не подтвердил добавление. При повторном запуске проверим принадлежность к плейлисту.');
  return {status:'added'};
}
async function checkLibrary(expected){
  if(!C.samePage(location.href,expected))throw Error('Страница плейлистов не открылась. Проверьте авторизацию.');
  dismissCookie();
  const loaded=await waitFor(()=>all('.header__navMenu, .header__search, .collection, .userLibrary, a[href="/you/sets"], input[placeholder*="Search"], input[placeholder*="Поиск"]').length,25000);
  if(!loaded)throw Error('Не удалось подтвердить загрузку SoundCloud. Проверьте рабочую вкладку.');
  return {loaded:true};
}
chrome.runtime.onMessage.addListener((message,sender,sendResponse)=>{
  const dashboardUrl=chrome.runtime.getURL('dashboard.html');
  if(sender.id!==chrome.runtime.id||!String(sender.url||'').startsWith(dashboardUrl)||message?.scope!=='sc-transfer-v1')return;
  if(message.action==='ping'){sendResponse({ok:true,href:location.href,documentId:String(performance.timeOrigin)});return;}
  if(message.action==='cancel'){
    if(active===message.token)aborted=true;
    sendResponse({ok:true});return;
  }
  if(active){sendResponse({ok:false,error:'Предыдущая операция в рабочей вкладке ещё не завершена.'});return;}
  active=message.token;aborted=false;
  (async()=>{
    try{
      check();
      let result;
      if(message.action==='search')result=await getSearchResults(message.expected);
      else if(message.action==='search_fast')result=await searchFast(message.expected);
      else if(message.action==='add')result=await addToPlaylist(message);
      else if(message.action==='create')result=await createPlaylist(message);
      else if(message.action==='check')result=await checkLibrary(message.expected);
      else throw Error('Неизвестное действие.');
      sendResponse({ok:true,...result});
    }catch(error){sendResponse({ok:false,error:String(error.message||error).slice(0,800),code:C.isTrackIssue(error.code)?error.code:'STOP'});}
    finally{active=null;aborted=false;}
  })();
  return true;
});
})();
