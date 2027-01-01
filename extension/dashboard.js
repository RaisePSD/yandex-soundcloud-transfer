(function(){
'use strict';
const C=globalThis.TransferCore;
const $=id=>document.getElementById(id);
const HOME=C.BASE+'/you/sets';
const SCOPE='sc-transfer-v1';
const LOCK='soundcloud-transfer-dashboard-v1';
let project=null,running=false,stopRequested=false,workingTab=null,dashboardTab=null,token=null,manualResolve=null;
let logs=[],shownReview=25,fastFailures=0,fastAnnounced=false,searchTabCount=5;
const reviewDone=Object.create(null);
const pause=ms=>new Promise(r=>setTimeout(r,ms));
function log(message,kind=''){
  const entry={time:new Date().toLocaleTimeString('ru-RU'),message:String(message),kind};
  logs.push(entry);
  if(logs.length>600)logs.shift();
  const el=document.createElement('div');el.className='log-line '+kind;el.textContent=entry.time+'  '+entry.message;
  $('log').append(el);
  while($('log').children.length>600)$('log').firstElementChild.remove();
  $('log').scrollTop=$('log').scrollHeight;
}
function status(s){$('status').textContent=s;}
function fail(error){const s=String(error?.message||error);log('Ошибка: '+s,'error');status('Остановлено — проверь журнал');}
function checkStop(){if(stopRequested)throw Error('Остановлено пользователем.');}
function projectKey(id){return 'project:'+id;}
async function withLock(fn){
  if(!navigator.locks)throw Error('Обнови Chrome: нет поддержки безопасной блокировки переноса.');
  return navigator.locks.request(LOCK,{ifAvailable:true},async lock=>{
    if(!lock)throw Error('Перенос или загрузка списка уже запущены в другой вкладке расширения.');
    return fn();
  });
}
async function hashTracks(tracks){
  const bytes=new TextEncoder().encode(JSON.stringify(tracks));
  const hash=await crypto.subtle.digest('SHA-256',bytes);
  return [...new Uint8Array(hash)].map(x=>x.toString(16).padStart(2,'0')).join('').slice(0,20);
}
async function readProject(id){
  if(!/^[a-f0-9]{20}$/.test(id||''))return null;
  const key=projectKey(id),storage=await chrome.storage.local.get(key);
  return storage[key]||null;
}
async function persist(){
  if(!project)return;
  project.updated=Date.now();
  project.logs=logs.slice(-250);
  await chrome.storage.local.set({[projectKey(project.id)]:project,lastProject:project.id});
}
function render(){
  const p=project;
  if(p){
    const c=C.counts(p);
    for(const k of ['total','added','review','pending'])$(k).textContent=c[k].toLocaleString('ru-RU');
    $('sourceLabel').textContent=p.source+' · '+p.tracks.length.toLocaleString('ru-RU')+' уникальных';
    $('progress').max=Math.max(1,c.total);$('progress').value=c.added+c.review;
  }else{
    for(const k of ['total','added','review','pending'])$(k).textContent='0';
    $('progress').max=1;$('progress').value=0;
  }
  for(const id of ['test','all','retry'])$(id).disabled=running||!p;
  $('searchTabs').disabled=running;
  for(const id of ['report','unresolved','backup'])$(id).disabled=!p;
  $('stop').disabled=!running||stopRequested;
  $('focusTab').disabled=workingTab===null;
  $('file').disabled=running;
  document.querySelector('label[for="file"]').classList.toggle('disabled',running);
  for(const id of ['pasteToggle','loadText','export'])$(id).disabled=running;
  $('paste').disabled=running;
  renderReview();
}
function renderReview(){
  const root=$('reviewList');root.replaceChildren();
  if(!project){$('reviewPanel').hidden=true;return;}
  const indexes=[...new Set([
    ...Object.keys(project.items).map(Number).filter(i=>['review','missing','error'].includes(project.items[i]?.status)),
    ...Object.keys(reviewDone).map(Number)
  ])].sort((a,b)=>a-b);
  $('reviewPanel').hidden=!indexes.length;
  for(const i of indexes.slice(0,shownReview)){
    const tr=project.tracks[i];if(!tr)continue;
    const item=project.items[i]||{},doneState=reviewDone[i],box=document.createElement('div');
    box.className='review-item'+(doneState?' review-item-done':'');
    const title=document.createElement('h3');title.textContent=(i+1)+'. '+tr.artist+' — '+tr.title;box.append(title);
    const note=document.createElement('div');note.className='note';note.textContent=project.overrides[i]?'Выбрано вручную: '+project.overrides[i]:item.note||item.status;box.append(note);
    for(const candidate of (item.alternatives||[]).slice(0,3)){
      const url=C.canonicalTrackUrl(candidate.url);if(!url)continue;
      const row=document.createElement('div');row.className='candidate';
      const link=document.createElement('a');link.href=url;link.target='_blank';link.rel='noopener noreferrer';
      link.textContent=candidate.artist+' — '+candidate.title+(typeof candidate.score==='number'?' ('+Math.round(candidate.score*100)+'%)':'');
      const choose=document.createElement('button');choose.className='secondary';choose.textContent='Выбрать';choose.disabled=running||Boolean(doneState);
      choose.addEventListener('click',()=>chooseAndAdd(i,url));
      row.append(link,choose);box.append(row);
    }
    const row=document.createElement('div');row.className='override-row';
    const input=document.createElement('input');input.type='url';input.placeholder='Ссылка на точную запись SoundCloud';input.disabled=running||Boolean(doneState);
    const btn=document.createElement('button');btn.className='secondary';btn.textContent='Подтвердить URL';btn.disabled=running||Boolean(doneState);
    btn.addEventListener('click',()=>setOverride(i,input.value).catch(fail));row.append(input,btn);box.append(row);
    if(doneState){
      const overlay=document.createElement('div');overlay.className='review-done-overlay';
      const message=document.createElement('span');message.textContent=doneState==='processing'?'Добавляется…':'Выполнено';
      overlay.append(message);box.append(overlay);
    }
    root.append(box);
  }
  const firstCount=Object.keys(project.items).map(Number).filter(i=>project.items[i]?.status==='review'&&C.canonicalTrackUrl(project.items[i]?.alternatives?.[0]?.url)).length;
  $('addFirstReview').disabled=running||firstCount===0;
  $('addFirstReview').textContent='Добавить первые совпадения в списки ('+firstCount+')';
  $('moreReview').hidden=indexes.length<=shownReview;
}
async function chooseAndAdd(index,url){
  if(running)return;
  const canonical=C.canonicalTrackUrl(url,true);
  if(!canonical)throw Error('Нужна точная ссылка на одну существующую запись SoundCloud.');
  if(reviewDone[index])return;
  reviewDone[index]='processing';
  render();
  try{
    await setOverride(index,canonical);
    await run('selected',[index]);
    if(project?.items[index]?.status==='added'){
      reviewDone[index]='done';
      render();
      setTimeout(()=>{
        if(reviewDone[index]==='done'){
          delete reviewDone[index];
          render();
        }
      },120000);
    }else{
      delete reviewDone[index];
      render();
    }
  }catch(error){
    delete reviewDone[index];
    render();
    fail(error);
  }
}
async function setOverride(index,url){
  const canonical=C.canonicalTrackUrl(url,true);if(!canonical)throw Error('Нужна точная ссылка на одну существующую запись SoundCloud.');
  if(running)throw Error('Сначала останови перенос.');
  await withLock(async()=>{
    project=await readProject(project.id)||project;
    project.overrides[index]=canonical;
    log('Выбрано вручную: '+(index+1)+'. '+project.tracks[index].artist+' — '+project.tracks[index].title);
    await persist();render();status('Нажми «Повторить пропуски»');
  });
}
async function addFirstReview(){
  if(running||!project)return;
  const indexes=Object.keys(project.items).map(Number).filter(i=>{
    const item=project.items[i];
    return item?.status==='review'&&C.canonicalTrackUrl(item.alternatives?.[0]?.url);
  }).sort((a,b)=>a-b);
  if(!indexes.length){status('Нет совпадений для автоматического добавления');return;}
  const ok=confirm('Будут добавлены первые предложенные SoundCloud совпадения для '+indexes.length+' треков. Некоторые версии могут оказаться неверными (ремикс, live или другая запись). Продолжить?');
  if(!ok)return;
  await withLock(async()=>{
    project=await readProject(project.id)||project;
    for(const i of indexes){
      const url=C.canonicalTrackUrl(project.items[i]?.alternatives?.[0]?.url);
      if(url)project.overrides[i]=url;
    }
    log('Подтверждены первые результаты для '+indexes.length+' треков. Запускаю добавление.','dim');
    await persist();render();
  });
  await run('selected',indexes);
}
async function loadParsed(parsed,source){
  if(running)return;
  await withLock(async()=>{
    const id=await hashTracks(parsed.tracks);
    const old=await readProject(id);
    if(old){
      project=old;project.items ||= {};project.overrides ||= {};logs=Array.isArray(old.logs)?old.logs.slice(-250):[];
      $('log').replaceChildren();for(const line of logs){const d=document.createElement('div');d.className='log-line '+(line.kind||'');d.textContent=line.time+'  '+line.message;$('log').append(d);}
      log('Найден сохранённый прогресс для этого списка.');
    }else{
      project={schema:1,id,tag:id.slice(0,10),source,tracks:parsed.tracks,items:{},overrides:{},creationAttempts:{},bad:parsed.bad||[],badCount:parsed.badCount||0,logs:[]};
      logs=[];$('log').replaceChildren();
      log('Загружено '+parsed.tracks.length+' уникальных треков.');
      if(parsed.duplicates)log('Повторяющихся строк удалено: '+parsed.duplicates+'.','dim');
      if(parsed.badCount)log('Не распознано строк: '+parsed.badCount+'. Проверь формат источника.','error');
      for(const tr of project.tracks.slice(0,3))log('  '+tr.artist+' — '+tr.title,'dim');
    }
    await persist();shownReview=25;status('Список готов — сначала тест 5 треков');render();
  });
}
async function importBackup(data){
  if(!data||data.schema!==1||!Array.isArray(data.tracks)||!data.tracks.length||data.tracks.length>10000||!data.tracks.every(t=>typeof t.artist==='string'&&typeof t.title==='string'&&t.artist.trim()&&t.title.trim()&&t.artist.length<=500&&t.title.length<=500))
    throw Error('Это не резервная копия данного расширения.');
  const id=await hashTracks(data.tracks);
  if(id!==data.id||data.tag!==id.slice(0,10))throw Error('Резервная копия не соответствует списку.');
  if(!confirm('Восстановить прогресс этого списка из резервной копии? Текущая версия этого проекта будет заменена.'))return;
  const items={},overrides={},creationAttempts={};
  for(let i=0;i<data.tracks.length;i++){
    const it=data.items?.[i];
    if(it&&['pending','inflight','added','review','missing','error'].includes(it.status)){
      const cleanCandidate=c=>{
        const url=C.canonicalTrackUrl(c?.url);if(!url)return null;
        return {url,artist:String(c.artist||'').slice(0,500),title:String(c.title||'').slice(0,500),score:Number.isFinite(c.score)?Math.max(0,Math.min(1,c.score)):0};
      };
      items[i]={status:it.status,note:String(it.note||'').slice(0,800),match:cleanCandidate(it.match),alternatives:(Array.isArray(it.alternatives)?it.alternatives:[]).slice(0,3).map(cleanCandidate).filter(Boolean)};
      if(items[i].status==='added'&&!items[i].match)items[i].status='error';
    }
    const url=C.canonicalTrackUrl(data.overrides?.[i],true);if(url)overrides[i]=url;
  }
  for(const [name,state] of Object.entries(data.creationAttempts||{})){
    if(new RegExp('^Яндекс '+id.slice(0,10)+' — [0-9]{2,3}$').test(name)&&['attempted','confirmed'].includes(state))creationAttempts[name]=state;
  }
  await withLock(async()=>{
    project={schema:1,id,tag:id.slice(0,10),source:String(data.source||'Резервная копия').slice(0,250),tracks:data.tracks.map(t=>({artist:t.artist,title:t.title})),items,overrides,creationAttempts,logs:[],bad:[],badCount:0};
    logs=[];$('log').replaceChildren();log('Резервная копия восстановлена. Продолжи перенос.');
    await persist();shownReview=25;render();status('Список восстановлен');
  });
}
async function loadFile(file){
  if(!file||running)return;
  if(file.size>5*1024*1024)throw Error('Файл больше 5 МБ.');
  const raw=C.decodeFile(await file.arrayBuffer());
  if(file.name.toLowerCase().endsWith('.json'))return importBackup(JSON.parse(raw));
  await loadParsed(C.parseList(raw,file.name.toLowerCase().endsWith('.csv')?'csv':'txt'),file.name);
}
async function focus(id){
  if(id===null)return;
  try{const tab=await chrome.tabs.update(id,{active:true});await chrome.windows.update(tab.windowId,{focused:true});}catch(_){}
}
async function getWorking(){
  if(workingTab===null)throw Error('Рабочая вкладка не открыта.');
  try{return await chrome.tabs.get(workingTab);}
  catch(_){workingTab=null;render();throw Error('Рабочая вкладка закрыта. Нажми «Перенести всё / продолжить», чтобы открыть новую.');}
}
async function send(action,data={},timeout=62000){
  checkStop();
  const current=await getWorking();
  if(!C.isSoundCloud(current.url||current.pendingUrl))throw Error('Рабочая вкладка покинула SoundCloud. Перенос остановлен.');
  const p=chrome.tabs.sendMessage(workingTab,{scope:SCOPE,token,action,...data},{frameId:0});
  let timer;
  try{
    const reply=await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Рабочая вкладка не ответила вовремя. Продолжи перенос после проверки сайта.')),timeout);})]);
    checkStop();
    if(!reply?.ok){const error=Error(reply?.error||'Рабочая вкладка не ответила.');error.code=reply?.code||'STOP';throw error;}
    return reply;
  }finally{clearTimeout(timer);}
}
async function sendToTab(tabId,action,data={},timeout=30000){
  checkStop();
  const tab=await chrome.tabs.get(tabId);
  if(!C.isSoundCloud(tab.url||tab.pendingUrl))throw Error('Поисковая вкладка покинула SoundCloud.');
  const request=chrome.tabs.sendMessage(tabId,{scope:SCOPE,token,action,...data},{frameId:0});
  let timer;
  try{
    const reply=await Promise.race([request,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Поисковая вкладка не ответила вовремя.')),timeout);})]);
    checkStop();
    if(!reply?.ok){const error=Error(reply?.error||'Поисковая вкладка не ответила.');error.code=reply?.code||'STOP';throw error;}
    return reply;
  }finally{clearTimeout(timer);}
}
async function readyTab(tabId,expected){
  const until=Date.now()+60000;let lastInjection=0,lastUrl='';
  while(Date.now()<until){
    checkStop();
    let tab;
    try{tab=await chrome.tabs.get(tabId);}catch(_){throw Error('Поисковая вкладка была закрыта.');}
    const url=tab.url||tab.pendingUrl||'';
    if(url!==lastUrl){lastUrl=url;log('  Вкладка поиска открывает: '+(url||'адрес ещё не получен'),'dim');}
    // SoundCloud can redirect /you/sets to another authenticated route.
    // The search worker only needs a loaded SoundCloud document, not that exact route.
    if(tab.status==='complete'&&C.isSoundCloud(url)){
      try{
        const reply=await chrome.tabs.sendMessage(tabId,{scope:SCOPE,action:'ping',token},{frameId:0});
        if(reply?.ok&&C.isSoundCloud(reply.href))return;
      }catch(_){}
      if(Date.now()-lastInjection>1200){
        try{
          await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},files:['core.js','content.js']});
          lastInjection=Date.now();
        }catch(error){
          log('  Не удалось подключить поисковую вкладку: '+String(error.message||error),'error');
          throw error;
        }
      }
    }
    await pause(180);
  }
  const last=await chrome.tabs.get(tabId).catch(()=>null);
  throw Error('Поисковая вкладка не подключилась за 60 секунд. Адрес: '+String(last?.url||last?.pendingUrl||'неизвестен'));
}
async function searchOnTab(tabId,expected){
  checkStop();
  const current=await chrome.tabs.get(tabId);
  if(C.isSoundCloud(current.url)&&new URL(current.url).pathname.startsWith('/search')){
    try{
      const fast=await sendToTab(tabId,'search_fast',{expected},9000);
      if(fast.status==='fast')return fast;
    }catch(error){
      if(error.code==='STOP')throw error;
    }
  }
  const before=await chrome.tabs.get(tabId);
  if(!C.isSoundCloud(before.url||before.pendingUrl))throw Error('Поисковая вкладка не на SoundCloud.');
  if(C.samePage(before.url,expected))await chrome.tabs.reload(tabId);
  else await chrome.tabs.update(tabId,{url:expected});
  await readyTab(tabId,expected);
  return sendToTab(tabId,'search',{expected},30000);
}
async function searchPool(indexes,onResult=null){
  const todo=indexes.filter(i=>!project.overrides[i]);
  const results=new Map();
  if(!todo.length)return results;
  const count=Math.min(searchTabCount,todo.length),tabs=[];
  log('Параллельный поиск: '+count+' вкладок, '+todo.length+' треков.','success');
  try{
    for(let n=0;n<count;n++){
      checkStop();
      const tab=await chrome.tabs.create({url:HOME,active:false});
      tabs.push(tab.id);
    }
    status('Поисковые вкладки готовы. Ищу совпадения и сразу добавляю найденное…');
    await Promise.all(tabs.map(async(id,n)=>{await readyTab(id,HOME);log('Поисковая вкладка '+(n+1)+' готова.','success');}));
    let cursor=0;
    await Promise.all(tabs.map(async(tabId)=>{
      while(true){
        checkStop();
        const position=cursor++;
        if(position>=todo.length)return;
        const index=todo[position],track=project.tracks[index];
        let result;
        try{
          log('  Поиск ['+(index+1)+'/'+project.tracks.length+'] '+track.artist+' — '+track.title,'dim');
          result=await searchOnTab(tabId,C.searchUrl(track));
        }catch(error){
          if(error.code==='STOP'){stopRequested=true;throw error;}
          result={error:String(error.message||error)};
          log('  Поиск пропущен ['+(index+1)+']: '+String(error.message||error),'error');
        }
        results.set(index,result);
        if(onResult)await onResult(index,result);
      }
    }));
    return results;
  }finally{
    await Promise.all(tabs.map(id=>chrome.tabs.remove(id).catch(()=>{})));
  }
}
async function ready(expected,previousDoc=null){
  const until=Date.now()+45000;
  let lastInjection=0;
  while(Date.now()<until){
    checkStop();
    const tab=await getWorking();
    if(tab.status==='complete'){
      if(!C.samePage(tab.url,expected)){
        // May be the previous document immediately after tabs.update, so wait briefly.
        await pause(180);continue;
      }
      try{
        const reply=await chrome.tabs.sendMessage(workingTab,{scope:SCOPE,action:'ping',token},{frameId:0});
        if(reply?.ok&&C.samePage(reply.href,expected)&&reply.documentId!==previousDoc)return;
        if(reply?.ok&&reply.documentId===previousDoc){await pause(180);continue;}
      }catch(_){}
      if(Date.now()-lastInjection>350){
        try{
          await chrome.scripting.executeScript({target:{tabId:workingTab,frameIds:[0]},files:['core.js','content.js']});
          lastInjection=Date.now();
        }catch(error){throw Error('Не удалось подключиться к рабочей вкладке: '+String(error.message||error));}
      }
    }
    await pause(180);
  }
  throw Error('SoundCloud не открыл нужную страницу. Проверь рабочую вкладку и вход в аккаунт.');
}
async function go(url){
  checkStop();
  if(!C.isSoundCloud(url))throw Error('Недопустимый адрес.');
  const before=await getWorking();
  // Never reuse a tab that the user has navigated to a different website.
  if(!C.isSoundCloud(before.url||before.pendingUrl))throw Error('Рабочая вкладка ушла с SoundCloud. Закрой её и начни продолжение.');
  let previousDoc=null;
  try{const old=await chrome.tabs.sendMessage(workingTab,{scope:SCOPE,action:'ping',token},{frameId:0});previousDoc=old?.documentId??null;}catch(_){}
  if(C.samePage(before.url,url))await chrome.tabs.reload(workingTab);
  else await chrome.tabs.update(workingTab,{url});
  await pause(140);
  await ready(url,previousDoc);
}
async function prepare(){
  if(workingTab!==null){
    try{
      const t=await chrome.tabs.get(workingTab);
      if(!C.isSoundCloud(t.url||t.pendingUrl)){workingTab=null;}
    }catch(_){workingTab=null;}
  }
  if(workingTab===null){
    const t=await chrome.tabs.create({url:HOME,active:true});
    workingTab=t.id;render();await ready(HOME);
  }else{
    await focus(workingTab);await go(HOME);
  }
  await send('check',{expected:HOME});
  log('SoundCloud открыт в обычном профиле Chrome.','success');
}
async function requestPlaylist(name,note=''){
  checkStop();
  $('playlistName').textContent=name;$('manual').hidden=false;
  status('Жду создания приватного плейлиста');
  log('Нужно проверить или создать приватный плейлист: '+name+(note?' — '+note:''));
  $('manualNote').textContent=note||'Если плейлист уже существует, не создавай второй — проверь точное имя.';
  const wait=new Promise(resolve=>{manualResolve=resolve;});
  await focus(dashboardTab);
  checkStop();
  return wait;
}
function finishManual(ok){
  if(!manualResolve)return;
  const resolve=manualResolve;manualResolve=null;
  $('manual').hidden=true;resolve(ok);
}
async function searchTrack(expected){
  checkStop();
  if(fastFailures<2){
    const t=await getWorking();
    if(C.isSoundCloud(t.url)&&new URL(t.url).pathname.startsWith('/search')&&!C.samePage(t.url,expected)){
      try{
        const result=await send('search_fast',{expected},18000);
        if(result.status==='fast'){
          fastFailures=0;
          if(!fastAnnounced){fastAnnounced=true;log('Быстрый поиск: без перезагрузки страницы.','success');}
          return result;
        }
        fastFailures++;
      }catch(error){
        checkStop();
        // Full-document search submissions may close the message port. Only
        // this navigation case is recoverable; site errors/limits are not.
        if(!/message port closed|receiving end does not exist|message channel closed|asynchronous response.*channel closed/i.test(String(error.message||error)))throw error;
        const now=await getWorking();
        if(C.samePage(now.url,expected)){
          await ready(expected);
          return send('search',{expected});
        }
        fastFailures++;
      }
      if(fastFailures===2)log('Интерфейс не поддержал быстрый поиск. Использую обычную навигацию без лишних пауз.','dim');
    }
  }
  await go(expected);
  return send('search',{expected});
}
async function doTrack(index,presearched=null){
  checkStop();
  const tr=project.tracks[index];
  log('['+(index+1)+'/'+project.tracks.length+'] '+tr.artist+' — '+tr.title);
  const old=project.items[index]||{};
  let match=null,ranked=old.alternatives||[],fromSearch=true,expected=C.searchUrl(tr);
  try{
    const override=project.overrides[index];
    if(override){
      const url=C.canonicalTrackUrl(override,true);
      if(!url)throw Error('Некорректная подтверждённая ссылка.');
      match={url,artist:'',title:'',manual:true};
      expected=url;fromSearch=false;await go(expected);
    }else{
      if(presearched?.error)throw Object.assign(Error(presearched.error),{code:'SEARCH_TIMEOUT'});
      const response=presearched||await searchTrack(expected);
      ranked=C.rank(tr,response.candidates||[]);
      match=C.autoMatch(ranked);
      // Keep the search results page open. SoundCloud's track-detail action
      // panel changes frequently; the exact result card already exposes its
      // own Add to playlist control and is the safer, more stable target.
      if(match&&presearched){
        expected=C.searchUrl(tr);
        fromSearch=true;
      }
    }
    if(!match){
      project.items[index]={status:ranked.length?'review':'missing',alternatives:ranked.slice(0,3),note:ranked.length?'Совпадение недостаточно надёжно':'Нет результатов'};
      log(ranked.length?'  Пропуск: нужна ручная проверка.':'  Не найдено — пропускаю и продолжаю.','dim');
      await persist();return 'normal';
    }
    // Persist uncertain state before any write to the user's account.
    project.items[index]={status:'inflight',match,alternatives:ranked.slice(0,3),note:'Проверяем добавление'};
    await persist();checkStop();
    const playlist=C.playlistName(project,index);
    const args={expected,trackUrl:match.url,fromSearch,playlist};
    let answer=await send('add',args);
    if(['needs_playlist','create_ready'].includes(answer.status)){
      project.creationAttempts ||= {};
      const previouslyConfirmed=Object.entries(project.items).some(([idx,item])=>item.status==='added'&&C.playlistName(project,Number(idx))===playlist);
      const previouslyAttempted=Boolean(project.creationAttempts[playlist]);
      let manualNote='';
      if(answer.status==='create_ready'&&!previouslyConfirmed&&!previouslyAttempted){
        // Record intent durably before Save: never automatically create a second
        // playlist if the connection is lost between Save and confirmation.
        project.creationAttempts[playlist]='attempted';
        await persist();checkStop();
        status('Создаю приватный плейлист…');
        log('  Создаю '+playlist+' (Private).');
        const creation=await send('create',args);
        if(['creation_submitted','exists'].includes(creation.status)){
          log('  Сохранение отправлено. Проверяю, что плейлист и трек появились.','dim');
          await go(expected);
          answer=await send('add',args);
          if(['needs_playlist','create_ready'].includes(answer.status))throw Error('После Save плейлист не найден. Не создаю дубликат; проверь библиотеку SoundCloud.');
        }else if(creation.status==='manual_required'){
          manualNote=creation.note||'Поля не распознаны полностью.';
        }else throw Error('Неизвестный ответ при создании плейлиста.');
      }else if(previouslyConfirmed||previouslyAttempted){
        manualNote='Плейлист уже мог быть создан. Проверь библиотеку перед созданием; не создавай дубликат.';
      }
      if(['needs_playlist','create_ready'].includes(answer.status)){
        if(!await requestPlaylist(playlist,manualNote))throw Error('Создание плейлиста отменено.');
        checkStop();await focus(workingTab);await go(expected);
        answer=await send('add',args);
        if(['needs_playlist','create_ready'].includes(answer.status))throw Error('Плейлист с точным именем не обнаружен. Проверь имя и сохранение.');
      }
    }
    if(!['added','already'].includes(answer.status))throw Error('Сайт не подтвердил добавление.');
    project.items[index]={status:'added',match,alternatives:ranked.slice(0,3),note:answer.status==='already'?'Уже был в плейлисте':'Добавление подтверждено интерфейсом'};
    project.creationAttempts ||= {};
    project.creationAttempts[playlist]='confirmed';
    await persist();
    log('  ✓ '+playlist+(answer.status==='already'?' (уже был)':''),'success');
    return 'normal';
  }catch(error){
    // Known per-track failures happen before any playlist write. Mark this
    // individual song for review, then proceed; all global/unknown failures stop.
    if(!stopRequested&&C.isTrackIssue(error.code)){
      project.items[index]={status:'review',match,alternatives:ranked.slice(0,3),note:'Пропуск из-за временной ошибки: '+String(error.message||error).slice(0,650)};
      await persist();log('  Пропуск: '+error.message+' Продолжаю.','dim');
      return 'skipped_error';
    }
    // If a click succeeded but the session ended before verification, this index
    // remains retryable; the next attempt checks the exact row before clicking.
    project.items[index]={status:'error',match,alternatives:ranked.slice(0,3),note:String(error.message||error).slice(0,800)};
    try{await persist();}catch(saveError){log('Не удалось записать прогресс: '+saveError.message,'error');}
    throw error;
  }
}
async function run(mode,forcedIndexes=null){
  if(running||!project)return;
  running=true;stopRequested=false;token=crypto.randomUUID();fastFailures=0;fastAnnounced=false;render();
  try{
    await withLock(async()=>{
      project=await readProject(project.id)||project;
      const list=forcedIndexes?forcedIndexes.slice():C.candidates(project,mode);
      if(!list.length){log('Нет треков для выбранного режима.');status('Нет треков для этого режима');return;}
      status('Открываю рабочую вкладку SoundCloud…');
      log('Начинаю обработку: '+list.length+' треков. Не закрывай вкладку расширения.');
      await persist();await prepare();
      let done=0,streak=0;const recent=[];
      let addQueue=Promise.resolve();
      const enqueueAdd=(index,result)=> {
        addQueue=addQueue.then(async()=>{
          checkStop();
          status('Добавляю трек '+(done+1)+' из '+list.length+' · найдено '+(done+1));
          const outcome=await doTrack(index,result);
          done++;render();
          const failed=outcome==='skipped_error';
          streak=failed?streak+1:0;recent.push(failed?1:0);if(recent.length>10)recent.shift();
          if(streak>=3||recent.reduce((a,b)=>a+b,0)>=5)throw Error('Слишком много ошибок загрузки подряд. Останавливаю перенос: проверь сайт и соединение.');
          checkStop();await pause(120);
        });
        return addQueue;
      };
      // Search results are consumed as soon as each worker finds them.
      // All playlist writes stay serialized in the single authenticated work tab.
      const workers=searchPool(list,enqueueAdd);
      for(const i of list.filter(index=>Boolean(project.overrides[index])))enqueueAdd(i,null);
      await workers;
      await addQueue;
      status('Партия завершена');log('Партия завершена. Проверь плейлисты SoundCloud.','success');await persist();
    });
  }catch(error){
    if(stopRequested){status('Остановлено — прогресс сохранён');log('Остановлено. Можно продолжить.');}
    else fail(error);
    // Cancel an outstanding DOM operation, if any. Do not retry blindly.
    if(workingTab!==null)try{await chrome.tabs.sendMessage(workingTab,{scope:SCOPE,token,action:'cancel'},{frameId:0});}catch(_){}
  }finally{
    finishManual(false);running=false;stopRequested=false;token=null;render();
    if(dashboardTab!==null)await focus(dashboardTab);
  }
}
async function stop(){
  if(!running)return;
  stopRequested=true;render();status('Остановка после текущего действия…');finishManual(false);
  if(workingTab!==null)try{await chrome.tabs.sendMessage(workingTab,{scope:SCOPE,token,action:'cancel'},{frameId:0});}catch(_){}
}
function download(name,data,type='text/plain;charset=utf-8'){
  const url=URL.createObjectURL(new Blob([data],{type})),a=document.createElement('a');
  a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);
}
$('file').addEventListener('change',()=>{const f=$('file').files[0];loadFile(f).catch(fail).finally(()=>{$('file').value='';});});
$('pasteToggle').addEventListener('click',()=>{$('pasteBox').hidden=!$('pasteBox').hidden;if(!$('pasteBox').hidden)$('paste').focus();});
$('loadText').addEventListener('click',()=>{try{loadParsed(C.parseList($('paste').value),'Вставленный список').then(()=>{$('pasteBox').hidden=true;}).catch(fail);}catch(e){fail(e);}});
$('export').addEventListener('click',()=>chrome.tabs.create({url:'https://ymusicexport.com/ru',active:true}).catch(fail));
$('openLibrary').addEventListener('click',()=>chrome.tabs.create({url:HOME,active:true}).catch(fail));
$('test').addEventListener('click',()=>run('test'));$('all').addEventListener('click',()=>run('all'));$('retry').addEventListener('click',()=>run('retry'));
$('searchTabs').addEventListener('change',async()=>{
  const value=Number($('searchTabs').value);
  if(!Number.isInteger(value)||value<1||value>5){$('searchTabs').value=String(searchTabCount);return;}
  searchTabCount=value;
  await chrome.storage.local.set({searchTabCount});
  log('Количество поисковых вкладок: '+searchTabCount+'.','dim');
});
$('stop').addEventListener('click',stop);
$('addFirstReview').addEventListener('click',()=>addFirstReview().catch(fail));
$('focusTab').addEventListener('click',()=>focus(workingTab));$('goTab').addEventListener('click',()=>focus(workingTab));
$('copyName').addEventListener('click',async()=>{try{await navigator.clipboard.writeText($('playlistName').textContent);$('copyName').textContent='Скопировано';setTimeout(()=>$('copyName').textContent='Скопировать имя',1500);}catch(_){log('Не удалось скопировать автоматически. Выдели название и нажми Ctrl+C.','error');}});
$('confirmPlaylist').addEventListener('click',()=>finishManual(true));
$('report').addEventListener('click',()=>{if(project)download('soundcloud-report.csv',C.report(project),'text/csv;charset=utf-8');});
$('unresolved').addEventListener('click',()=>{if(project)download('soundcloud-unresolved.csv',C.report(project,true),'text/csv;charset=utf-8');});
$('backup').addEventListener('click',()=>{if(project)download('soundcloud-progress.json',JSON.stringify(project,null,2),'application/json');});
$('saveLog').addEventListener('click',()=>download('soundcloud-log.txt',logs.map(l=>l.time+' '+l.message).join('\n')));
$('moreReview').addEventListener('click',()=>{shownReview+=25;renderReview();});
window.addEventListener('beforeunload',event=>{if(running){event.preventDefault();event.returnValue='';}});
chrome.tabs.onRemoved.addListener(tabId=>{if(tabId===workingTab){workingTab=null;if(running){stopRequested=true;finishManual(false);}render();}});
(async()=>{
  try{
    dashboardTab=(await chrome.tabs.getCurrent())?.id??null;
    const {lastProject,searchTabCount:storedSearchTabs}=await chrome.storage.local.get(['lastProject','searchTabCount']);
    searchTabCount=Number.isInteger(storedSearchTabs)&&storedSearchTabs>=1&&storedSearchTabs<=5?storedSearchTabs:5;
    $('searchTabs').value=String(searchTabCount);
    if(lastProject){project=await readProject(lastProject);if(project){logs=[];for(const item of project.logs||[])log(item.message,item.kind);log('Сохранённый список восстановлен.');status('Можно продолжить перенос');}}
    if(!project)log('Готово. Выбери TXT / CSV или вставь список.');
    render();
  }catch(error){fail(error);}
})();
})();
