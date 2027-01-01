"""Local metadata-only playlist migration through the visible SoundCloud website."""
from __future__ import annotations

import csv
import hashlib
import json
import re
import sys
import time
import unicodedata
import uuid
from dataclasses import dataclass
from difflib import SequenceMatcher
from pathlib import Path
from urllib.parse import quote_plus, urljoin, urlsplit

ROOT = Path(__file__).resolve().parent
BASE = 'https://soundcloud.com'
CARD = '.sound.searchItem__trackItem'
TITLE = 'a.soundTitle__title'
ARTIST = 'a.soundTitle__username'
ROW = '.addToPlaylistItem, .addToPlaylistList__item'
ADD = re.compile(r'^\s*(?:Add to Playlist|Add to playlist|Добавить в плейлист|Добавить|Add)\s*$', re.I)
ADDED = re.compile(r'^\s*(?:Added|Добавлено|Добавлен|Уже добавлено)\s*$', re.I)
MORE = re.compile(r'^(?:More|Ещё|Еще|Больше)$', re.I)
VERSION = {
    'remix': r'\b(remix|ремикс|bootleg|mashup|мэшап|rework|flip)\b',
    'live': r'\b(live|концерт|concert|acoustic|акустика|unplugged)\b',
    'sped': r'\b(sped\s*up|speed\s*up|nightcore|ускоренная)\b',
    'slowed': r'\b(slowed|slow\s*down|замедленная|reverb)\b',
    'cover': r'\b(cover|кавер|karaoke|караоке|tribute)\b',
    'instrumental': r'\b(instrumental|инструментал|minus|минус)\b',
    'demo': r'\b(demo|демо)\b',
    'edit': r'\b(radio edit|extended mix|club mix|edit|version|версия)\b',
    'remaster': r'\b(remaster(?:ed)?|ремастер)\b',
}

class StopRun(RuntimeError):
    """Stop without falsely recording a track as added."""

@dataclass(frozen=True)
class Track:
    artist: str
    title: str

    @property
    def query(self) -> str:
        return f'{self.artist} {self.title}'.strip()


def norm(value: str) -> str:
    s = unicodedata.normalize('NFKD', value.casefold().replace('ё', 'е'))
    s = ''.join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r'\b(?:official audio|official video|official music video|audio only|lyrics video|lyric video)\b', ' ', s)
    s = re.sub(r'[^\w]+', ' ', s, flags=re.UNICODE)
    return ' '.join(s.split())


def similarity(a: str, b: str) -> float:
    a, b = norm(a), norm(b)
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    return SequenceMatcher(None, a, b, autojunk=False).ratio()


def versions(title: str) -> set[str]:
    text = norm(title)
    return {k for k, pattern in VERSION.items() if re.search(pattern, text, re.I)}


def parse_line(line: str) -> Track | None:
    line = line.strip().lstrip('\ufeff')
    if not line or line.startswith('#'):
        return None
    # YMusicExport: optional number, then Artist — Track, optional duration column.
    line = re.sub(r'^\s*\d+[.)]\s+', '', line)
    line = re.sub(r'\s+\[?\(?\d{1,2}:\d{2}\)?\]?\s*$', '', line)
    pieces = re.split(r'\s+[—–-]\s+', line, maxsplit=1)
    if len(pieces) != 2 or not all(p.strip() for p in pieces):
        return None
    return Track(pieces[0].strip(), pieces[1].strip())


def read_tracks(path: Path) -> tuple[list[Track], list[str]]:
    raw = path.read_bytes()
    for encoding in (('utf-16', 'utf-8-sig', 'cp1251') if raw.startswith((b'\xff\xfe', b'\xfe\xff')) else ('utf-8-sig', 'cp1251')):
        try:
            data = raw.decode(encoding)
            break
        except UnicodeError:
            continue
    else:
        raise ValueError('Не удалось прочитать файл. Сохраните его как UTF-8.')
    tracks, bad = [], []
    if path.suffix.casefold() == '.csv':
        dialect = csv.Sniffer().sniff(data[:4000], delimiters=',;\t')
        for row in csv.DictReader(data.splitlines(), dialect=dialect):
            r = {norm(str(k)): str(v or '').strip() for k, v in row.items()}
            artist = next((r.get(k) for k in ('artist', 'artists', 'artist s name', 'artist name', 'исполнитель', 'артист') if r.get(k)), '')
            title = next((r.get(k) for k in ('track name', 'track', 'title', 'name', 'название', 'трек') if r.get(k)), '')
            if artist and title:
                tracks.append(Track(artist, title))
            else:
                bad.append(str(row))
    else:
        for line in data.splitlines():
            if not line.strip() or line.lstrip().startswith('#'):
                continue
            item = parse_line(line)
            if item is None:
                bad.append(line)
            else:
                tracks.append(item)
    # Preserve the source order; eliminate repeated identical metadata.
    seen, unique = set(), []
    for t in tracks:
        key = (norm(t.artist), norm(t.title))
        if key not in seen:
            seen.add(key)
            unique.append(t)
    return unique, bad


