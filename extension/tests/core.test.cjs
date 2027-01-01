const test=require('node:test');
const assert=require('node:assert/strict');
const C=require('../core.js');
const fixture=(artist='Test Artist',title='Blue Forest',url='https://soundcloud.com/test-artist/blue-forest')=>({artist,title,url});
test('TXT parsing, numbering, durations, blank lines, deduplication',()=>{
  const p=C.parseList('\uFEFF1. Робот — Синий лес (03:04)\r\nРобот — Синий лес\n# skip\ninvalid');
  assert.deepEqual(p.tracks,[{artist:'Робот',title:'Синий лес'}]);assert.equal(p.duplicates,1);assert.equal(p.badCount,1);
});
test('TXT preserves title after first separator',()=>assert.deepEqual(C.parseLine('Artist - Title - Extra'),{artist:'Artist',title:'Title - Extra'}));
test('CSV quoted delimiter and artist/title columns',()=>{
  const p=C.parseList('Track Name;Artist(s) Name\r\n"Blue; forest";"Test ""Artist"""','csv');
  assert.deepEqual(p.tracks,[{artist:'Test "Artist"',title:'Blue; forest'}]);
});
test('UTF-8 BOM and Windows-1251 source',()=>{assert.equal(C.decodeFile(new Uint8Array([0xef,0xbb,0xbf,65]).buffer),'A');assert.equal(C.decodeFile(new Uint8Array([0xd0,0xee,0xe1,0xee,0xf2]).buffer),'Робот');});
test('invalid input fails without silently passing',()=>assert.throws(()=>C.parseList('not a list'),/Не распознано/));
test('zero parsed playlist fails',()=>assert.throws(()=>C.parseList('unknown,header\na,b','csv'),/CSV/));
test('exact match with artist and title',()=>{const tr=fixture();assert.equal(C.autoMatch(C.rank(tr,[fixture()])).url,tr.url);});
test('different uploader may qualify by title similarity',()=>{const r=C.rank(fixture(),[fixture('Different Artist')]);assert.equal(C.autoMatch(r).url,r[0].url);assert.ok(r[0].score>=.30);});
test('30 percent threshold is exact and highest candidate is chosen',()=>{assert.equal(C.autoMatch([{score:.2999}]),null);assert.equal(C.autoMatch([{score:.30}]).score,.30);assert.equal(C.autoMatch([{score:.62},{score:.5}]).score,.62);assert.equal(C.matchPercent({score:.2999}),29);});
test('alternate version is penalized but allowed if at least 30%',()=>{const r=C.rank(fixture(),[fixture('Test Artist','Blue Forest (Slowed)','https://soundcloud.com/test/slow'),fixture()]);assert.equal(r[0].url,fixture().url);assert.ok(r[1].score<r[0].score);assert.equal(C.autoMatch(r).url,fixture().url);});
test('candidate links only to existing soundcloud track paths',()=>{
  assert.equal(C.canonicalTrackUrl('/artist/song?foo=bar'),'https://soundcloud.com/artist/song');
  for(const u of ['https://soundcloud.com.evil.test/artist/song','http://soundcloud.com/artist/song','https://soundcloud.com/you/sets','https://user@soundcloud.com/a/b','https://soundcloud.com/a/sets/b',null])assert.equal(C.canonicalTrackUrl(u),null);
  assert.equal(C.canonicalTrackUrl('/artist/song',true),null);
});
test('identical metadata in source resolves only once',()=>assert.equal(C.parseList('Test Artist — Blue Forest\nTest Artist — Blue Forest').tracks.length,1));
test('playlist segmentation for 1200 songs',()=>{
  const p={tag:'abcdef1234',tracks:Array(1200)};
  assert.equal(C.playlistName(p,0),'Яндекс abcdef1234 — 01');
  assert.equal(C.playlistName(p,499),'Яндекс abcdef1234 — 01');
  assert.equal(C.playlistName(p,500),'Яндекс abcdef1234 — 02');
  assert.equal(C.playlistName(p,1000),'Яндекс abcdef1234 — 03');
  assert.equal(C.playlistName(p,1199),'Яндекс abcdef1234 — 03');
});
test('resume skips added, retries error and uncertain operation',()=>{
  const p={tag:'abcdef1234',tracks:Array(8).fill(fixture()),items:{0:{status:'added'},1:{status:'error'},2:{status:'inflight'},3:{status:'review'}},overrides:{}};
  assert.deepEqual(C.candidates(p,'test'),[1,2,4,5,6]);
  assert.deepEqual(C.candidates(p,'all'),[1,2,4,5,6,7]);
  assert.deepEqual(C.candidates(p,'retry'),[1,3]);
  assert.deepEqual(C.counts(p),{total:8,added:1,review:2,pending:5});
  p.overrides[3]='https://soundcloud.com/a/b';assert.ok(C.candidates(p,'all').includes(3));
});
test('CSV report prevents spreadsheet formula execution',()=>{
  const p={tag:'abcdef1234',tracks:[{artist:'=danger',title:'Title'}],items:{},overrides:{}};
  const csv=C.report(p);assert.ok(csv.includes('"\'=danger"'));assert.ok(csv.includes('pending'));
  assert.ok(!C.report(p,true).includes('danger'));
});
test('search URL encodes metadata and expected query',()=>{
  const url=C.searchUrl({artist:'A & B',title:'Синий лес'});
  assert.equal(new URL(url).searchParams.get('q'),'A & B Синий лес');
  assert.ok(C.samePage(url,'https://soundcloud.com/search/sounds?q=A+%26+B+%D0%A1%D0%B8%D0%BD%D0%B8%D0%B9+%D0%BB%D0%B5%D1%81'));
  assert.ok(!C.samePage(url,'https://soundcloud.com/search/sounds?q=other'));
});

