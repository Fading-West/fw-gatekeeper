"""Validate deployment argument regexes without running destructive shell code."""
import re
import unittest
from pathlib import Path

DEPLOY = Path(__file__).resolve().parents[1] / 'deploy'


class ReleaseVersionTests(unittest.TestCase):
    def accepted(self, script, version):
        source = (DEPLOY / script).read_text(encoding='utf-8')
        variable = 'name' if script == 'update.sh' else 'version'
        match = re.search(r'\[\[ \$' + variable + r' =~ (.*?) \]\] \|\|', source)
        self.assertIsNotNone(match, 'validation must reject a nonmatching version')
        argument = f'fwg-kiosk-{version}.tar.gz' if variable == 'name' else version
        return re.fullmatch(match[1], argument) is not None

    def test_unsafe_versions_rejected(self):
        for script in ('update.sh', 'build-release.sh'):
            for version in ('.', '..', '../escape', 'two words', '-option'):
                with self.subTest(script=script, version=version):
                    self.assertFalse(self.accepted(script, version))

    def test_release_versions_accepted(self):
        for script in ('update.sh', 'build-release.sh'):
            for version in ('2.0.0', 'v2.1.0-rc.1+build_7'):
                with self.subTest(script=script, version=version):
                    self.assertTrue(self.accepted(script, version))


if __name__ == '__main__':
    unittest.main()
