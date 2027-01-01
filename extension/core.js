/* Shared, deterministic metadata-only helpers. No network requests. */
(function(root) {
'use strict';
const BASE = 'https://soundcloud.com';
const SIZE = 500;
const MAX_TRACKS = 10000;
function text(v){return String(v ?? '').trim();}
function norm(v) {
  return text(v).toLowerCase().replace(/ё/g,'е').normalize('NFKD').replace(/\p{M}/gu,'')
    .replace(/\b(?:official audio|official video|official music video|audio only|lyrics video|lyric video)\b/g,' ')
    .replace(/[^\p{L}\p{N}]+/gu,' ').trim().replace(/\s+/g,' ');
}
function similarity(a,b) {
  a=norm(a); b=norm(b);
  if(!a||!b)return 0;
  if(a===b)return 1;
  if(a.length>300||b.length>300)return 0;
  // Normalized Levenshtein distance; conservative for near-identical metadata.
  let prev=Array.from({length:b.length+1},(_,i)=>i);
  for(let i=1;i<=a.length;i++){
    const row=[i];
    for(let j=1;j<=b.length;j++)row[j]=Math.min(row[j-1]+1,prev[j]+1,prev[j-1]+Number(a[i-1]!==b[j-1]));
    prev=row;
  }
  return 1-prev[b.length]/Math.max(a.length,b.length);
}
const patterns={
  remix: /(?:^| )(?:remix|ремикс|bootleg|mashup|мэшап|rework|flip)(?: |$)/u,
  live: /(?:^| )(?:live|концерт|concert|acoustic|акустика|unplugged)(?: |$)/u,
  sped: /(?:^| )(?:sped up|speed up|nightcore|ускоренная)(?: |$)/u,
  slowed: /(?:^| )(?:slowed|slow down|замедленная|reverb)(?: |$)/u,
  cover: /(?:^| )(?:cover|кавер|karaoke|караоке|tribute)(?: |$)/u,
  instrumental: /(?:^| )(?:instrumental|инструментал|minus|минус)(?: |$)/u,
  demo: /(?:^| )(?:demo|демо)(?: |$)/u,
  edit: /(?:^| )(?:radio edit|extended mix|club mix|edit|version|версия)(?: |$)/u,
  remaster: /(?:^| )(?:remaster(?:ed)?|ремастер)(?: |$)/u
};
function versions(t){const s=norm(t);return Object.keys(patterns).filter(k=>patterns[k].test(s)).join(',');}
function parseLine(line){
  let s=text(line).replace(/^\uFEFF/,'').replace(/^\d+[.)]\s+/,'')
    .replace(/\s+\[?\(?\d{1,2}:\d{2}\)?\]?\s*$/,'');
  if(!s||s.startsWith('#'))return null;
  let m=s.match(/^(.+?)\s+[—–-]\s+(.+)$/);
  if(!m)m=s.match(/^([^\t]+)\t(.+)$/);
  if(!m)return null;
  return track(m[1],m[2]);
}
function track(artist,title){
  artist=text(artist);title=text(title);
  return artist&&title&&artist.length<=500&&title.length<=500?{artist,title}:null;
}
function csvRows(data,sep){
  const rows=[];let row=[],field='',quoted=false;
  for(let i=0;i<data.length;i++){
    const ch=data[i];
    if(quoted){
      if(ch==='"'&&data[i+1]==='"'){field+='"';i++;}
      else if(ch==='"')quoted=false;
      else field+=ch;
    }else if(ch==='"'&&!field){quoted=true;}
    else if(ch===sep){row.push(field);field='';}
    else if(ch==='\n'||ch==='\r'){
      if(ch==='\r'&&data[i+1]==='\n')i++;
      row.push(field);if(row.some(x=>x.trim()))rows.push(row);
      field='';row=[];
    }else field+=ch;
  }
  if(quoted)throw Error('Незакрытые кавычки в CSV.');
  row.push(field);if(row.some(x=>x.trim()))rows.push(row);
  return rows;
}
const ARTIST_HEADERS=['artist','artists','artist s name','artist name','исполнитель','артист','исполнители'];
const TITLE_HEADERS=['track name','track','title','name','название','трек','название трека'];
function parseList(raw,format='txt'){
  raw=String(raw).replace(/^\uFEFF/,'');
  if(raw.length>5_000_000)throw Error('Список больше 5 МБ.');
  const found=[];const bad=[];
  if(format==='csv'){
    let chosen=null;
    for(const sep of [';',',','\t']){
      try{
        const rows=csvRows(raw,sep);
        if(!rows.length)continue;
        const h=rows[0].map(norm), a=h.findIndex(x=>ARTIST_HEADERS.includes(x)), t=h.findIndex(x=>TITLE_HEADERS.includes(x));
        if(a>=0&&t>=0&&a!==t){chosen={rows,a,t};break;}
      }catch(_){}
    }
    if(!chosen)throw Error('CSV должен содержать колонки Artist и Title (или Исполнитель и Название).');
    for(const row of chosen.rows.slice(1)){const tr=track(row[chosen.a],row[chosen.t]);if(tr)found.push(tr);else bad.push(row.join(' · '));}
  }else{
    for(const line of raw.split(/\r?\n|\r/)){
      if(!line.trim()||line.trim().startsWith('#'))continue;
      const tr=parseLine(line);if(tr)found.push(tr);else bad.push(line);
    }
  }
  const seen=new Set(),tracks=[];
  for(const tr of found){
    const key=norm(tr.artist)+'\u0000'+norm(tr.title);
    if(!seen.has(key)){seen.add(key);tracks.push(tr);}
  }
  if(!tracks.length)throw Error('Не распознано ни одной песни. Нужен формат «Исполнитель — Название».');
  if(tracks.length>MAX_TRACKS)throw Error('Лимит одного списка: 10 000 уникальных треков.');
  return {tracks,bad:bad.slice(0,200),badCount:bad.length,duplicates:found.length-tracks.length};
}
function decodeFile(buffer){
  const u=new Uint8Array(buffer);
  if(u.length>=2&&u[0]===255&&u[1]===254)return new TextDecoder('utf-16le').decode(u);
  if(u.length>=2&&u[0]===254&&u[1]===255)return new TextDecoder('utf-16be').decode(u);
  try{return new TextDecoder('utf-8',{fatal:true}).decode(u);}catch(_){return new TextDecoder('windows-1251').decode(u);}
}
function canonicalTrackUrl(value,absoluteOnly=false){
  try{
    if(typeof value!=='string'||!value.trim()||(absoluteOnly&&!/^https:\/\//i.test(value)))return null;
    const u=new URL(value,BASE);
    const parts=u.pathname.split('/').filter(Boolean);
    if(u.protocol!=='https:'||!['soundcloud.com','www.soundcloud.com'].includes(u.hostname)||u.username||u.password||u.port||parts.length!==2||
      ['search','you','discover','tags','pages','charts','terms-of-use','settings','upload','stream','sets','people','stations','jobs'].includes(parts[0]))return null;
    return BASE+'/'+parts.join('/');
  }catch(_){return null;}
}
function assess(tr,c){
  const title=text(c.title),artist=text(c.artist),url=canonicalTrackUrl(c.url);
  if(!url||!title||!artist)return null;
  let a=similarity(tr.artist,artist),t=similarity(tr.title,title);
  const m=title.match(/^(.+?)\s+[—–-]\s+(.+)$/);
  if(m&&similarity(tr.artist,m[1])>=0.88){a=Math.max(a,similarity(tr.artist,m[1]));t=Math.max(t,similarity(tr.title,m[2]));}
  if(artist.split(/[,;&]/).some(x=>norm(x)===norm(tr.artist)))a=1;
  const conflict=versions(tr.title)!==versions(title);
  const score=(0.60*t+0.40*a)*(conflict?0.5:1);
  return {artist,title,url,score,artistScore:a,titleScore:t,conflict};
}
function rank(tr,candidates){
  const seen=new Set();
  return candidates.map(c=>assess(tr,c)).filter(c=>c&&!seen.has(c.url)&&seen.add(c.url)).sort((a,b)=>b.score-a.score);
}
function autoMatch(ranked){
  const b=ranked[0];
  return b&&Number.isFinite(b.score)&&b.score>=0.30?b:null;
}
// Metadata similarity, not a probability that the audio is identical.
function matchPercent(candidate){return Number.isFinite(candidate?.score)?Math.floor(candidate.score*100+1e-8):null;}
function normalizeTracks(rows){
  const found=[];const keys=new Set();let duplicates=0,badCount=0;
  for(const row of rows){const tr=track(row.artist,row.title);if(!tr){badCount++;continue;}
    const key=norm(tr.artist)+'\u0000'+norm(tr.title);
    if(keys.has(key)){duplicates++;continue;}keys.add(key);found.push(tr);
  }
  if(!found.length)throw Error('Не удалось получить названия и исполнителей.');
  if(found.length>MAX_TRACKS)throw Error('Лимит одного списка: 10 000 треков.');
  return {tracks:found,duplicates,badCount,bad:[]};
}
function yandexUrl(value){
  try{
    const u=new URL(String(value).trim());
    if(u.protocol!=='https:'||!['music.yandex.ru','music.yandex.com','music.yandex.kz','music.yandex.by','music.yandex.uz'].includes(u.hostname)||u.username||u.password||u.port)return null;
    const path=u.pathname.replace(/\/$/,'');
    if(!/^\/(?:playlists\/[^/]+|users\/[^/]+\/(?:playlists\/[^/]+|tracks)|collection\/tracks|album\/\d+)$/.test(path))return null;
    return u.origin+path;
  }catch(_){return null;}
}
function playlistName(project,index){
  return 'Яндекс '+project.tag+' — '+String(Math.floor(index/SIZE)+1).padStart(2,'0');
}
function counts(p){
  let added=0,review=0;
  for(const item of Object.values(p.items||{})){
    if(item.status==='added')added++;
    else if(['review','missing','error'].includes(item.status))review++;
  }
  return {total:p.tracks.length,added,review,pending:p.tracks.length-added-review};
}
function candidates(p,mode){
  const all=[];
  for(let i=0;i<p.tracks.length;i++){
    const status=p.items[i]?.status||'pending';
    if(status==='added')continue;
    if(mode==='retry'?['review','missing','error'].includes(status)||p.overrides[i]:['pending','error','inflight'].includes(status)||(status==='review'&&autoMatch(p.items[i].alternatives||[]))||p.overrides[i])all.push(i);
  }
  return mode==='test'?all.slice(0,5):all;
}
function safeCell(v){let s=String(v??'');if(/^[=+\-@\t\r]/.test(s))s="'"+s;return '"'+s.replace(/"/g,'""')+'"';}
function report(p,onlyReview=false){
  const rows=[['Номер','Исполнитель','Название','Плейлист','Статус','Совпадение','Сходство, %','Ссылка','Причина','Варианты']];
  for(let i=0;i<p.tracks.length;i++){
    const tr=p.tracks[i],item=p.items[i]||{},status=item.status||'pending';
    if(onlyReview&&!['review','missing','error','inflight'].includes(status))continue;
    rows.push([i+1,tr.artist,tr.title,playlistName(p,i),status,item.match?[item.match.artist,item.match.title].filter(Boolean).join(' — '):'',matchPercent(item.match||item.alternatives?.[0])??'',item.match?.url||'',item.note||'',(item.alternatives||[]).map(c=>c.artist+' — '+c.title+' '+c.url).join('\n')]);
  }
  return '\uFEFF'+rows.map(r=>r.map(safeCell).join(';')).join('\r\n');
}
// Empty result copy is a successful search, not a network or UI failure.
// In SPA mode require the exact query to occur in the empty-state line before
// trusting it; the previous search's empty-state message can still be visible.
const EMPTY_RESULT=/found\s+0\s+(?:tracks?|results?)|\bno\s+(?:tracks?|results?|matches)\s*(?:found)?\b|\bnothing\s+found\b|\b(?:didn['’ʼ]?t|couldn['’ʼ]?t|can['’ʼ]?t|did not|could not|cannot)\s+find\s+(?:any\s+)?(?:results?|tracks?|matches)\b|ничего\s+не\s+найдено|найдено\s+0\s+(?:трек|результат)|не\s+удалось\s+найти\s+(?:ни\s+одного\s+)?(?:трек|результат)/i;
function noResults(body,query=null){
  // SoundCloud may split the empty-state sentence across nested DOM nodes.
  // Collapse whitespace before matching so "Sorry we didn't find..." is still
  // recognized even when innerText inserts line breaks between spans.
  const copy=String(body||'').replace(/\\[nrt]/g,' ').replace(/\u00a0/g,' ').replace(/[“”]/g,'"').replace(/[‘’ʼ]/g,"'").replace(/\s+/g,' ').trim();
  if(!EMPTY_RESULT.test(copy))return false;
  if(query===null)return true;
  const q=norm(query);
  if(!q)return false;
  // Match the query against the normalized whole empty-state text, not a single
  // rendered line. This handles SoundCloud's responsive layout and nested spans.
  return norm(copy).includes(q);
}
function isTrackIssue(code){
  return ['SEARCH_TIMEOUT','RESULTS_DISAPPEARED','TRACK_UNAVAILABLE'].includes(code);
}
function searchUrl(tr){return BASE+'/search/sounds?q='+encodeURIComponent(tr.artist+' '+tr.title);}
function isSoundCloud(url){try{const u=new URL(url);return u.protocol==='https:'&&['soundcloud.com','www.soundcloud.com'].includes(u.hostname)&&!u.port&&!u.username&&!u.password;}catch(_){return false;}}
function samePage(a,b){
  try{
    if(!isSoundCloud(a)||!isSoundCloud(b))return false;
    const x=new URL(a),y=new URL(b);
    return x.pathname.replace(/\/$/,'')===y.pathname.replace(/\/$/,'')&&x.searchParams.get('q')===y.searchParams.get('q');
  }catch(_){return false;}
}
// Chrome rejects tab mutations while the tab strip is being dragged. That
// particular rejection occurs before the mutation; retry only that condition.
function isTabEditBlocked(error){
  return /tabs? cannot be edited right now/i.test(String(error?.message||error));
}
async function retryTabEdit(operation,{wait=ms=>new Promise(r=>setTimeout(r,ms)),beforeAttempt=()=>{},onRetry=()=>{},attempts=16}={}){
  for(let n=0;n<attempts;n++){
    beforeAttempt();
    try{return await operation();}
    catch(error){
      if(!isTabEditBlocked(error))throw error;
      if(n===attempts-1)throw Error('Chrome всё ещё блокирует вкладки. Отпусти вкладку/окно браузера и нажми «Перенести всё / продолжить». Прогресс сохранён.');
      if(n===0)onRetry();
      await wait(Math.min(1000,250+150*n));
    }
  }
}
const api={isTabEditBlocked,retryTabEdit,BASE,SIZE,norm,similarity,versions,parseLine,parseList,decodeFile,canonicalTrackUrl,rank,autoMatch,matchPercent,normalizeTracks,yandexUrl,playlistName,counts,candidates,report,searchUrl,isSoundCloud,samePage,noResults,isTrackIssue};
if(typeof module!=='undefined'&&module.exports)module.exports=api;
root.TransferCore=api;
})(globalThis);
