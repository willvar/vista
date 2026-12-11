import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import ci_providers as parts


class AppleProviderTests(unittest.TestCase):
    source, app, build, team = 'e' * 40, 'a' * 24, 'b' * 24, 'c' * 24
    version = 'v0.0.1'

    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.manifest = {'source': self.source, 'run': self.build}
        buf = io.BytesIO()
        with ZipFile(buf, 'w') as z:
            z.writestr('candidate.json', json.dumps(self.manifest))
        self.raw = buf.getvalue()
        self.detail = {'app_id': self.app, 'id': self.build, 'workflow': {'id': parts.WORKFLOW}, 'status': 'finished',
                       'commit': {'hash': self.source}, 'build_inputs': {'source': self.source, 'release_version': self.version},
                       'artifacts': [{'name': n, 'size_in_bytes': len(self.raw), 'short_lived_download_url': 'https://api.codemagic.io/artifacts/fixture'}
                                     for n in (parts.MANIFEST_ZIP, parts.INPUT_ZIP)]}
        self.actions = [{'type': 'script', 'name': n, 'status': 'success', 'started_at': 'start'} for n in parts.STEPS]
        self.app_info = {'id': self.app, 'repository': {'url': 'https://github.com/willvar/vista'}, 'team_id': self.team}
        self.history = {'data': [], 'cursor': None}
        self.enterContext(patch.dict(os.environ, {'VISTA_CODEMAGIC_APP_ID': self.app, 'CODEMAGIC_API_TOKEN': 'fixture'}))
        self.enterContext(patch('ci_providers.cm_api', side_effect=self.api))
        self.enterContext(patch('ci_providers.response', side_effect=self.response))

    def api(self, path, token):
        self.assertEqual(token, 'fixture')
        if path == 'builds/' + self.build:
            return {'data': self.detail}
        if path == 'apps/' + self.app:
            return {'data': self.app_info}
        if path == f'builds/{self.build}/actions?page_size=100':
            return {'current_page': 1, 'total_pages': 1, 'data': self.actions}
        if path.startswith('teams/' + self.team + '/builds?'):
            return self.history
        if path == f'builds/{self.build}/actions/checkout/log?max_bytes=65536':
            return {'data': {'state': 'available', 'truncated': False, 'text': 'commit ' + self.source}}
        self.fail('unexpected API endpoint: ' + path)

    def response(self, url, token=None):
        self.assertIsNone(token)  # Object storage must never receive the API token.
        self.assertEqual(url, 'https://api.codemagic.io/artifacts/fixture')
        return io.BytesIO(self.raw)

    def verify(self):
        with tempfile.TemporaryDirectory(dir=self.tmp) as dest:
            return parts.apple_evidence(self.version, self.source, self.build, Path(dest))[0]

    def test_official_build_actions_inputs_and_independent_receipt(self):
        self.assertEqual(self.verify(), self.manifest)
        for attr, value in [('status', 'failed'), ('app_id', 'f' * 24), ('workflow', {'id': 'another'}),
                            ('commit', {'hash': '0' * 40}), ('build_inputs', {'source': self.source, 'release_version': 'v0.0.2'}),
                            ('artifacts', [self.detail['artifacts'][0]] * 2)]:
            with self.subTest(attr=attr), patch.dict(self.detail, {attr: value}), self.assertRaises(ValueError):
                self.verify()
        self.app_info['repository'] = {'url': 'https://github.com/another/vista'}
        with self.assertRaises(ValueError):
            self.verify()

    def test_manual_build_requires_independent_checkout_and_every_required_action(self):
        self.detail['commit'] = None
        fake_fetch = {'type': 'script', 'name': 'Fetch sources', 'id': 'checkout', 'status': 'success'}
        self.actions.append(fake_fetch)
        with self.assertRaisesRegex(ValueError, 'checkout identity'):
            self.verify()
        fake_fetch['type'] = 'fetching'
        self.assertEqual(self.verify(), self.manifest)
        self.actions[0]['status'] = 'skipped'
        with self.assertRaisesRegex(ValueError, 'action evidence'):
            self.verify()

    def test_failed_platform_assertion_is_not_hidden_by_later_build(self):
        failed = dict(self.detail, id='f' * 24, status='failed')
        self.history['data'] = [failed]
        lookup = self.api
        def history(path, token):
            if path == 'builds/' + failed['id'] + '/actions?page_size=100':
                return {'current_page': 1, 'total_pages': 1, 'data': [{'type': 'script', 'name': 'Check the Apple Silicon desktop archive', 'status': 'failed'}]}
            return lookup(path, token)
        with patch('ci_providers.cm_api', side_effect=history):
            with self.assertRaisesRegex(ValueError, 'new source commit'):
                self.verify()
            failed['commit'] = {'hash': '0' * 40}
            self.assertEqual(self.verify(), self.manifest)

    def test_join_rejects_wrong_checkout_version_build_and_target_ownership(self):
        def part(provider, job):
            os_targets = parts.targets(provider)
            return {'schema': 2, 'stage': 'provider-inputs', 'source': self.source, 'version': self.version,
                    'run': job, 'provider': provider, 'frontend': 'f' * 64, 'checks': [], 'browsers': [],
                    'native': [{'target': t, 'archive': parts.archive_name(self.version, *t.split('/')),
                                'archive_sha256': 'a' * 64} for t in os_targets],
                    'mobile_inputs': {t: {'archive': f'vista_{self.version}_ios_arm64.ipa', 'archive_sha256': 'b' * 64}
                                      for t in (('ios/arm64',) if provider == 'codemagic' else ('android/amd64', 'android/arm64'))}}
        gh, cm = part('github', '123'), part('codemagic', self.build)
        check = lambda a, b: parts.join(self.version, self.source, '123', self.build, a, b, {}, ())
        manifest, _ = check(gh, cm)
        self.assertEqual(manifest['providers']['github']['run'], '123')
        for field, bad in [('source', '0' * 40), ('version', 'v0.0.2'), ('run', '123'),
                           ('provider', 'github'), ('native', gh['native']), ('mobile_inputs', {})]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                check(gh, dict(cm, **{field: bad}))
        with self.assertRaisesRegex(ValueError, 'embedded frontend'):
            check(dict(gh, frontend='0' * 64), cm)

    def test_apple_bytes_must_match_the_authoritative_manifest(self):
        with tempfile.TemporaryDirectory(dir=self.tmp) as tmp:
            temp = Path(tmp); dest = temp / 'dest'; dest.mkdir()
            mac, ipa = 'vista_v0.0.1_darwin_arm64.tar.gz', 'vista_v0.0.1_ios_arm64.ipa'
            stream = io.BytesIO()
            with ZipFile(stream, 'w') as z:
                z.writestr(mac, b'mac'); z.writestr(ipa, b'ipa')
            self.raw = stream.getvalue()
            rows = [{'archive': n, 'archive_sha256': '0' * 64, 'archive_size': 3} for n in (mac, ipa)]
            apple = {'native': rows[:1], 'mobile_inputs': {'ios/arm64': rows[1]}}
            meta = {parts.INPUT_ZIP: dict(self.detail['artifacts'][1], size_in_bytes=len(self.raw))}
            with self.assertRaisesRegex(ValueError, 'authenticated receipt'):
                parts.add_apple_files(dest, temp, apple, meta)

    def test_untrusted_origin_and_extra_zip_members_are_rejected(self):
        for url in ('http://codemagic.io/a', 'https://codemagic.io.attacker.test/a', 'https://user@codemagic.io/a',
                    'https://codemagic.io:9999/a', 'https://codemagic.io/a#fragment'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                parts.https_url(url)
        buf = io.BytesIO()
        with ZipFile(buf, 'w') as z:
            z.writestr('candidate.json', '{}'); z.writestr('unexpected', 'x')
        self.raw = buf.getvalue(); self.detail['artifacts'][0]['size_in_bytes'] = len(self.raw)
        with self.assertRaisesRegex(ValueError, 'ZIP contents'):
            self.verify()
