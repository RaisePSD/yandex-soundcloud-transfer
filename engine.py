"""GUI-independent workflows. Playlist metadata only; no audio downloading."""
from __future__ import annotations

import hashlib
import re
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit
from threading import Event

import transfer as sc
import browser_runtime as br

ROOT = Path(__file__).resolve().parent
EXPORT = 'https://ymusicexport.com/ru'
YANDEX_HOSTS = {'music.yandex.ru', 'music.yandex.com', 'music.yandex.kz', 'music.yandex.by', 'music.yandex.uz'}
MAX_BYTES = 5 * 1024 * 1024


@dataclass
class Project:
    source: Path
    folder: Path
    tracks: list[sc.Track]
    bad: list[str]
    state: dict

    def counts(self):
        statuses = [v.get('status') for v in self.state['items'].values()]
        added = statuses.count('added')
        review = sum(statuses.count(x) for x in ('review', 'missing', 'error'))
        return {'total': len(self.tracks), 'added': added, 'review': review, 'pending': max(0, len(self.tracks) - added - review)}


def clean_public_link(raw: str) -> str:
    raw = raw.strip()
    u = urlsplit(raw)
    if u.scheme != 'https' or u.hostname not in YANDEX_HOSTS or u.username or u.password or u.port:
        raise ValueError('Нужна публичная HTTPS-ссылка из Яндекс Музыки (music.yandex.ru/playlists/…).')
    if not re.search(r'/(?:playlists?|album)(?:/|$)', u.path, re.I):
        raise ValueError('Откройте нужный плейлист в Яндекс Музыке и скопируйте ссылку через «Поделиться».')
    # Tracking params are not required for ordinary public playlists. Avoid sending any extra data.
    return urlunsplit(('https', u.hostname, u.path, '', ''))


def source_from_text(text: str, base: Path = ROOT) -> Path:
    # The canonical metadata form allows repeated exports of the same text to resume the same run.
    text = text.strip().replace('\r\n', '\n').replace('\r', '\n')
    if not text:
        raise ValueError('Вставьте список «Исполнитель — Название» или выберите TXT/CSV.')
    raw = (text + '\n').encode('utf-8')
    if len(raw) > MAX_BYTES:
        raise ValueError('Слишком большой текстовый список (максимум 5 МБ).')
    folder = base / 'imports'
    folder.mkdir(parents=True, exist_ok=True)
    path = folder / (hashlib.sha256(raw).hexdigest()[:16] + '.txt')
    path.write_bytes(raw)
    return path


def load_project(path: Path, base: Path = ROOT) -> Project:
    path = Path(path).expanduser().resolve()
    if not path.is_file() or path.suffix.casefold() not in ('.txt', '.csv'):
        raise ValueError('Выберите существующий TXT или CSV со списком песен.')
    if path.stat().st_size > MAX_BYTES:
        raise ValueError('Размер списка больше 5 МБ.')
    tracks, bad = sc.read_tracks(path)
    if not tracks:
        raise ValueError('Не удалось прочитать ни одной строки. Нужен формат «Исполнитель — Название», одна песня на строку.')
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    folder = base / 'runs' / digest[:12]
    folder.mkdir(parents=True, exist_ok=True)
    state = sc.load_state(folder, digest, tracks)
    if bad:
        (folder / 'unparsed.txt').write_text('\n'.join(bad), encoding='utf-8')
    if not (folder / 'overrides.csv').exists():
        (folder / 'overrides.csv').write_text('number;url\n', encoding='utf-8-sig')
    return Project(path, folder, tracks, bad, state)


def choose_candidates(project: Project, mode: str, overrides: dict):
    result = []
    for i, t in enumerate(project.tracks, 1):
        status = project.state['items'].get(str(i), {}).get('status', 'pending')
        if status == 'added':
            continue
        if mode == 'retry':
            if status in ('review', 'missing', 'error') or i in overrides:
                result.append((i, t))
        elif status in ('pending', 'error'):
            result.append((i, t))
    return result[:5] if mode == 'test' else result


def save(project: Project, log):
    sc.atomic_json(project.folder / 'progress.json', project.state)
    try:
        sc.report(project.folder, project.state, project.tracks)
    except (PermissionError, OSError) as exc:
        log('Прогресс сохранён, но CSV-отчёт занят другим приложением. Закройте Excel: ' + str(exc))


def stop_check(cancel: Event):
    if cancel.is_set():
        raise sc.StopRun('Остановлено пользователем. Подтверждённый прогресс сохранён.')


