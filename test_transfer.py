import json
import tempfile
import unittest
from pathlib import Path
from transfer import (Track, parse_line, norm, assess, rank, auto_match, read_tracks,
                      load_state, atomic_json, report, playlist_name, is_track_url,
                      exact_playlist_row, playlist_button, is_added, CARD, TITLE, ARTIST)

class TransferTests(unittest.TestCase):
    def test_txt(self):
        self.assertEqual(parse_line('12. Исполнитель — Песня (03:04)'), Track('Исполнитель', 'Песня'))
        self.assertEqual(parse_line('Artist - Title - Extra'), Track('Artist', 'Title - Extra'))
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'tracks.txt'; p.write_text('Робот — Синий лес\nРобот — Синий лес\n# skip\ninvalid\n', encoding='utf-8-sig')
            tracks, bad = read_tracks(p)
            self.assertEqual(tracks, [Track('Робот', 'Синий лес')]); self.assertEqual(bad, ['invalid'])
    def test_cp1251(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'tracks.txt'; p.write_bytes('Робот — Песня'.encode('cp1251'))
            self.assertEqual(read_tracks(p)[0], [Track('Робот','Песня')])
    def test_csv(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'tracks.csv'; p.write_text('Track Name;Artist(s) Name\nDrift;Test Artist\n', encoding='utf-8-sig')
            self.assertEqual(read_tracks(p)[0], [Track('Test Artist','Drift')])
    def test_match(self):
        t=Track('Test Artist','Drift')
        c={'artist':'Test Artist','title':'Drift','url':'https://soundcloud.com/test-artist/drift'}
        r={'artist':'Test Artist','title':'Drift (Slowed)','url':'https://soundcloud.com/test-artist/drift-slowed'}
        self.assertEqual(auto_match(rank(t,[r,c]))['url'], c['url'])
        self.assertIsNone(auto_match(rank(t,[r])))
        self.assertIsNone(auto_match(rank(t,[dict(c, artist='Other Artist')])))
        self.assertEqual(norm('Ёлка!'), 'елка')
    def test_url(self):
        self.assertTrue(is_track_url('https://soundcloud.com/test/track'))
        self.assertFalse(is_track_url('https://soundcloud.com.evil.test/test/track'))
        self.assertFalse(is_track_url('https://soundcloud.com/test/sets/playlist'))
    def test_progress(self):
        with tempfile.TemporaryDirectory() as d:
            d=Path(d); tracks=[Track('Test','Example')]*1200
            s=load_state(d,'x',tracks)
            self.assertTrue(playlist_name(s,1).endswith('01'))
            self.assertTrue(playlist_name(s,501).endswith('02'))
            self.assertTrue(playlist_name(s,1001).endswith('03'))
            s['items']['1']={'status':'added','match':{'url':'https://soundcloud.com/test/example'}}
            atomic_json(d/'progress.json',s); report(d,s,tracks)
            self.assertEqual(load_state(d,'x',tracks)['items']['1']['status'],'added')
            self.assertIn('added', (d/'report.csv').read_text(encoding='utf-8-sig'))
            self.assertNotIn('added', (d/'unresolved.csv').read_text(encoding='utf-8-sig'))

if __name__ == '__main__': unittest.main()
