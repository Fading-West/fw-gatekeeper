"""Real loopback HTTP trust checks; no camera, model, or Convex required."""
import http.client
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from fwg_kiosk.ui import serve


class UiTrustTests(unittest.TestCase):
    def setUp(self):
        self.kiosk = SimpleNamespace(healthz=Mock(return_value={'ok': True}), pin=Mock(return_value={'ok': False}),
                                     stopping=threading.Event())
        self.server = serve(self.kiosk, host='127.0.0.1', port=0)
        self.port = self.server.server_address[1]
        self.host = f'127.0.0.1:{self.port}'

    def tearDown(self):
        self.kiosk.stopping.set()
        self.server.shutdown()
        self.server.server_close()

    def request(self, path='/healthz', method='GET', **headers):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=2)
        try:
            conn.request(method, path, body='{}' if method == 'POST' else None,
                         headers={'Host': self.host, **headers})
            response = conn.getresponse()
            response.read()
            return response.status
        finally:
            conn.close()

    def test_untrusted_authority_rejected_before_routes(self):
        for path, method in [('/', 'GET'), ('/healthz', 'GET'), ('/events', 'GET'),
                             ('/stream.mjpg', 'GET'), ('/pin', 'POST')]:
            with self.subTest(path=path):
                self.assertEqual(self.request(path, method, Host=f'untrusted.example:{self.port}'), 403)
        self.kiosk.healthz.assert_not_called()
        self.kiosk.pin.assert_not_called()

    def test_authority_must_be_literal_loopback_and_actual_port(self):
        for host in [f'localhost.example:{self.port}', '127.0.0.1:1', f'user@localhost:{self.port}',
                     f'127.1:{self.port}', f'localhost:{self.port}/extra']:
            with self.subTest(host=host):
                self.assertEqual(self.request(Host=host), 403)
        for host in [self.host, f'localhost:{self.port}', f'[::1]:{self.port}']:
            self.assertEqual(self.request(Host=host), 200)

    def test_missing_or_duplicate_host_and_origin_headers_rejected(self):
        for headers in [[], [('Host', self.host), ('Host', self.host)],
                        [('Host', self.host), ('Origin', 'http://' + self.host),
                         ('Origin', 'http://' + self.host)]]:
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=2)
            try:
                conn.putrequest('GET', '/healthz', skip_host=True)
                for key, value in headers:
                    conn.putheader(key, value)
                conn.endheaders()
                response = conn.getresponse()
                response.read()
                self.assertEqual(response.status, 403)
            finally:
                conn.close()
        self.kiosk.healthz.assert_not_called()

    def test_origin_and_browser_cross_site_requests_rejected(self):
        for origin in ['null', 'https://' + self.host, f'http://localhost:{self.port}',
                       f'http://untrusted.example:{self.port}', 'http://' + self.host + '/path']:
            with self.subTest(origin=origin):
                self.assertEqual(self.request('/pin', 'POST', Origin=origin), 403)
        self.assertEqual(self.request(**{'Sec-Fetch-Site': 'cross-site'}), 403)
        self.kiosk.pin.assert_not_called()
        self.assertEqual(self.request('/pin', 'POST', Origin='http://' + self.host), 200)
        self.assertEqual(self.request(), 200)  # CLI/health callers send no Origin


if __name__ == '__main__':
    unittest.main()