def list_from_visible_result(page):
    """Only a visible multiline text result, never scrape application state or APIs."""
    candidates = []
    for locator in [page.locator('textarea'), page.locator('pre'), page.locator('[contenteditable=true]')]:
        for item in locator.all()[:12]:
            if not item.is_visible():
                continue
            try:
                tag = item.evaluate('(el) => el.tagName.toLowerCase()')
                value = item.input_value(timeout=1000) if tag == 'textarea' else item.inner_text(timeout=1000)
            except Exception:
                continue
            if not value or len(value.encode('utf-8')) > MAX_BYTES:
                continue
            lines = [x for x in value.splitlines() if x.strip()]
            matches = [sc.parse_line(x) for x in lines]
            count = sum(x is not None for x in matches)
            if count and count / max(1, len(lines)) >= .80:
                candidates.append((count, value))
    return max(candidates, default=(0, ''))[1]


def export_public_link(raw: str, cancel: Event, log, base: Path = ROOT, browser_mode="playwright") -> Path:
    link = clean_public_link(raw)
    from playwright.sync_api import sync_playwright
    log('Открываю публичный экспорт списка на YMusicExport…')
    with sync_playwright() as pw:
        context = br.open_browser(pw, browser_mode, cancel, log)
        try:
            page = context.pages[0] if context.pages else context.new_page()
            br.Diagnostics(page, log)
            response = page.goto(EXPORT, wait_until='domcontentloaded', timeout=45000)
            if response and response.status >= 400:
                raise sc.StopRun(f'Сайт экспорта ответил HTTP {response.status}. Используйте TXT или вставьте список вручную.')
            page.get_by_role('button', name=re.compile(r'Получить список|Get the list', re.I)).first.wait_for(state='visible', timeout=15000)
            field = sc.first_visible_matching(page, [page.get_by_placeholder(re.compile(r'ссылк|link', re.I)), page.locator('input[type=url]')])
            if field is None:
                raise sc.StopRun('Не найдено поле публичной ссылки на сайте экспорта. Можно нажать «Открыть файл» или вставить список.')
            field.fill(link, timeout=8000)
            stop_check(cancel)
            page.get_by_role('button', name=re.compile(r'Получить список|Get the list', re.I)).first.click(timeout=8000)
            log('Сайт получил ссылку. Жду список…')
            deadline = time.monotonic() + 180
            download_attempted = False
            while time.monotonic() < deadline:
                stop_check(cancel)
                if urlsplit(page.url).hostname not in ('ymusicexport.com', 'www.ymusicexport.com'):
                    raise sc.StopRun('Сайт открыл другую страницу. Не продолжаю вход или подключение аккаунтов.')
                visible_text = list_from_visible_result(page)
                if visible_text:
                    return source_from_text(visible_text, base)
                body = page.locator('body').inner_text(timeout=5000)[:12000]
                if re.search(r'(?im)^\s*(?:Verify you are human|Access denied|Too many requests|Доступ запрещён|Слишком много запросов)', body):
                    raise sc.StopRun('Сайт ограничил доступ. Не обхожу проверку; вставьте список вручную позже.')
                if not download_attempted:
                    dl = sc.first_visible_matching(page, [
                        page.get_by_role('button', name=re.compile(r'^(?:Скачать|Download)(?:\s+(?:список|файл|TXT|\.txt|list|text|file))*$', re.I)),
                        page.get_by_role('link', name=re.compile(r'^(?:Скачать|Download)(?:\s+(?:список|файл|TXT|\.txt|list|text|file))*$', re.I)),
                        page.locator('a[download$=".txt"]'),
                    ])
                    if dl is not None:
                        download_attempted = True
                        try:
                            with page.expect_download(timeout=12000) as event:
                                dl.click(timeout=7000)
                            download = event.value
                            suffix = Path(download.suggested_filename).suffix.casefold()
                            if suffix not in ('.txt', '.csv'):
                                raise sc.StopRun('Сайт предложил не текстовый файл. Не скачиваю его.')
                            # This file is a metadata list only.
                            temp = base / 'imports' / ('export_download' + suffix)
                            temp.parent.mkdir(parents=True, exist_ok=True)
                            download.save_as(str(temp))
                            if temp.stat().st_size > MAX_BYTES:
                                raise ValueError('Экспортированный список слишком большой.')
                            tracks, bad = sc.read_tracks(temp)
                            if not tracks:
                                raise ValueError('Экспорт не содержит строк с песнями.')
                            final = temp.parent / (hashlib.sha256(temp.read_bytes()).hexdigest()[:16] + suffix)
                            temp.replace(final)
                            return final
                        except sc.StopRun:
                            raise
                        except Exception as e:
                            log('Автоматическое сохранение не удалось: ' + str(e).splitlines()[0])
                page.wait_for_timeout(900)
            raise sc.StopRun('Список не появился за 3 минуты. Проверьте публичность ссылки; можно экспортировать TXT вручную или вставить текст в приложение.')
        finally:
            try:
                context.close()
            except Exception:
                pass


