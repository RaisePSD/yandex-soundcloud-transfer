import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch
import engine
import transfer


class EngineTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.log = []
        self.updates = []
        self.cancel = threading.Event()

    def project(self):
        source = engine.source_from_text('\n'.join(f'Artist {i} — Song {i}' for i in range(1, 8)), self.root)
        return engine.load_project(source, self.root)

    def test_links(self):
        self.assertEqual(engine.clean_public_link('https://music.yandex.ru/users/a/playlists/3?utm_source=x'), 'https://music.yandex.ru/users/a/playlists/3')
        for link in ['https://music.yandex.ru.bad.test/playlists/1', 'https://user@music.yandex.ru/playlists/1', 'http://music.yandex.ru/playlists/1', 'https://music.yandex.ru/artist/1']:
            with self.assertRaises(ValueError):
                engine.clean_public_link(link)

    def test_text_persist_and_resume(self):
        p = self.project()
        self.assertEqual(p.counts(), {'total':7,'added':0,'review':0,'pending':7})
        p.state['items']['1'] = {'status':'added'}
        p.state['items']['2'] = {'status':'review'}
        engine.save(p, self.log.append)
        q = self.project()
        self.assertEqual(p.folder,q.folder)
        self.assertEqual(q.counts(), {'total':7,'added':1,'review':1,'pending':5})
        self.assertEqual([i for i,_ in engine.choose_candidates(q,'test',{})], [3,4,5,6,7])
        self.assertEqual([i for i,_ in engine.choose_candidates(q,'retry',{})], [2])
        self.assertTrue((q.folder/'report.csv').is_file())

    def test_invalid_source(self):
        with self.assertRaises(ValueError):
            engine.load_project(engine.source_from_text('not a song',self.root), self.root)

    def test_cancel(self):
        self.cancel.set()
        with self.assertRaises(transfer.StopRun):
            engine.stop_check(self.cancel)

    def fake_search(self, page, track):
        i = track.title.split()[-1]
        return ([{'artist': track.artist, 'title': track.title, 'url':f'https://soundcloud.com/artist-{i}/song-{i}'}], 'https://soundcloud.com/search/sounds')

    def test_run_failure_and_recovery(self):
        p = self.project()
        ctx = MagicMock()
        with patch('playwright.sync_api.sync_playwright'), patch.object(transfer,'open_browser',return_value=ctx), patch('browser_runtime.navigate_soundcloud'), patch.object(transfer,'check_page'), patch.object(transfer,'dismiss_cookie'), patch.object(transfer,'search',side_effect=self.fake_search), patch.object(transfer,'add_track',side_effect=['added', RuntimeError('browser closed')]), patch.object(self.cancel,'wait',return_value=False):
            with self.assertRaisesRegex(RuntimeError,'browser closed'):
                engine.run_transfer(p,'test',self.cancel,self.log.append,lambda *v:self.updates.append(v),lambda:True,lambda name:True)
        q = self.project()
        self.assertEqual(q.state['items']['1']['status'],'added')
        self.assertEqual(q.state['items']['2']['status'],'error')
        self.assertTrue(ctx.close.called)
        self.assertEqual([i for i,_ in engine.choose_candidates(q,'all',{})],[2,3,4,5,6,7])
        with patch('playwright.sync_api.sync_playwright'), patch.object(transfer,'open_browser',return_value=ctx), patch('browser_runtime.navigate_soundcloud'), patch.object(transfer,'check_page'), patch.object(transfer,'dismiss_cookie'), patch.object(transfer,'search',side_effect=self.fake_search), patch.object(transfer,'add_track',return_value='already') as add, patch.object(self.cancel,'wait',return_value=False):
            engine.run_transfer(q,'all',self.cancel,self.log.append,lambda *v:self.updates.append(v),lambda:True,lambda name:True)
        self.assertEqual(add.call_count,6)
        self.assertEqual(self.project().counts()['added'],7)

    def test_no_login_no_changes(self):
        p = self.project()
        ctx = MagicMock()
        with patch('playwright.sync_api.sync_playwright'), patch.object(transfer,'open_browser',return_value=ctx), patch('browser_runtime.navigate_soundcloud'), patch.object(transfer,'dismiss_cookie'), patch.object(transfer,'add_track') as add:
            with self.assertRaises(transfer.StopRun):
                engine.run_transfer(p,'all',self.cancel,self.log.append,lambda *v:None,lambda:False,lambda name:True)
        self.assertFalse(add.called)
        self.assertEqual(self.project().counts()['added'],0)


if __name__ == '__main__':
    unittest.main()
