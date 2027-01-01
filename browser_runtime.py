"""Normal installed Chromium browser + local-only automation profile and diagnostics."""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

from transfer import StopRun

ROOT = Path(__file__).resolve().parent
MODES = ('chrome', 'msedge', 'playwright')


def find_browser(channel):
    exe = 'chrome.exe' if channel == 'chrome' else 'msedge.exe'
    suffix = Path('Google/Chrome/Application') if channel == 'chrome' else Path('Microsoft/Edge/Application')
    paths = []
    if os.name == 'nt':
        import winreg
        for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
            for view in (0, winreg.KEY_WOW64_32KEY, winreg.KEY_WOW64_64KEY):
                try:
                    with winreg.OpenKey(hive, rf'SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe}', 0, winreg.KEY_READ | view) as key:
                        value, _ = winreg.QueryValueEx(key, None)
                        paths.append(Path(os.path.expandvars(value.strip('"'))))
                except OSError:
                    pass
        for var in ('LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432'):
            if os.environ.get(var):
                paths.append(Path(os.environ[var]) / suffix / exe)
    else:
        for name in (('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser') if channel == 'chrome' else ('microsoft-edge', 'microsoft-edge-stable')):
            value = shutil.which(name)
            if value:
                paths.append(Path(value))
        if channel == 'chrome':
            paths.append(Path('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
        else:
            paths.append(Path('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'))
    for path in paths:
        if path.is_file():
            return path
    raise StopRun('Браузер не найден. Выберите другой браузер в приложении или установите его.')


class NativeSession:
    """Owns exactly the process and profile opened by this application."""
    def __init__(self, browser, context, process):
        self.browser, self.context, self.process = browser, context, process

    @property
    def pages(self):
        return self.context.pages

    def new_page(self):
        return self.context.new_page()

    def close(self):
        try:
            if self.process.poll() is None and self.browser.is_connected():
                # This is our private, newly launched browser, not the user's ordinary session.
                self.browser.new_browser_cdp_session().send('Browser.close')
        except Exception:
            pass
        finally:
            try:
                self.browser.close()
            except Exception:
                pass
            stop_process(self.process)


def stop_process(process):
    try:
        process.wait(timeout=7)
    except subprocess.TimeoutExpired:
        # Only the process created by this invocation.
        try:
            process.terminate()
            process.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            pass


def read_endpoint(path, previous):
    try:
        stat = path.stat()
        if previous is not None and stat.st_mtime_ns == previous:
            return None
        lines = path.read_text(encoding='ascii').splitlines()
        port = int(lines[0])
        if 1024 <= port <= 65535 and len(lines) >= 2 and lines[1].startswith('/devtools/browser/'):
            return f'http://127.0.0.1:{port}'
    except (OSError, ValueError, IndexError, UnicodeError):
        pass
    return None


def open_browser(pw, channel, cancel, log):
    if channel not in MODES:
        raise ValueError('Неизвестный режим браузера.')
    if channel == 'playwright':
        # Kept for comparison and for the existing 2.0 login profile.
        from transfer import open_browser as old_launch
        log('Открываю браузер в режиме совместимости версии 2.0.')
        return old_launch(pw)
    executable = find_browser(channel)
    profile = ROOT / ('browser_profile_native_' + channel)
    profile.mkdir(parents=True, exist_ok=True)
    endpoint_file = profile / 'DevToolsActivePort'
    try:
        old_stamp = endpoint_file.stat().st_mtime_ns
    except FileNotFoundError:
        old_stamp = None
    log(f'Обычный {"Chrome" if channel == "chrome" else "Edge"}: отдельный профиль приложения.')
    # Standard installed browser defaults; no stealth, proxy changes, browser security
    # changes, extension disabling, or inspection of the user's normal browser data.
    process = subprocess.Popen([str(executable), '--user-data-dir=' + str(profile),
                                '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
                                '--no-first-run', '--no-default-browser-check', 'about:blank'],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    browser = None
    try:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            if cancel.is_set():
                raise StopRun('Запуск отменён.')
            if process.poll() is not None:
                raise StopRun('Браузер закрылся при запуске. Закройте только старое окно приложения и повторите, или выберите Edge.')
            endpoint = read_endpoint(endpoint_file, old_stamp)
            if endpoint:
                browser = pw.chromium.connect_over_cdp(endpoint, timeout=10000)
                if not browser.contexts:
                    raise StopRun('Не удалось подключиться к созданному профилю браузера.')
                return NativeSession(browser, browser.contexts[0], process)
            cancel.wait(.25)
        raise StopRun('Браузер не открыл локальный канал за 30 секунд. Проверьте, не остался ли старый процесс, или выберите другой режим.')
    except Exception:
        if browser is not None:
            try:
                browser.new_browser_cdp_session().send('Browser.close')
            except Exception:
                pass
        stop_process(process)
        raise


def safe_host(raw):
    try:
        u = urlsplit(raw)
        return u.hostname or '(локальный ресурс)'
    except ValueError:
        return '(неизвестный ресурс)'


class Diagnostics:
    def __init__(self, page, log):
        self.page, self.log = page, log
        self.seen = set()
        self.count = 0

        def failed(req):
            try:
                reason = re.search(r'(?:net::)?ERR_[A-Z0-9_]+', str(req.failure))
                self.record(f'Сетевой сбой: {safe_host(req.url)} / {req.resource_type} / {reason.group(0) if reason else "request failed"}')
            except Exception:
                pass

        def response(res):
            try:
                if res.status >= 400 and res.request.resource_type in ('document', 'script', 'stylesheet', 'fetch', 'xhr'):
                    self.record(f'HTTP {res.status}: {safe_host(res.url)} / {res.request.resource_type}')
            except Exception:
                pass

        def page_error(error):
            kind = re.search(r'\b(TypeError|ReferenceError|SyntaxError|RangeError|SecurityError|NetworkError)\b', str(error))
            self.record('Ошибка JavaScript: ' + (kind.group(1) if kind else 'runtime error'))

        page.on('requestfailed', failed)
        page.on('response', response)
        page.on('pageerror', page_error)

    def record(self, message):
        # Do not log request query strings, cookies, headers or access tokens.
        if message not in self.seen:
            self.seen.add(message)
            self.count += 1
            if self.count <= 45:
                self.log(message)


READY = ('header input', '.header__search', '.header__navMenu',
         'a[href="/discover"]', 'a[href="/stream"]', 'a[href="/you/library"]',
         'button:has-text("Sign in")', 'button:has-text("Войти")',
         'button:has-text("Create account")', 'a:has-text("Create account")')


def is_site_ready(page):
    try:
        if urlsplit(page.url).hostname not in ('soundcloud.com','www.soundcloud.com'):
            return False
        return any(page.locator(selector).first.is_visible() for selector in READY)
    except Exception:
        return False


def wait_ready(page, cancel, timeout=35):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if cancel.is_set():
            raise StopRun('Проверка отменена.')
        if page.is_closed():
            raise StopRun('Окно браузера было закрыто.')
        try:
            body = page.locator('body').inner_text(timeout=1000)[:12000]
        except Exception:
            body = ''
        if re.search(r'(?im)^\s*(verify you are human|access denied|too many requests|please verify that you are human|доступ запрещён|слишком много запросов)\b', body):
            raise StopRun('Сайт показывает проверку или ограничение доступа. Перенос остановлен.')
        if is_site_ready(page):
            return True
        page.wait_for_timeout(500)
    return False


def navigate_soundcloud(page, cancel, log, *, retry_callback=None):
    """Wait for actual site controls, not just title/HTML, and do not misread blank pages."""
    log('Проверяю загрузку интерфейса SoundCloud…')
    try:
        result = page.goto('https://soundcloud.com/', wait_until='domcontentloaded', timeout=40000)
        if result is not None:
            log(f'Главная страница: HTTP {result.status}.')
            if result.status in (403, 429):
                raise StopRun(f'SoundCloud вернул HTTP {result.status}. Не продолжаю при ограничении доступа.')
    except StopRun:
        raise
    except Exception:
        log('Навигация не завершилась. Проверяю, появился ли интерфейс.')
    if wait_ready(page, cancel):
        log('SoundCloud: видимые элементы интерфейса загрузились.')
        return
    log('SoundCloud: пустая страница / интерфейс не обнаружен за 35 секунд.')
    if retry_callback and retry_callback():
        if wait_ready(page, cancel, 20):
            log('Интерфейс появился после ручной проверки.')
            return
    raise StopRun('Интерфейс SoundCloud не загрузился. В журнале выше могут быть HTTP/сетевые ошибки. Попробуйте выбрать другой браузер или пришлите скриншот журнала.')
