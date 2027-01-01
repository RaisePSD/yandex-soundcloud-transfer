import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch
import browser_runtime as br
from transfer import StopRun


class BrowserTests(unittest.TestCase):
    def setUp(self):
        self.log = []
        self.cancel = threading.Event()

    def test_endpoint_only_new_valid_local(self):
        with tempfile.TemporaryDirectory() as d:
            f = Path(d)/'DevToolsActivePort'
            f.write_text('52341\n/devtools/browser/test\n')
            self.assertEqual(br.read_endpoint(f, None), 'http://127.0.0.1:52341')
            self.assertIsNone(br.read_endpoint(f, f.stat().st_mtime_ns))
            f.write_text('99\n/devtools/browser/test\n')
            self.assertIsNone(br.read_endpoint(f, None))
            f.write_text('52341\n/not-devtools\n')
            self.assertIsNone(br.read_endpoint(f, None))

    def test_blank_page_is_not_ready(self):
        page = MagicMock()
        page.url = 'https://soundcloud.com/'
        page.locator.return_value.first.is_visible.return_value = False
        self.assertFalse(br.is_site_ready(page))
        page.locator.return_value.first.is_visible.return_value = True
        self.assertTrue(br.is_site_ready(page))
        page.url = 'https://unrelated.example/'
        self.assertFalse(br.is_site_ready(page))

    def test_ready_and_reload(self):
        page = MagicMock()
        page.goto.return_value.status = 200
        with patch.object(br,'wait_ready',side_effect=[False, True]) as wait:
            br.navigate_soundcloud(page,self.cancel,self.log.append,retry_callback=lambda:True)
        self.assertEqual(wait.call_count,2)
        self.assertTrue(any('пустая' in x for x in self.log))
        self.assertTrue(any('после ручной' in x for x in self.log))

    def test_403_stops(self):
        page = MagicMock()
        page.goto.return_value.status = 403
        with patch.object(br,'wait_ready') as wait:
            with self.assertRaisesRegex(StopRun,'403'):
                br.navigate_soundcloud(page,self.cancel,self.log.append)
        self.assertFalse(wait.called)

    def test_diagnostics_redacts_url(self):
        page = MagicMock()
        br.Diagnostics(page,self.log.append)
        handlers = {args[0]: args[1] for args, _ in page.on.call_args_list}
        request = MagicMock()
        request.url = 'https://api.soundcloud.com/some-private-path?token=SECRET'
        request.resource_type = 'script'
        request.failure = 'net::ERR_CONNECTION_RESET'
        handlers['requestfailed'](request)
        handlers['requestfailed'](request)
        self.assertEqual(len(self.log),1)
        self.assertIn('api.soundcloud.com',self.log[0])
        self.assertIn('ERR_CONNECTION_RESET',self.log[0])
        self.assertNotIn('SECRET',self.log[0])
        self.assertNotIn('some-private-path',self.log[0])

    def test_native_launch_uses_private_profile(self):
        pw = MagicMock()
        browser = pw.chromium.connect_over_cdp.return_value
        process = MagicMock()
        process.poll.return_value = None
        with tempfile.TemporaryDirectory() as d, patch.object(br,'ROOT',Path(d)), patch.object(br,'find_browser',return_value=Path('chrome.exe')), patch.object(br,'read_endpoint',return_value='http://127.0.0.1:52341'), patch.object(br.subprocess,'Popen',return_value=process) as popen:
            result = br.open_browser(pw,'chrome',self.cancel,self.log.append)
        args = popen.call_args.args[0]
        self.assertIn('--remote-debugging-port=0',args)
        self.assertIn('--remote-debugging-address=127.0.0.1',args)
        self.assertTrue(any('browser_profile_native_chrome' in item for item in args))
        self.assertNotIn('--no-sandbox',args)
        self.assertNotIn('--disable-extensions',args)
        self.assertIs(result.browser,browser)
        self.assertIs(result.process,process)

if __name__ == '__main__':
    unittest.main()