def is_track_url(url: str) -> bool:
    try:
        u = urlsplit(url)
        paths = [p for p in u.path.split('/') if p]
        return u.scheme == 'https' and u.hostname == 'soundcloud.com' and len(paths) == 2 and paths[0] not in {'search', 'you', 'discover', 'tags', 'pages', 'charts'} and not u.username and not u.password and not u.port
    except ValueError:
        return False


def assess(track: Track, candidate: dict) -> dict:
    a, t = candidate['artist'], candidate['title']
    artist_score = similarity(track.artist, a)
    title_score = similarity(track.title, t)
    # A joint title sometimes includes the artist before a dash. Prefer a real
    # uploader match, but show unofficial-looking matches in the report.
    parts = re.split(r'\s+[—–-]\s+', t, maxsplit=1)
    if len(parts) == 2 and similarity(track.artist, parts[0]) >= 0.86:
        title_score = max(title_score, similarity(track.title, parts[1]))
    if norm(track.artist) and norm(track.artist) in [norm(x) for x in re.split(r'\s*[,;&]\s*', a)]:
        artist_score = 1.0
    # Treat recordings marked as alternative versions conservatively.
    conflict = versions(track.title) != versions(t)
    score = 0.60 * title_score + 0.40 * artist_score
    if conflict:
        score *= 0.50
    return dict(candidate, score=round(score, 4), artist_score=round(artist_score, 4), title_score=round(title_score, 4), conflict=conflict)


def rank(track: Track, candidates: list[dict]) -> list[dict]:
    return sorted((assess(track, c) for c in candidates), key=lambda x: x['score'], reverse=True)


def auto_match(ranked: list[dict]) -> dict | None:
    if not ranked:
        return None
    best = ranked[0]
    if best['score'] < 0.92 or best['artist_score'] < 0.86 or best['title_score'] < 0.92 or best['conflict']:
        return None
    # Don't choose between similarly scored, materially different metadata.
    if len(ranked) > 1:
        second = ranked[1]
        if best['score'] - second['score'] < 0.025 and (norm(best['title']), norm(best['artist'])) != (norm(second['title']), norm(second['artist'])):
            return None
    return best


def atomic_json(path: Path, obj: dict) -> None:
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding='utf-8')
    tmp.replace(path)


def spreadsheet_safe(value: object) -> str:
    s = str(value or '')
    return "'" + s if s.startswith(('=', '+', '-', '@', '\t', '\r')) else s


def report(folder: Path, state: dict, tracks: list[Track]) -> None:
    fields = ['number', 'artist', 'title', 'playlist', 'status', 'matched_artist', 'matched_title', 'matched_url', 'score', 'alternatives', 'note']
    for filename, unresolved_only in [('report.csv', False), ('unresolved.csv', True)]:
        temp = folder / (filename + '.tmp')
        with temp.open('w', encoding='utf-8-sig', newline='') as fh:
            w = csv.writer(fh, delimiter=';')
            w.writerow(fields)
            for i, t in enumerate(tracks, 1):
                item = state['items'].get(str(i), {})
                status = item.get('status', 'pending')
                if unresolved_only and status not in {'review', 'missing', 'error'}:
                    continue
                match = item.get('match') or {}
                alternatives = '\n'.join(f"{a['artist']} — {a['title']} ({a['score']:.0%}) {a['url']}" for a in item.get('alternatives', [])[:3])
                w.writerow([spreadsheet_safe(v) for v in (i, t.artist, t.title, playlist_name(state, i), status, match.get('artist'), match.get('title'), match.get('url'), match.get('score'), alternatives, item.get('note'))])
        temp.replace(folder / filename)


def playlist_name(state: dict, i: int) -> str:
    return f"Яндекс {state['tag']} — {(i - 1) // state['size'] + 1:02d}"