def run_transfer(project: Project, mode: str, cancel: Event, log, update, prompt_login, prompt_playlist, browser_mode="playwright", prompt_retry=None):
    if mode not in ('test', 'all', 'retry'):
        raise ValueError('Неизвестный режим переноса.')
    overrides = sc.load_overrides(project.folder)
    candidates = choose_candidates(project, mode, overrides)
    save(project, log)
    if not candidates:
        log('Нет песен для выбранного режима. Все уже обработаны или нужен режим «Повторить пропуски».')
        return
    log(f'Подготовлено к обработке: {len(candidates)}. Плейлисты создаются приватными.')
    update(project.counts(), 0, len(candidates))
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        context = br.open_browser(pw, browser_mode, cancel, log)
        try:
            page = context.pages[0] if context.pages else context.new_page()
            blocked = {'value': False}
            def on_response(response):
                host = urlsplit(response.url).hostname or ''
                if response.status == 429 and (host == 'soundcloud.com' or host.endswith('.soundcloud.com')):
                    blocked['value'] = True
            page.on('response', on_response)
            br.Diagnostics(page, log)
            br.navigate_soundcloud(page, cancel, log, retry_callback=prompt_retry)
            sc.dismiss_cookie(page)
            if not prompt_login():
                raise sc.StopRun('Вход отменён. Ничего не изменено.')
            stop_check(cancel)
            # In case the user signed in through a popup, re-open the normal website.
            br.navigate_soundcloud(page, cancel, log, retry_callback=prompt_retry)
            sc.check_page(page)
            finished = 0
            for i, track in candidates:
                stop_check(cancel)
                if blocked['value']:
                    raise sc.StopRun('SoundCloud ограничил запросы (HTTP 429). Остановлено; попробуйте позже по правилам сайта.')
                log(f'[{i}/{len(project.tracks)}] {track.artist} — {track.title}')
                previous = project.state['items'].get(str(i), {})
                ranked = previous.get('alternatives', [])
                match = None
                try:
                    if i in overrides:
                        match = {'url': overrides[i], 'artist': '', 'title': '', 'score': '', 'manual': True}
                        from_search, search_url = False, None
                    else:
                        results, search_url = sc.search(page, track)
                        ranked = sc.rank(track, results)
                        match = sc.auto_match(ranked)
                        from_search = True
                    stop_check(cancel)
                    if blocked['value']:
                        raise sc.StopRun('Получен HTTP 429; ничего не добавляю.')
                    if match is None:
                        status = 'review' if ranked else 'missing'
                        project.state['items'][str(i)] = {'status': status, 'alternatives': ranked[:3], 'note': 'Нужна проверка' if ranked else 'Нет результатов'}
                        log('  — Сомнительное совпадение, пропущено.' if ranked else '  — Не найдено.')
                    else:
                        name = sc.playlist_name(project.state, i)
                        answer = sc.add_track(page, match['url'], name, from_search, search_url, create_prompt=prompt_playlist)
                        project.state['items'][str(i)] = {'status': 'added', 'match': match, 'alternatives': ranked[:3], 'note': 'Уже был в плейлисте' if answer == 'already' else 'Подтверждено интерфейсом'}
                        log(f'  ✓ {name} | {match.get("title") or "подтверждено"}')
                except Exception as exc:
                    project.state['items'][str(i)] = {'status': 'error', 'match': match, 'alternatives': ranked[:3], 'note': str(exc)[:800]}
                    raise
                finally:
                    save(project, log)
                    finished += 1
                    update(project.counts(), finished, len(candidates))
                if cancel.wait(3.0):
                    stop_check(cancel)
            log('Партия обработана. Проверьте фактический результат в библиотеке SoundCloud.')
        finally:
            save(project, log)
            try:
                context.close()
            except Exception:
                pass



def check_browser(browser_mode, cancel, log, prompt_retry, prompt_view):
    """Read-only check; does not need a source list or modify playlists."""
    from playwright.sync_api import sync_playwright
    with sync_playwright() as pw:
        context = br.open_browser(pw, browser_mode, cancel, log)
        try:
            page = context.pages[0] if context.pages else context.new_page()
            br.Diagnostics(page, log)
            br.navigate_soundcloud(page, cancel, log, retry_callback=prompt_retry)
            log('Проверка загрузки пройдена. Никаких песен или плейлистов не изменено.')
            prompt_view()
        finally:
            try:
                context.close()
            except Exception:
                pass
