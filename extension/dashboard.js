(function(){
'use strict';
const C=globalThis.TransferCore;
const $=id=>document.getElementById(id);
const HOME=C.BASE+'/you/sets';
const SCOPE='sc-transfer-v1';
const LOCK='soundcloud-transfer-dashboard-v1';
let project=null,running=false,stopRequested=false,workingTab=null,dashboardTab=null,token=null,manualResolve=null;
let logs=[],shownReview=25,searchTabCount=1,importing=false,importTab=null,importCancelled=false;
const runTabs=new Set();
const reviewDone=Object.create(null);
const pause=ms=>new Promise(r=>setTimeout(r,ms));
// Serialize only Chrome's short tab mutations, not page loads or searches.
let tabEditTail=Promise.resolve();
function editTab(operation,{cleanup=false}={}){
  const task=tabEditTail.then(()=>C.retryTabEdit(operation,{
    wait:pause,
    beforeAttempt:()=>{if(!cleanup&&(stopRequested||importCancelled))throw Error('Остановлено пользователем.');},
    onRetry:()=>{
      log('Chrome временно заблокировал изменение вкладок. Жду и повторяю автоматически…','dim');
      if(running||importing)status('Жду, пока Chrome освободит вкладки…');
    },
    attempts:cleanup?6:16
  }));
  tabEditTail=task.catch(()=>{});
  return task;
}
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
  for(const id of ['test','all','retry'])$(id).disabled=running||importing||!p;
  $('searchTabs').disabled=running||importing;
  for(const id of ['report','unresolved','backup'])$(id).disabled=!p;
  $('stop').disabled=(!running&&!importing)||stopRequested||importCancelled;
  $('focusTab').disabled=workingTab===null;
  $('file').disabled=running||importing;
  document.querySelector('label[for="file"]').classList.toggle('disabled',running||importing);
  for(const id of ['pasteToggle','loadText','export','yandexUrl','openYandex'])$(id).disabled=running||importing;
  $('paste').disabled=running||importing;
  renderReview();
}
function renderReview(){
  const root=$('reviewList');root.replaceChildren();
  if(!project){$('reviewPanel').hidden=true;return;}
  const indexes=[...new Set([
    ...Object.keys(project.items).map(Number).filter(i=>['review','missing','error','added'].includes(project.items[i]?.status)),
    ...Object.keys(reviewDone).map(Number)
  ])].sort((a,b)=>Number(project.items[a]?.status==='added')-Number(project.items[b]?.status==='added')||(C.matchPercent(project.items[a]?.match)??100)-(C.matchPercent(project.items[b]?.match)??100)||a-b);
  $('reviewPanel').hidden=!indexes.length;
  for(const i of indexes.slice(0,shownReview)){
    const tr=project.tracks[i];if(!tr)continue;
    const item=project.items[i]||{},doneState=reviewDone[i],box=document.createElement('div');
    box.className='review-item'+(doneState?' review-item-done':'');
    const title=document.createElement('h3');title.textContent=(i+1)+'. '+tr.artist+' — '+tr.title;box.append(title);
    const note=document.createElement('div');note.className='note';note.textContent=item.note||item.status;box.append(note);
    if(item.status==='added'){
      const percent=C.matchPercent(item.match),badge=document.createElement('span');
      badge.className='match-badge '+(percent!==null&&percent<70?'uncertain':'');
      badge.textContent=percent===null?'Вручную / прежняя версия':percent+'% · добавлено';
      box.append(badge);
      const url=C.canonicalTrackUrl(item.match?.url);
      if(url){const a=document.createElement('a');a.className='match-link';a.href=url;a.target='_blank';a.rel='noopener noreferrer';a.textContent=(item.match.artist+' — '+item.match.title).replace(/^ — $/,'Открыть добавленный трек');box.append(a);}
      root.append(box);continue;
    }
    for(const candidate of (item.alternatives||[]).slice(0,3)){
      const url=C.canonicalTrackUrl(candidate.url);if(!url)continue;
      const row=document.createElement('div');row.className='candidate';
      const link=document.createElement('a');link.href=url;link.target='_blank';link.rel='noopener noreferrer';
      link.textContent=candidate.artist+' — '+candidate.title+(typeof candidate.score==='number'?' ('+C.matchPercent(candidate)+'%)':'');
      const choose=document.createElement('button');choose.className='secondary';choose.textContent='Выбрать';choose.disabled=running||importing||Boolean(doneState)||!C.autoMatch([candidate]);
      choose.addEventListener('click',()=>chooseAndAdd(i,url));
      row.append(link,choose);box.append(row);
    }
    const row=document.createElement('div');row.className='override-row';
    const input=document.createElement('input');input.type='url';input.placeholder='Ссылка на точную запись SoundCloud';input.disabled=running||importing||Boolean(doneState);
    const btn=document.createElement('button');btn.className='secondary';btn.textContent='Подтвердить URL';btn.disabled=running||importing||Boolean(doneState);
    btn.addEventListener('click',()=>setOverride(i,input.value).catch(fail));row.append(input,btn);box.append(row);
    if(doneState){
      const overlay=document.createElement('div');overlay.className='review-done-overlay';
      const message=document.createElement('span');message.textContent=doneState==='processing'?'Добавляется…':'Выполнено';
      overlay.append(message);box.append(overlay);
    }
    root.append(box);
  }
  const firstCount=Object.keys(project.items).map(Number).filter(i=>project.items[i]?.status==='review'&&C.autoMatch(project.items[i]?.alternatives||[])).length;
  $('addFirstReview').disabled=running||importing||firstCount===0;
  $('addFirstReview').textContent='Повторить подходящие совпадения ('+firstCount+')';
  $('moreReview').hidden=indexes.length<=shownReview;
}
async function chooseAndAdd(index,url){
  if(running||importing)return;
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
  if(running||importing)throw Error('Сначала останови перенос или импорт.');
  await withLock(async()=>{
    project=await readProject(project.id)||project;
    const candidate=project.items[index]?.alternatives?.find(x=>x.url===canonical);
    if(candidate&&Number.isFinite(candidate.score)&&candidate.score<.30)throw Error('Совпадение ниже 30% — не добавляется.');
    project.overrides[index]=canonical;
    log('Выбрано вручную: '+(index+1)+'. '+project.tracks[index].artist+' — '+project.tracks[index].title);
    await persist();render();status('Нажми «Повторить пропуски»');
  });
}
async function addFirstReview(){
  if(running||importing||!project)return;
  const indexes=Object.keys(project.items).map(Number).filter(i=>project.items[i]?.status==='review'&&C.autoMatch(project.items[i].alternatives||[]));
  if(!indexes.length){status('Нет совпадений от 30%');return;}
  await run('selected',indexes);
}
async function loadParsed(parsed,source){
  if(running||importing)return;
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
        return {url,artist:String(c.artist||'').slice(0,500),title:String(c.title||'').slice(0,500),score:Number.isFinite(c.score)?Math.max(0,Math.min(1,c.score)):null};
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
  if(!file||running||importing)return;
  if(file.size>5*1024*1024)throw Error('Файл больше 5 МБ.');
  const raw=C.decodeFile(await file.arrayBuffer());
  if(file.name.toLowerCase().endsWith('.json'))return importBackup(JSON.parse(raw));
  await loadParsed(C.parseList(raw,file.name.toLowerCase().endsWith('.csv')?'csv':'txt'),file.name);
}
async function focus(id){
  if(id===null)return;
  try{const tab=await editTab(()=>chrome.tabs.update(id,{active:true}));await editTab(()=>chrome.windows.update(tab.windowId,{focused:true}));}catch(_){}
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
async function readyTab(tabId,expected,previousDoc=null){
  const until=Date.now()+45000;let lastInjection=0;
  while(Date.now()<until){
    checkStop();
    const tab=await chrome.tabs.get(tabId);
    if(tab.status==='complete'&&C.samePage(tab.url,expected)){
      try{
        const reply=await chrome.tabs.sendMessage(tabId,{scope:SCOPE,action:'ping',token},{frameId:0});
        if(reply?.ok&&C.samePage(reply.href,expected)&&reply.documentId!==previousDoc)return;
      }catch(_){}
      if(Date.now()-lastInjection>500){
        await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},files:['core.js','content.js']});
        lastInjection=Date.now();
      }
    }
    await pause(100);
  }
  throw Error('SoundCloud не открыл нужную страницу. Проверь вход и соединение.');
}
async function searchOnTab(tabId,expected){
  checkStop();
  const before=await chrome.tabs.get(tabId);
  if(!C.isSoundCloud(before.url||before.pendingUrl))throw Error('Рабочая вкладка покинула SoundCloud.');
  let previousDoc=null;
  try{const old=await chrome.tabs.sendMessage(tabId,{scope:SCOPE,action:'ping',token},{frameId:0});previousDoc=old?.documentId??null;}catch(_){}
  if(C.samePage(before.url,expected))await editTab(async()=>{const t=await chrome.tabs.get(tabId);if(!C.samePage(t.url,expected))throw Error('Поисковая вкладка изменилась.');return chrome.tabs.reload(tabId);});
  else await editTab(async()=>{const t=await chrome.tabs.get(tabId);if(!C.isSoundCloud(t.url||t.pendingUrl))throw Error('Поисковая вкладка покинула SoundCloud.');return chrome.tabs.update(tabId,{url:expected});});
  await readyTab(tabId,expected,previousDoc);
  return sendToTab(tabId,'search',{expected},45000);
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
  if(C.samePage(before.url,url))await editTab(async()=>{const t=await getWorking();if(!C.samePage(t.url,url))throw Error('Рабочая вкладка изменилась.');return chrome.tabs.reload(workingTab);});
  else await editTab(async()=>{const t=await getWorking();if(!C.isSoundCloud(t.url||t.pendingUrl))throw Error('Рабочая вкладка покинула SoundCloud.');return chrome.tabs.update(workingTab,{url});});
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
    const t=await editTab(()=>chrome.tabs.create({url:HOME,active:true}));
    workingTab=t.id;runTabs.add(t.id);render();await ready(HOME);
  }else{
    runTabs.add(workingTab);await focus(workingTab);await go(HOME);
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
  return searchOnTab(workingTab,expected);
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
      match=ranked.find(x=>x.url===url)||{url,artist:'',title:'',manual:true};
      if(Number.isFinite(match.score)&&match.score<.30){project.items[index]={status:'review',alternatives:ranked,note:'Ниже 30% — не добавлено'};delete project.overrides[index];await persist();return 'normal';}
      expected=url;fromSearch=false;await go(expected);
    }else{
      if(presearched?.error)throw presearched.error;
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
      project.items[index]={status:ranked.length?'review':'missing',alternatives:ranked.slice(0,3),note:ranked.length?'Лучшее совпадение '+C.matchPercent(ranked[0])+'% — ниже 30%':'Нет результатов'};
      log(ranked.length?'  Пропуск: '+C.matchPercent(ranked[0])+'% (<30%).':'  Не найдено — пропускаю и продолжаю.','dim');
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
    project.items[index]={status:'added',match,alternatives:ranked.slice(0,3),note:(answer.status==='already'?'Уже был в плейлисте':'Добавление подтверждено')+(C.matchPercent(match)===null?' · ручная ссылка':' · '+C.matchPercent(match)+'% сходства')};
    project.creationAttempts ||= {};
    project.creationAttempts[playlist]='confirmed';
    await persist();
    log('  ✓ '+(match.artist&&match.title?match.artist+' — '+match.title:match.url)+' · '+(C.matchPercent(match)===null?'вручную':C.matchPercent(match)+'%')+(answer.status==='already'?' (уже был)':''),'success');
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
  if(running||importing||!project)return;
  running=true;stopRequested=false;
  try{
    token=crypto.randomUUID();render();
    await withLock(async()=>{
      project=await readProject(project.id)||project;
      const list=forcedIndexes?forcedIndexes.slice():C.candidates(project,mode);
      if(!list.length){log('Нет треков для выбранного режима.');status('Нет треков для этого режима');return;}
      status('Открываю рабочую вкладку SoundCloud…');
      log('Начинаю обработку: '+list.length+' треков. Не закрывай вкладку расширения.');
      await persist();await prepare();
      let done=0,streak=0;const recent=[];
      const tabs=[workingTab],count=Math.min(searchTabCount,2,list.length);
      // One work tab per slot. Search in parallel, then serialize all playlist
      // changes on the exact tabs holding those results. No second page load.
      for(let n=1;n<count;n++){
        checkStop();
        const tab=await editTab(()=>chrome.tabs.create({url:HOME,active:false}));
        runTabs.add(tab.id);tabs.push(tab.id);
      }
      log('Рабочих вкладок: '+tabs.length+'. Поиск параллельно, добавление без конфликтов.','success');
      for(let start=0;start<list.length;start+=tabs.length){
        checkStop();
        const batch=list.slice(start,start+tabs.length);
        status('Поиск '+(done+1)+'–'+(done+batch.length)+' из '+list.length+'…');
        const results=await Promise.all(batch.map(async(index,n)=>{
          if(project.overrides[index])return null;
          try{return await searchOnTab(tabs[n],C.searchUrl(project.tracks[index]));}
          catch(error){return {error};}
        }));
        checkStop();
        // Global errors (login, limits, navigation, closed tab) stop before writes.
        const fatal=results.find(r=>r?.error&&!C.isTrackIssue(r.error.code));
        if(fatal)throw fatal.error;
        for(let n=0;n<batch.length;n++){
          checkStop();
          workingTab=tabs[n];render();
          status('Обрабатываю '+(done+1)+' из '+list.length+'…');
          const outcome=await doTrack(batch[n],results[n]);
          done++;render();
          const failed=outcome==='skipped_error';
          streak=failed?streak+1:0;recent.push(failed?1:0);if(recent.length>10)recent.shift();
          if(streak>=3||recent.reduce((a,b)=>a+b,0)>=5)throw Error('Слишком много ошибок загрузки. Проверь сайт и соединение.');
        }
      }
      status('Партия завершена');log('Партия завершена. Проверь плейлисты SoundCloud.','success');await persist();
    });
  }catch(error){
    if(stopRequested){status('Остановлено — прогресс сохранён');log('Остановлено. Можно продолжить.');}
    else fail(error);
    // Cancel an outstanding DOM operation, if any. Do not retry blindly.
    await cancelTabs();
  }finally{
    finishManual(false);
    const close=[...runTabs];runTabs.clear();workingTab=null;
    const cleanupResults=await Promise.allSettled(close.map(id=>editTab(()=>chrome.tabs.remove(id),{cleanup:true})));
    if(cleanupResults.some(x=>x.status==='rejected'))log('Некоторые рабочие вкладки не удалось закрыть; можно закрыть их вручную.','dim');
    running=false;stopRequested=false;token=null;render();
    if(dashboardTab!==null)await focus(dashboardTab);
  }
}
async function cancelTabs(){
  await Promise.allSettled([...runTabs].map(id=>chrome.tabs.sendMessage(id,{scope:SCOPE,token,action:'cancel'},{frameId:0})));
}
async function stop(){
  if(importing){importCancelled=true;render();status('Останавливаю импорт…');return;}
  if(!running)return;
  stopRequested=true;render();status('Остановка после текущего действия…');finishManual(false);
  await cancelTabs();
}
// Runs in the opened Yandex Music page's isolated extension world. Only visible metadata.
function yandexStep(expected,reset=false){
  const u=new URL(location.href);
  if(u.origin+u.pathname.replace(/\/$/,'')!==expected)return {error:'Открылась другая страница. Войди в Яндекс Музыку и скопируй точную ссылку на плейлист.'};
  // Yandex sometimes renders playlist rows outside its <main> landmark (SPA portals/layout wrappers).
  // Search the full document so the importer sees the same rows as DevTools document-wide checks.
  const page=document.body;
  const body=(page?.innerText||'').slice(0,4000);
  if(/captcha|подтвердите, что вы не робот|слишком много запросов|access denied/i.test(body))return {error:'Яндекс Музыка ограничила доступ. Открой сайт вручную.'};
  const rowSelector='[class*="CommonTrack_root"],[class*="TrackCard_root"],[data-test-id="TRACK"],[data-testid="track-row"],.d-track';
  const allRows=[...page.querySelectorAll(rowSelector)].filter(r=>!r.closest('aside,header,footer,[class*="PlayerBar"]'));
  const rows=allRows.filter(r=>!r.querySelector(rowSelector));
  const clean=s=>String(s||'').replace(/\s+/g,' ').trim();
  const values=[];
  for(const row of rows){
    const t=row.querySelector('[class*="Meta_title__"],[data-test-id="TRACK_TITLE"],[class*="TrackCard_title"],.d-track__title');
    const version=row.querySelector('[class*="Meta_version__"]');
    const link=row.querySelector('a[href*="/track/"]');
    const title=clean(t?.textContent||link?.textContent);
    let artistNodes=[...row.querySelectorAll('a[href*="/artist/"]')];
    if(!artistNodes.length)artistNodes=[...row.querySelectorAll('[class*="Meta_artistCaption__"],.d-track__artists a')];
    let artist=clean([...new Set(artistNodes.map(x=>clean(x.textContent)).filter(Boolean))].join(', '));
    if(!artist)artist=clean(row.querySelector('[class*="Meta_artists__"],.d-track__artists')?.textContent);
    if(title&&artist&&title.length<=500&&artist.length<=500){
      const suffix=clean(version?.textContent);
      values.push({artist,title:suffix&&!title.includes(suffix)?title+' '+suffix:title});
    }
  }

  // Yandex renders a short inner PinsList inside the actual virtualized playlist
  // scroller. Selecting the first scrollable ancestor only moves that inner list
  // a few hundred pixels and silently misses most of a long playlist. Pick the
  // largest scrollable ancestor of a track; fall back to the largest page scroller.
  const isScrollable=n=>n&&n.clientHeight>50&&n.scrollHeight>n.clientHeight+3&&/auto|scroll|overlay/.test(getComputedStyle(n).overflowY);
  const ancestors=[];
  for(let n=rows[0]?.parentElement;n&&n!==document.body;n=n.parentElement)if(isScrollable(n))ancestors.push(n);
  let scroller=ancestors.sort((a,b)=>b.scrollHeight-a.scrollHeight)[0]||null;
  if(!scroller){
    const candidates=[...document.querySelectorAll('body *')].filter(isScrollable);
    scroller=candidates.sort((a,b)=>b.scrollHeight-a.scrollHeight)[0]||null;
  }
  if(!scroller)scroller=document.scrollingElement||document.documentElement;
  const height=scroller.scrollHeight,viewport=scroller.clientHeight,top=scroller.scrollTop;
  const max=Math.max(0,height-viewport);
  let advertised=null;
  for(const n of page.querySelectorAll('[class*="PlaylistPage"] [class*="count"],[class*="PlaylistHeader"],[class*="PlaylistPageHeader"],[class*="PlaylistMeta"],[data-test-id="PLAYLIST_TRACKS_COUNT"],[class*="PlaylistPage"] h1,[class*="PlaylistPage"] h2')){
    const m=clean(n.textContent).match(/(?:^|\s)(\d[\d\s\u00a0\u202f]*)\s+(?:трек(?:а|ов)?|tracks?)(?:\s|$|[·,])/i);
    if(m){const count=Number(m[1].replace(/\s/g,''));if(count>0&&count<=10000){advertised=count;break;}}
  }
  if(reset){scroller.scrollTop=0;return {rows:[],ready:rows.length>0,advertised,top:0,height,end:false,scrollerHeight:height,scrollerClass:String(scroller.className||'').slice(0,120)};}
  if(!rows.length)return {rows:[],ready:false,advertised,top,height,end:false,scrollerHeight:height};
  const end=top>=max-4;
  if(!end)scroller.scrollTop=Math.min(max,top+Math.max(100,Math.floor(viewport*0.68)));
  return {rows:values,ready:true,advertised,top,height,end,unreadable:rows.length-values.length,scrollerHeight:height,scrollerClass:String(scroller.className||'').slice(0,120)};
}
async function importYandex(){
  if(running||importing)return;
  const expected=C.yandexUrl($('yandexUrl').value);
  if(!expected)throw Error('Вставь прямую HTTPS-ссылку на плейлист, «Мне нравится» или альбом Яндекс Музыки.');
  importing=true;importCancelled=false;render();status('Открываю Яндекс Музыку…');
  const found=new Map();let advertised=null,complete=false,stuck=0,last='',unreadable=false;
  try{
    const tab=await editTab(()=>chrome.tabs.create({url:expected,active:true}));importTab=tab.id;
    const start=Date.now();
    const check=()=>{if(importCancelled)throw Error('Импорт отменён.');};
    const step=async(reset)=>{
      check();
      const t=await chrome.tabs.get(importTab);
      if(t.status!=='complete')return null;
      if(C.yandexUrl(t.url)!==expected)throw Error('Яндекс открыл другую страницу. Войди вручную и вставь ссылку на нужный список.');
      const [r]=await chrome.scripting.executeScript({target:{tabId:importTab,frameIds:[0]},func:yandexStep,args:[expected,reset]});
      check();
      if(r?.result?.error)throw Error(r.result.error);
      return r?.result||null;
    };
    let ready=false;
    while(Date.now()-start<30000){
      const r=await step(true);if(r?.ready){ready=true;advertised=r.advertised;break;}
      await pause(450);
    }
    if(!ready)throw Error('Список треков не загрузился. Войди в Яндекс и проверь прямую ссылку.');
    await pause(550);
    let tail=0;
    for(let i=0;i<1800;i++){
      const r=await step(false);
      if(!r?.ready){await pause(550);continue;}
      advertised=r.advertised||advertised;
      for(const row of r.rows){
        const key=row.artist+'\u0000'+row.title;
        if(!found.has(key))found.set(key,row);
      }
      if(r.unreadable)unreadable=true;
      if(found.size>10000)throw Error('Лимит одного списка: 10 000 треков.');
      const state=[r.top,r.height,found.size].join(':');
      stuck=state===last?stuck+1:0;last=state;
      tail=r.end&&stuck>0?tail+1:0;
      status('Импорт: '+found.size+(advertised?' из '+advertised:'')+' треков');
      $('importProgress').textContent='Найдено '+found.size+(advertised?' / '+advertised:'')+' · прокручиваю список';
      if(tail>=4){complete=true;break;}
      if(stuck>=12&&!r.end)throw Error('Прокрутка остановилась. Проверь страницу плейлиста.');
      await pause(r.end?650:340);
    }
    check();
    if(!found.size)throw Error('Не распознано ни одного трека.');
    const parsed=C.normalizeTracks([...found.values()]);
    await focus(dashboardTab);
    const description='Собрано '+parsed.tracks.length+' уникальных треков'+(advertised?' (Яндекс показывает '+advertised+')':' (общее число на странице не распознано)')+'.';
    if((!complete||unreadable||!advertised||advertised!==parsed.tracks.length)&&!confirm(description+' Не удалось подтвердить, что список полный. Использовать собранные записи?')){status('Импорт отменён — прежний список сохранён');return;}
    importing=false;importCancelled=false;
    await loadParsed(parsed,'Яндекс Музыка');
    $('importProgress').textContent=description;
    log(description,'success');
    await persist();render();
  }catch(error){
    if(importCancelled){status('Импорт отменён — прежний список сохранён');$('importProgress').textContent='Импорт отменён';}
    else throw error;
  }finally{
    const id=importTab;importTab=null;
    if(id!==null)try{await editTab(()=>chrome.tabs.remove(id),{cleanup:true});}catch(_){}
    importing=false;importCancelled=false;render();
    if(dashboardTab!==null)await focus(dashboardTab);
  }
}
function download(name,data,type='text/plain;charset=utf-8'){
  const url=URL.createObjectURL(new Blob([data],{type})),a=document.createElement('a');
  a.href=url;a.download=name;document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);
}
$('file').addEventListener('change',()=>{const f=$('file').files[0];loadFile(f).catch(fail).finally(()=>{$('file').value='';});});
$('pasteToggle').addEventListener('click',()=>{$('pasteBox').hidden=!$('pasteBox').hidden;if(!$('pasteBox').hidden)$('paste').focus();});
$('loadText').addEventListener('click',()=>{try{loadParsed(C.parseList($('paste').value),'Вставленный список').then(()=>{$('pasteBox').hidden=true;}).catch(fail);}catch(e){fail(e);}});
$('export').addEventListener('click',()=>importYandex().catch(fail));
$('openYandex').addEventListener('click',()=>editTab(()=>chrome.tabs.create({url:'https://music.yandex.ru',active:true})).catch(fail));
$('openLibrary').addEventListener('click',()=>editTab(()=>chrome.tabs.create({url:HOME,active:true})).catch(fail));
$('test').addEventListener('click',()=>run('test').catch(fail));$('all').addEventListener('click',()=>run('all').catch(fail));$('retry').addEventListener('click',()=>run('retry').catch(fail));
$('searchTabs').addEventListener('change',async()=>{
  const value=Number($('searchTabs').value);
  if(!Number.isInteger(value)||value<1||value>2){$('searchTabs').value=String(searchTabCount);return;}
  searchTabCount=value;
  await chrome.storage.local.set({searchTabCount});
  log('Количество рабочих вкладок: '+searchTabCount+'.','dim');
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
window.addEventListener('beforeunload',event=>{if(running||importing){event.preventDefault();event.returnValue='';}});
chrome.tabs.onRemoved.addListener(tabId=>{if(runTabs.has(tabId)){runTabs.delete(tabId);if(tabId===workingTab)workingTab=null;if(running){stopRequested=true;finishManual(false);void cancelTabs();}render();}});
(async()=>{
  try{
    dashboardTab=(await chrome.tabs.getCurrent())?.id??null;
    const {lastProject,searchTabCount:storedSearchTabs}=await chrome.storage.local.get(['lastProject','searchTabCount']);
    searchTabCount=Number.isInteger(storedSearchTabs)&&storedSearchTabs>=1&&storedSearchTabs<=2?storedSearchTabs:1;
    $('searchTabs').value=String(searchTabCount);
    if(lastProject){project=await readProject(lastProject);if(project){logs=[];for(const item of project.logs||[])log(item.message,item.kind);log('Сохранённый список восстановлен.');status('Можно продолжить перенос');}}
    if(!project)log('Готово. Выбери TXT / CSV или вставь список.');
    render();
  }catch(error){fail(error);}
})();
})();