def load_state(folder: Path, digest: str, tracks: list[Track]) -> dict:
    p = folder / 'progress.json'
    if p.exists():
        data = json.loads(p.read_text(encoding='utf-8'))
        if data['source_hash'] != digest or data['total'] != len(tracks):
            raise ValueError('Файл списка изменился. Не используйте чужой progress.json.')
        return data
    data = {'source_hash': digest, 'tag': uuid.uuid4().hex[:6], 'size': 500, 'total': len(tracks), 'items': {}}
    atomic_json(p, data)
    return data


def first_visible(locator):
    for x in locator.all():
        if x.is_visible():
            return x
    return None


def first_visible_matching(scope, options):
    for loc in options:
        found = first_visible(loc)
        if found is not None:
            return found
    return None


def text_of(loc) -> str:
    return loc.inner_text(timeout=3000).strip()


def check_page(page, response=None):
    if response and response.status in (403, 429):
        raise StopRun(f'SoundCloud вернул HTTP {response.status}. Остановлено; не пытайтесь обходить ограничение.')
    host = urlsplit(page.url).hostname
    if host not in ('soundcloud.com', 'www.soundcloud.com'):
        raise StopRun('Открылась другая страница. Проверьте вход или сообщение в браузере.')
    body = page.locator('body').inner_text(timeout=7000)[:12000]
    if re.search(r'(?im)^\s*(too many requests|access denied|verify you are human|rate limit exceeded|you have been blocked|please verify that you are human)\b', body):
        raise StopRun('Сайт ограничил доступ или запросил проверку. Перенос остановлен.')
    sign_in = first_visible(page.get_by_role('button', name=re.compile(r'^(Sign in|Войти)$', re.I)))
    if sign_in is not None:
        raise StopRun('SoundCloud показывает вход. Авторизуйтесь в открытом браузере, затем повторите перенос.')


def dismiss_cookie(page):
    r = first_visible(page.locator('#onetrust-reject-all-handler'))
    if r is not None:
        r.click(timeout=5000)


def search(page, track: Track) -> tuple[list[dict], str]:
    url = f'{BASE}/search/sounds?q={quote_plus(track.query)}'
    response = page.goto(url, wait_until='domcontentloaded', timeout=45000)
    dismiss_cookie(page)
    page.wait_for_timeout(700)
    check_page(page, response)
    # Do not interpret a page timeout or changed interface as missing songs.
    try:
        page.locator(f'{CARD} {TITLE}').first.wait_for(state='visible', timeout=18000)
    except Exception:
        check_page(page)
        body = page.locator('body').inner_text(timeout=6000)
        if re.search(r'(?i)found\s+0\s+tracks|no tracks found|no results|no matches|ничего не найдено|найдено\s+0\s+трек', body):
            return [], url
        raise StopRun('Результаты не загрузились или изменился интерфейс SoundCloud.')
    results = []
    for card in page.locator(CARD).all()[:12]:
        titles = card.locator(TITLE)
        artists = card.locator(ARTIST)
        if not titles.count() or not artists.count():
            continue
        title, artist = text_of(titles.first), text_of(artists.first)
        url2 = urljoin(BASE, titles.first.get_attribute('href') or '')
        if not title or not artist or not is_track_url(url2):
            continue
        if first_visible(card.get_by_role('button', name=re.compile(r'^(Unavailable|Недоступно)$', re.I))) is not None:
            continue
        results.append({'title': title, 'artist': artist, 'url': url2})
    return results, url


def same_track_card(page, url: str):
    path = urlsplit(url).path.rstrip('/')
    for card in page.locator(CARD).all()[:12]:
        for anchor in card.locator(TITLE).all():
            if urlsplit(urljoin(BASE, anchor.get_attribute('href') or '')).path.rstrip('/') == path:
                return card
    return None