test('recognizes the exact SoundCloud empty-result wording from the report',()=>{
  const text="Sorry we didn't find any results for “SELDEM Collapse”\nCheck the spelling, or try a different search.";
  assert.equal(C.noResults(text),true);
  assert.equal(C.noResults(text,'SELDEM Collapse'),true);
  assert.equal(C.noResults("Sorry we didn’t find any\nresults for “SELDEM Collapse”", 'SELDEM Collapse'),true);
  assert.equal(C.noResults("Sorry we didn’t find any results\nfor “SELDEM Collapse”", 'SELDEM Collapse'),true);
  assert.equal(C.noResults('Sorry we didn’t find any\\nresults for “SELDEM Collapse”', 'SELDEM Collapse'),true);
  assert.equal(C.noResults('Sorry we didn’t find any results\\nfor “SELDEM Collapse”', 'SELDEM Collapse'),true);
  assert.equal(C.noResults(text,'another song'),false);
  assert.equal(C.noResults('Sorry we didn’t find any results for “SELDEM Collapse”'),true);
  assert.equal(C.noResults('Ничего не найдено'),true);
  assert.equal(C.noResults('Something went wrong'),false);
  assert.equal(C.noResults('Too many requests'),false);
  assert.equal(C.isTrackIssue('SEARCH_TIMEOUT'),true);
  assert.equal(C.isTrackIssue('STOP'),false);
});

test('direct import preserves dashes, validates playlist URLs and deduplicates',()=>{
  assert.equal(C.yandexUrl('https://music.yandex.ru/users/test/playlists/3?utm_source=x'),'https://music.yandex.ru/users/test/playlists/3');
  assert.equal(C.yandexUrl('https://music.yandex.ru/playlists/lk-abc'),'https://music.yandex.ru/playlists/lk-abc');
  assert.equal(C.yandexUrl('https://music.yandex.ru.evil.test/playlists/xyz'),null);
  assert.equal(C.yandexUrl('https://music.yandex.ru/'),null);
  assert.deepEqual(C.normalizeTracks([{artist:'A — B',title:'Song'},{artist:'A — B',title:'Song'}]).tracks,[{artist:'A — B',title:'Song'}]);
});
