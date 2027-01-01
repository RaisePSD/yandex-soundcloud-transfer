"""Windows GUI for transferring playlist references, not audio."""
from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import traceback
import webbrowser
from datetime import datetime
from pathlib import Path
import tkinter as tk
from tkinter import ttk, filedialog, messagebox, scrolledtext

import engine
import transfer

ROOT = engine.ROOT
LOG = ROOT / 'app.log'
LAST = ROOT / 'last_source.json'


def append_log(text):
    try:
        with LOG.open('a', encoding='utf-8') as f:
            f.write(f'[{datetime.now():%Y-%m-%d %H:%M:%S}] {text}\n')
    except OSError:
        pass


def open_folder(path):
    if sys.platform == 'win32':
        os.startfile(str(path))
    elif sys.platform == 'darwin':
        subprocess.Popen(['open', str(path)])
    else:
        subprocess.Popen(['xdg-open', str(path)])


class App:
    def __init__(self, root):
        self.root = root
        self.project = None
        self.busy = False
        self.closing = False
        self.events = queue.Queue()
        self.cancel = threading.Event()
        root.title('Яндекс → SoundCloud • 3.0')
        root.geometry('890x750')
        root.minsize(760, 630)
        root.protocol('WM_DELETE_WINDOW', self.close)
        root.report_callback_exception = self.ui_exception
        root.configure(background='#f3f4f6')
        style = ttk.Style(root)
        style.theme_use('clam')
        style.configure('TFrame', background='#f3f4f6')
        style.configure('TLabel', background='#f3f4f6', foreground='#20232a', font=('Segoe UI', 10))
        style.configure('Title.TLabel', font=('Segoe UI', 23, 'bold'))
        style.configure('Number.TLabel', font=('Segoe UI', 20, 'bold'))
        style.configure('TButton', font=('Segoe UI', 10), padding=(10, 7))
        style.configure('Primary.TButton', background='#ff6a1a', foreground='white', font=('Segoe UI', 10, 'bold'))
        style.map('Primary.TButton', background=[('disabled', '#c4c6ca'), ('active', '#e7560d')])
        style.configure('Horizontal.TProgressbar', background='#ff6a1a', troughcolor='#e0e3e7')
        frame = ttk.Frame(root, padding=18)
        frame.pack(fill='both', expand=True)
        ttk.Label(frame, text='Яндекс → SoundCloud', style='Title.TLabel').pack(anchor='w')
        ttk.Label(frame, text='Бесплатный перенос списка песен • без скачивания музыки').pack(anchor='w', pady=(0, 15))
        browserbar = ttk.Frame(frame)
        browserbar.pack(fill='x', pady=(0, 12))
        ttk.Label(browserbar, text='Браузер:').pack(side='left')
        self.browser_choice = tk.StringVar(value='Обычный Chrome')
        self.browser_modes = {'Обычный Chrome': 'chrome', 'Обычный Edge': 'msedge', 'Совместимость 2.0': 'playwright'}
        self.browser_select = ttk.Combobox(browserbar, textvariable=self.browser_choice,
            values=list(self.browser_modes), state='readonly', width=23)
        self.browser_select.pack(side='left', padx=8)
        self.browser_check = ttk.Button(browserbar, text='Проверить SoundCloud', command=self.check_site)
        self.browser_check.pack(side='left')
        ttk.Label(frame, text='1. Загрузить список треков').pack(anchor='w')
        linkrow = ttk.Frame(frame)
        linkrow.pack(fill='x', pady=(5, 6))
        self.link = tk.StringVar()
        self.entry = ttk.Entry(linkrow, textvariable=self.link, font=('Segoe UI', 11))
        self.entry.pack(side='left', fill='x', expand=True, ipady=5)
        self.entry.bind('<Return>', lambda e: self.import_link())
        self.link_btn = ttk.Button(linkrow, text='По ссылке', command=self.import_link, style='Primary.TButton')
        self.link_btn.pack(side='left', padx=(6, 0))
        filebar = ttk.Frame(frame)
        filebar.pack(fill='x')
        self.file_btn = ttk.Button(filebar, text='Открыть TXT / CSV', command=self.select_file)
        self.file_btn.pack(side='left')
        self.paste_btn = ttk.Button(filebar, text='Вставить список', command=self.paste)
        self.paste_btn.pack(side='left', padx=6)
        self.export_btn = ttk.Button(filebar, text='Экспорт вручную', command=lambda: webbrowser.open(engine.EXPORT))
        self.export_btn.pack(side='left')
        self.source = tk.StringVar(value='Вставьте публичную ссылку или выберите сохранённый список.')
        ttk.Label(frame, textvariable=self.source, wraplength=760).pack(anchor='w', pady=(9, 12))
        scores = ttk.Frame(frame)
        scores.pack(fill='x', pady=(0, 11))
        self.numbers = {}
        for idx, (key, label) in enumerate([('total', 'Всего'), ('added', 'Добавлено'), ('review', 'Проверить'), ('pending', 'Осталось')]):
            scores.columnconfigure(idx, weight=1)
            c = ttk.Frame(scores)
            c.grid(row=0, column=idx, sticky='w', padx=(0, 10))
            ttk.Label(c, text=label).pack(anchor='w')
            self.numbers[key] = tk.StringVar(value='0')
            ttk.Label(c, textvariable=self.numbers[key], style='Number.TLabel').pack(anchor='w')
        ttk.Label(frame, text='2. Перенести в SoundCloud').pack(anchor='w')
        actions = ttk.Frame(frame)
        actions.pack(fill='x', pady=(5, 8))
        self.test_btn = ttk.Button(actions, text='Тест: 5 треков', command=lambda: self.start_transfer('test'))
        self.test_btn.pack(side='left')
        self.all_btn = ttk.Button(actions, text='Перенести всё / продолжить', command=lambda: self.start_transfer('all'), style='Primary.TButton')
        self.all_btn.pack(side='left', padx=6)
        self.retry_btn = ttk.Button(actions, text='Повторить пропуски', command=lambda: self.start_transfer('retry'))
        self.retry_btn.pack(side='left')
        self.stop_btn = ttk.Button(actions, text='Стоп', command=self.stop)
        self.stop_btn.pack(side='right')
        self.status = tk.StringVar(value='Готово к загрузке списка')
        ttk.Label(frame, textvariable=self.status, wraplength=760).pack(anchor='w')
        self.progress = ttk.Progressbar(frame, mode='determinate', maximum=1)
        self.progress.pack(fill='x', pady=(6, 9))
        ttk.Label(frame, text='Журнал действий').pack(anchor='w')
        self.console = scrolledtext.ScrolledText(frame, wrap='word', height=9, font=('Consolas', 10), bg='#20242b', fg='#e7e9ef', padx=9, pady=9, relief='flat', state='disabled')
        self.console.pack(fill='both', expand=True, pady=(4, 8))
        footer = ttk.Frame(frame)
        footer.pack(fill='x')
        self.report_btn = ttk.Button(footer, text='Отчёты и прогресс', command=self.reports)
        self.report_btn.pack(side='left')
        ttk.Button(footer, text='Открыть журнал', command=lambda: self.open_log()).pack(side='left', padx=6)
        ttk.Button(footer, text='Плейлисты SoundCloud', command=lambda: webbrowser.open('https://soundcloud.com/you/sets')).pack(side='right')
        root.after(100, self.poll)
        self.log('Версия 3.0. Сначала можно проверить загрузку SoundCloud без переноса.')
        self.refresh()
        # Restore source, not a transfer: no network or account changes on launch.
        if len(sys.argv) > 1:
            root.after(150, lambda: self.load_local(Path(sys.argv[1])))
        elif LAST.exists():
            try:
                path = Path(json.loads(LAST.read_text(encoding='utf-8'))['source'])
                if path.is_file():
                    root.after(150, lambda: self.load_local(path))
            except Exception:
                self.log('Предыдущий список не удалось восстановить. Выберите его заново.')

    def log(self, text):
        text = str(text)
        append_log(text)
        self.console.configure(state='normal')
        self.console.insert('end', f'{datetime.now():%H:%M:%S}  {text}\n')
        # Limit the in-memory display; the disk log is complete.
        end_line = int(self.console.index('end-1c').split('.')[0])
        if end_line > 2500:
            self.console.delete('1.0', '501.0')
        self.console.see('end')
        self.console.configure(state='disabled')

    def refresh(self):
        for widget in (self.entry, self.link_btn, self.file_btn, self.paste_btn, self.export_btn, self.browser_check):
            widget.configure(state='disabled' if self.busy else 'normal')
        for widget in (self.test_btn, self.all_btn, self.retry_btn):
            widget.configure(state='normal' if self.project and not self.busy else 'disabled')
        self.browser_select.configure(state='disabled' if self.busy else 'readonly')
        self.report_btn.configure(state='normal' if self.project else 'disabled')
        self.stop_btn.configure(state='normal' if self.busy else 'disabled')

    def counts(self, data):
        for key, value in data.items():
            self.numbers[key].set(str(value))

    def set_project(self, project):
        self.project = project
        self.counts(project.counts())
        self.progress.configure(value=0, maximum=1)
        self.source.set(f'{project.source.name} • {len(project.tracks)} уникальных треков' +
                        (f' • строк не распознано: {len(project.bad)}' if project.bad else ''))
        self.log(f'Загружено: {len(project.tracks)}. Уже добавлено: {project.counts()["added"]}.')
        if project.bad:
            self.log('Строки, которые не удалось распознать, записаны в unparsed.txt.')
        for track in project.tracks[:3]:
            self.log(f'  {track.artist} — {track.title}')
        try:
            transfer.atomic_json(LAST, {'source': str(project.source)})
        except OSError as exc:
            self.log(f'Не удалось запомнить путь к списку: {exc}')
        self.status.set('Список готов. Сначала можно проверить 5 треков.')
        self.refresh()

    def start_worker(self, status, work):
        if self.busy:
            return
        self.busy = True
        self.cancel = threading.Event()
        self.status.set(status)
        self.progress.configure(value=0, maximum=1)
        self.refresh()

        def run():
            try:
                work()
                self.events.put(('success', None))
            except transfer.StopRun as exc:
                self.events.put(('stopped', str(exc)))
            except Exception as exc:
                append_log(traceback.format_exc())
                self.events.put(('error', str(exc) or type(exc).__name__))
            finally:
                self.events.put(('done', None))
        threading.Thread(target=run, daemon=True).start()

    def worker_log(self, text):
        self.events.put(('log', text))

    def worker_load(self, path):
        p = engine.load_project(Path(path))
        engine.save(p, self.worker_log)
        self.events.put(('project', p))

    def load_local(self, path):
        self.start_worker('Читаю список…', lambda: self.worker_load(path))

    def select_file(self):
        path = filedialog.askopenfilename(parent=self.root, title='Выберите список треков',
                     initialdir=str(Path.home() / 'Downloads') if (Path.home() / 'Downloads').exists() else str(ROOT),
                     filetypes=[('Списки песен', '*.txt *.csv'), ('Текст', '*.txt'), ('CSV', '*.csv'), ('Все файлы', '*.*')])
        if path:
            self.load_local(Path(path))
        else:
            self.log('Выбор файла отменён. Можно выбрать файл снова или вставить ссылку.')

    def paste(self):
        dialog = tk.Toplevel(self.root)
        dialog.title('Вставьте список песен')
        dialog.geometry('620x440')
        dialog.transient(self.root)
        ttk.Label(dialog, text='Одна строка на трек: Исполнитель — Название', padding=10).pack(anchor='w')
        field = scrolledtext.ScrolledText(dialog, wrap='word', font=('Segoe UI', 11))
        field.pack(fill='both', expand=True, padx=10, pady=(0, 10))
        def submit():
            value = field.get('1.0', 'end-1c')
            if not value.strip():
                messagebox.showwarning('Пустой список', 'Вставьте список песен.', parent=dialog)
                return
            dialog.destroy()
            self.start_worker('Читаю вставленный список…', lambda: self.worker_load(engine.source_from_text(value)))
        ttk.Button(dialog, text='Загрузить список', command=submit, style='Primary.TButton').pack(pady=(0, 10))
        dialog.grab_set()
        field.focus_set()

    def import_link(self):
        if self.busy:
            return
        try:
            link = engine.clean_public_link(self.link.get())
        except ValueError as exc:
            messagebox.showwarning('Нужна ссылка', str(exc), parent=self.root)
            return
        browser_mode = self.browser_modes[self.browser_choice.get()]
        self.start_worker('Получаю список по публичной ссылке…',
                          lambda: self.worker_load(engine.export_public_link(link, self.cancel, self.worker_log, browser_mode=browser_mode)))

    def request_prompt(self, kind, value=None):
        answer = {'event': threading.Event(), 'ok': False}
        self.events.put(('prompt', (kind, value, answer)))
        while not answer['event'].wait(.2):
            if self.cancel.is_set():
                return False
        return answer['ok'] and not self.cancel.is_set()

    def start_transfer(self, mode):
        if not self.project or self.busy:
            return
        p = self.project
        browser_mode = self.browser_modes[self.browser_choice.get()]
        self.log('Начинаю ' + {'test': 'тестовый перенос (5 треков)', 'all': 'перенос оставшихся треков', 'retry': 'повторную проверку пропусков'}[mode] + '.')
        self.start_worker('Открываю браузер SoundCloud…', lambda: engine.run_transfer(
            p, mode, self.cancel, self.worker_log,
            lambda counts, done, total: self.events.put(('progress', (counts, done, total))),
            lambda: self.request_prompt('login'),
            lambda name: self.request_prompt('playlist', name),
            browser_mode=browser_mode, prompt_retry=lambda: self.request_prompt('reload')))

    def check_site(self):
        if self.busy:
            return
        browser_mode = self.browser_modes[self.browser_choice.get()]
        self.start_worker('Проверяю загрузку SoundCloud…', lambda: engine.check_browser(
            browser_mode, self.cancel, self.worker_log, lambda: self.request_prompt('reload'),
            lambda: self.request_prompt('view')))

    def stop(self):
        self.cancel.set()
        self.stop_btn.configure(state='disabled')
        self.status.set('Остановка после текущего действия…')
        self.log('Запрошена остановка. Подтверждённый прогресс сохранится.')

    def show_prompt(self, value):
        kind, name, answer = value
        try:
            if self.cancel.is_set():
                return
            if kind == 'login':
                self.status.set('Ожидаю вход в SoundCloud…')
                message = ('В открытом Chrome / Edge войдите в свой аккаунт SoundCloud.\n\n'
                           'Пароль вводите только на soundcloud.com.\n'
                           'После входа вернитесь сюда и нажмите OK.\n'
                           'Если вы уже вошли, просто нажмите OK.')
                answer['ok'] = messagebox.askokcancel('Вход в SoundCloud', message, parent=self.root)
            elif kind == 'reload':
                self.status.set('Ожидаю ручную проверку загрузки…')
                answer['ok'] = messagebox.askokcancel('SoundCloud не загрузился',
                    'В окне браузера закройте всплывающий перевод и нажмите Ctrl+Shift+R.\n'
                    'Подождите, пока появится интерфейс SoundCloud. При необходимости переключитесь на обычное подключение.\n\n'
                    'Нажмите OK для повторной проверки или Отмена, чтобы сохранить журнал и остановиться.',
                    parent=self.root)
            elif kind == 'view':
                self.status.set('Интерфейс SoundCloud загрузился.')
                messagebox.showinfo('Проверка прошла',
                    'Интерфейс SoundCloud появился. Проверьте окно браузера.\n\n'
                    'Нажмите OK, чтобы завершить проверку. Плейлисты не изменялись.',
                    parent=self.root)
                answer['ok'] = True
            else:
                self.status.set('Ожидаю создания плейлиста…')
                self.root.clipboard_clear()
                self.root.clipboard_append(name)
                answer['ok'] = messagebox.askokcancel(
                    'Создайте плейлист один раз',
                    f'В браузере нажмите Create playlist (Создать плейлист).\n\nНазвание: {name}\n'
                    'Оно скопировано в буфер — вставьте Ctrl+V.\n'
                    'Выберите Private (Приватный) и сохраните.\n\n'
                    'Затем вернитесь сюда и нажмите OK. Если такой плейлист уже существует, не создавайте дубликат.',
                    parent=self.root)
            if answer['ok']:
                self.status.set('Продолжаю обработку…')
        finally:
            answer['event'].set()

    def poll(self):
        try:
            for _ in range(100):
                try:
                    kind, value = self.events.get_nowait()
                except queue.Empty:
                    break
                if kind == 'log':
                    self.log(value)
                elif kind == 'project':
                    self.set_project(value)
                elif kind == 'progress':
                    counts, done, total = value
                    self.counts(counts)
                    self.progress.configure(maximum=max(1, total), value=done)
                    self.status.set(f'Обработано в текущей партии: {done} / {total}')
                elif kind == 'prompt':
                    self.show_prompt(value)
                elif kind == 'stopped':
                    self.log('Остановлено: ' + value)
                    self.status.set('Остановлено. Можно продолжить.')
                elif kind == 'error':
                    self.log('Ошибка: ' + value)
                    self.status.set('Ошибка. Окно не закрывается; проверьте журнал.')
                    if not self.closing:
                        messagebox.showerror('Операция остановлена', value[:900] + '\n\nПодробности: app.log. Можно попробовать снова.', parent=self.root)
                elif kind == 'success':
                    self.status.set('Готово. Проверьте результат или продолжите перенос.')
                elif kind == 'done':
                    self.busy = False
                    if self.project:
                        self.counts(self.project.counts())
                    self.refresh()
                    if self.closing:
                        self.root.destroy()
                        return
        finally:
            if not self.closing or self.busy:
                self.root.after(100, self.poll)

    def reports(self):
        if self.project:
            open_folder(self.project.folder)

    def open_log(self):
        if sys.platform == 'win32':
            os.startfile(str(LOG))
        else:
            open_folder(ROOT)

    def close(self):
        if self.busy:
            if messagebox.askyesno('Остановить?', 'Остановить перенос, сохранить прогресс и закрыть окно?', parent=self.root):
                self.closing = True
                self.stop()
            return
        self.root.destroy()

    def ui_exception(self, exc_type, exc, tb):
        append_log(''.join(traceback.format_exception(exc_type, exc, tb)))
        messagebox.showerror('Ошибка приложения', f'{exc}\n\nПодробности в app.log. Приложение остаётся открытым.', parent=self.root)


def main():
    root = tk.Tk()
    App(root)
    root.mainloop()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        append_log(traceback.format_exc())
        raise