def open_dialog(page, url: str, search_page: bool):
    check_page(page)
    scope = same_track_card(page, url) if search_page else None
    if scope is None:
        response = page.goto(url, wait_until='domcontentloaded', timeout=45000)
        dismiss_cookie(page)
        check_page(page, response)
        if urlsplit(page.url).path.rstrip('/') != urlsplit(url).path.rstrip('/'):
            raise StopRun('SoundCloud открыл другую страницу вместо выбранного трека.')
        # Only the main track action bar, not recommended songs.
        scope = first_visible(page.locator('.soundActions, .listenEngagement__actions, .listenEngagement'))
        if scope is None:
            raise StopRun('Не найдена панель действий трека. Не буду нажимать случайные кнопки.')
    direct = first_visible_matching(scope, [scope.locator('button.sc-button-addtoset'), scope.get_by_role('button', name=re.compile(r'^(Add to Playlist|Добавить в плейлист)$', re.I))])
    if direct is not None:
        direct.click(timeout=7000)
    else:
        more = first_visible_matching(scope, [scope.locator('button.sc-button-more'), scope.get_by_role('button', name=MORE)])
        if more is None:
            raise StopRun('Кнопка More не обнаружена в карточке трека.')
        more.click(timeout=7000)
        # In this site's menu the Add to Playlist item is a separate visible button.
        item = page.get_by_role('button', name=re.compile(r'^(Add to Playlist|Добавить в плейлист)$', re.I))
        try:
            item.first.wait_for(state='visible', timeout=7000)
        except Exception:
            raise StopRun('Меню Add to Playlist не открылось.')
        visible = [x for x in item.all() if x.is_visible()]
        if len(visible) != 1:
            raise StopRun('Кнопка добавления неоднозначна; проверьте интерфейс.')
        visible[0].click(timeout=7000)
    # Missing rows are legitimate when the user has no playlists yet.
    marker = page.locator(ROW).or_(page.get_by_text(re.compile(r'^Create (?:a )?playlist$|^Создать плейлист$', re.I)))
    try:
        marker.first.wait_for(state='visible', timeout=12000)
        # Allow the account's playlist list to render after the dialog opens.
        time.sleep(1.0)
    except Exception:
        check_page(page)
        raise StopRun('Окно выбора плейлиста не загрузилось.')


def exact_playlist_row(page, name: str):
    rows = []
    for row in page.locator(ROW).all():
        if not row.is_visible():
            continue
        titles = row.locator('.addToPlaylistItem__titleLink, a[title]')
        if any((text_of(a) == name or a.get_attribute('title') == name) for a in titles.all()):
            # Some old DOM variants nest both row classes; only accept actual button row.
            if row.locator('button.addToPlaylistButton').count() or row.get_by_role('button', name=ADD).count() or row.get_by_role('button', name=ADDED).count():
                rows.append(row)
    if len(rows) > 1:
        # If both wrapper and actual row represent the same button use the inner class.
        specific = [r for r in rows if 'addToPlaylistItem' in (r.get_attribute('class') or '').split()]
        if len(specific) == 1:
            return specific[0]
        raise StopRun(f'Найдено несколько плейлистов с именем {name}.')
    return rows[0] if rows else None


def is_added(button) -> bool:
    label = text_of(button)
    classes = (button.get_attribute('class') or '').split()
    return bool(ADDED.fullmatch(label)) or 'sc-button-selected' in classes


def playlist_button(row):
    buttons = [x for x in row.locator('button.addToPlaylistButton').all() if x.is_visible()]
    if len(buttons) == 1:
        return buttons[0]
    buttons = [x for x in row.get_by_role('button', name=ADD).or_(row.get_by_role('button', name=ADDED)).all() if x.is_visible()]
    if len(buttons) != 1:
        raise StopRun('Не удалось однозначно определить кнопку добавления в нужный плейлист.')
    return buttons[0]


def add_track(page, track_url: str, name: str, search_page: bool, search_url: str | None, create_prompt=None) -> str:
    open_dialog(page, track_url, search_page)
    row = exact_playlist_row(page, name)
    if row is None:
        if create_prompt is not None:
            if not create_prompt(name):
                raise StopRun('Создание плейлиста отменено. Прогресс сохранён.')
        else:
            print('\nСоздайте плейлист в открытом окне SoundCloud:')
            print(f'  Имя ТОЧНО: {name}')
            print('  Выберите Create playlist / Private (Приватный). Сохраните его с текущим треком.')
            input('После сохранения нажмите Enter в этом чёрном окне. (Ctrl+C — остановить) ')
        # Re-open to verify actual membership, not merely trust the click.
        if search_page and search_url:
            r = page.goto(search_url, wait_until='domcontentloaded', timeout=45000)
            check_page(page, r)
            page.locator(f'{CARD} {TITLE}').first.wait_for(state='visible', timeout=15000)
        else:
            r = page.goto(track_url, wait_until='domcontentloaded', timeout=45000)
            check_page(page, r)
        open_dialog(page, track_url, search_page)
        row = exact_playlist_row(page, name)
        if row is None:
            raise StopRun('Плейлист с указанным точным именем не обнаружен. Прогресс сохранён.')
    button = playlist_button(row)
    if is_added(button):
        return 'already'
    label = text_of(button)
    if not ADD.fullmatch(label):
        raise StopRun(f'Неизвестный статус кнопки «{label}». Не нажимаю.')
    button.click(timeout=8000)
    # Verify an acknowledged state; never toggle a selected/Added button.
    for _ in range(24):
        time.sleep(0.5)
        row = exact_playlist_row(page, name)
        if row is not None:
            b = playlist_button(row)
            if is_added(b):
                return 'added'
    raise StopRun('Сайт не подтвердил добавление. При повторном запуске проверим, не добавился ли трек.')


def open_browser(playwright):
    # One dedicated profile. Never inspect the user's normal browser cookies.
    profile = ROOT / 'browser_profile'
    for channel in ('chrome', 'msedge'):
        try:
            return playwright.chromium.launch_persistent_context(str(profile), channel=channel, headless=False, chromium_sandbox=True, locale='en-US', viewport={'width': 1360, 'height': 850})
        except Exception as e:
            message = str(e).lower()
            if 'executable' not in message and 'distribution' not in message and 'not found' not in message:
                raise
    raise StopRun('Установите Google Chrome или Microsoft Edge с официального сайта.')


def ask_file() -> Path:
    default = ROOT / 'tracks.txt'
    if default.exists():
        return default
    print('Скачайте список на https://ymusicexport.com/ru (публичная ссылка -> Получить список -> TXT).')
    print('Не нужно подключать Spotify или входить на YMusicExport.')
    try:
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes('-topmost', True)
        selected = filedialog.askopenfilename(title='Выберите список треков', filetypes=[('Список треков', '*.txt *.csv'), ('Все файлы', '*.*')])
        root.destroy()
        if selected:
            return Path(selected)
    except Exception:
        pass
    return Path(input('Перетащите файл TXT в консоль и нажмите Enter: ').strip().strip('"'))


def load_overrides(folder: Path) -> dict[int, str]:
    path = folder / 'overrides.csv'
    if not path.exists():
        return {}
    result = {}
    with path.open(encoding='utf-8-sig', newline='') as f:
        for row in csv.DictReader(f, delimiter=';'):
            url = row.get('url', '').strip()
            if not url:
                continue
            if not is_track_url(url):
                raise ValueError(f'Некорректная ссылка SoundCloud в overrides.csv: {url}')
            result[int(row['number'])] = url
    return result


def main() -> None:
    print('\n ЯНДЕКС → SOUNDCLOUD / локальный перенос плейлистов\n')
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else ask_file()
    tracks, bad = read_tracks(source)
    if not tracks:
        raise ValueError('Ни одной строки «Исполнитель — Название» не прочитано.')
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    folder = ROOT / 'runs' / digest[:12]
    folder.mkdir(parents=True, exist_ok=True)
    state = load_state(folder, digest, tracks)
    if bad:
        (folder / 'unparsed.txt').write_text('\n'.join(bad), encoding='utf-8')
        print(f'Нераспознанных строк: {len(bad)}. Проверьте unparsed.txt в папке отчётов.')
    if not (folder / 'overrides.csv').exists():
        (folder / 'overrides.csv').write_text('number;url\n', encoding='utf-8-sig')
    overrides = load_overrides(folder)
    report(folder, state, tracks)
    total_added = sum(v.get('status') == 'added' for v in state['items'].values())
    print(f'Уникальных треков: {len(tracks)}. Уже добавлено: {total_added}.')
    print(f'Отчёты и прогресс: {folder}')
    print('Плейлисты:', ', '.join(playlist_name(state, i) for i in range(1, len(tracks)+1, state['size'])))
    print('\n1 — пробный перенос (следующие 5 новых треков)\n2 — все новые треки\n3 — повторить не найденные / применить overrides.csv\n4 — только отчёт, ничего не менять')
    choice = input('Режим [1]: ').strip() or '1'
    if choice not in ('1', '2', '3', '4'):
        raise ValueError('Выберите режим 1, 2, 3 или 4.')
    if choice == '4':
        return
    candidates = []
    for i, t in enumerate(tracks, 1):
        status = state['items'].get(str(i), {}).get('status', 'pending')
        if status == 'added':
            continue
        if choice == '3':
            if status in ('review', 'missing', 'error') or i in overrides:
                candidates.append((i, t))
        elif status in ('pending', 'error'):
            candidates.append((i, t))
    if choice == '1':
        candidates = candidates[:5]
    if not candidates:
        print('Нет треков для выбранного режима.')
        return
    print(f'Будет обработано: {len(candidates)}. Новые плейлисты создаются вами вручную как Private.')
    if input('Начать? Введите ДА: ').strip().casefold() not in ('да', 'yes'):
        return
    from playwright.sync_api import sync_playwright
    try:
        with sync_playwright() as pw:
            context = open_browser(pw)
            page = context.pages[0] if context.pages else context.new_page()
            rate_limit = {'blocked': False}
            def on_response(response):
                host = urlsplit(response.url).hostname or ''
                if response.status == 429 and (host == 'soundcloud.com' or host.endswith('.soundcloud.com')):
                    rate_limit['blocked'] = True
            page.on('response', on_response)
            try:
                page.goto(BASE, wait_until='domcontentloaded', timeout=45000)
                dismiss_cookie(page)
                print('\nВойдите в нужный SoundCloud в открытом Chrome/Edge. Пароль вводите только там.')
                print('Проверьте аккаунт и язык сайта (предпочтительно English US).')
                input('После входа нажмите Enter здесь. ')
                check_page(page)
                for i, track in candidates:
                    if rate_limit['blocked']:
                        raise StopRun('Получен HTTP 429 от SoundCloud. Остановлено; попробуйте позже по правилам сайта.')
                    name = playlist_name(state, i)
                    print(f'[{i}/{len(tracks)}] {track.artist} — {track.title}', flush=True)
                    current = state['items'].get(str(i), {})
                    ranked = current.get('alternatives', [])
                    match = None
                    try:
                        if i in overrides:
                            match = {'url': overrides[i], 'artist': '', 'title': '', 'score': '', 'manual': True}
                            from_search = False
                            search_url = None
                        else:
                            results, search_url = search(page, track)
                            if rate_limit['blocked']:
                                raise StopRun('Получен HTTP 429; ничего не добавляю.')
                            ranked = rank(track, results)
                            match = auto_match(ranked)
                            from_search = True
                        if match is None:
                            state['items'][str(i)] = {'status': 'review' if ranked else 'missing', 'alternatives': ranked[:3], 'note': 'Нужна ручная проверка' if ranked else 'Нет результатов'}
                            print('   Пропущен: нет достаточно надёжного совпадения.' if ranked else '   Не найден.')
                        else:
                            if rate_limit['blocked']:
                                raise StopRun('SoundCloud сообщил лимит запросов; остановлено.')
                            status = add_track(page, match['url'], name, from_search, search_url)
                            state['items'][str(i)] = {'status': 'added', 'match': match, 'alternatives': ranked[:3], 'note': 'Уже был в плейлисте' if status == 'already' else 'Подтверждено интерфейсом'}
                            print(f"   OK: {name} | {match.get('title') or match['url']}")
                    except Exception as exc:
                        state['items'][str(i)] = {'status': 'error', 'match': match, 'alternatives': ranked[:3], 'note': str(exc)[:800]}
                        raise StopRun(str(exc)) from exc
                    finally:
                        atomic_json(folder / 'progress.json', state)
                        report(folder, state, tracks)
                    # No parallel requests, no automated CAPTCHA or rate-limit bypass.
                    time.sleep(3)
                print('\nОбработка завершена. Проверьте библиотеку SoundCloud и report.csv.')
            finally:
                try:
                    context.close()
                except Exception:
                    pass
    finally:
        atomic_json(folder / 'progress.json', state)
        report(folder, state, tracks)
        print(f'\nПрогресс сохранён: {folder}')
        print('Добавлено:', sum(v.get('status') == 'added' for v in state['items'].values()))
        print('Нужно проверить:', sum(v.get('status') in ('review', 'missing', 'error') for v in state['items'].values()))


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        print('\nОстановлено пользователем. Уже подтверждённые операции сохранены.')
    except Exception as error:
        print('\nОСТАНОВЛЕНО:', error)
        print('Никаких защит сайта не обходите. После исправления проблемы можно продолжить тем же файлом.')
        sys.exit(1)
