"""Join independent GitHub and Codemagic release inputs without sharing signing credentials."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
from urllib.error import URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import build_opener, HTTPRedirectHandler, Request
from zipfile import ZIP_STORED, ZipFile

from mobile_package import ipa_name
from package_release import DESKTOP_TARGETS, archive_name
from prepared_inputs import encode

APPLE = 'darwin/arm64'
WORKFLOW = 'release-apple'
STEPS = {'Verify release source and frontend', 'Check the Apple Silicon desktop archive',
         'Build the iOS device package', 'Record Apple release inputs'}
MANIFEST_ZIP = 'apple-manifest.zip'
INPUT_ZIP = 'apple-inputs.zip'
META_LIMIT = 4 * 1024**2
FILE_LIMIT = 512 * 1024**2


def targets(provider):
    if provider not in ('github', 'codemagic'):
        raise ValueError('unknown release provider')
    return tuple(t for t in DESKTOP_TARGETS if (t == APPLE) == (provider == 'codemagic'))


def join(version, source, run, build, github, apple, core_steps, projects):
    if not (re.fullmatch(r'[a-f0-9]{40}', source) and re.fullmatch(r'[1-9][0-9]*', run)
            and isinstance(build, str) and re.fullmatch(r'[a-f0-9]{24}', build)):
        raise ValueError('invalid release source or provider run identifiers')
    frontend = github.get('frontend', '')
    if not re.fullmatch('[a-f0-9]{64}', frontend) or apple.get('frontend') != frontend:
        raise ValueError('the providers did not build the same embedded frontend')
    for provider, part, job, mobile in (('github', github, run, {'android/amd64', 'android/arm64'}),
                                        ('codemagic', apple, build, {'ios/arm64'})):
        if ((part.get('schema'), part.get('stage'), part.get('provider'), part.get('version'), part.get('source'), part.get('run'))
                != (2, 'provider-inputs', provider, version, source, job)
                or sorted(r['target'] for r in part['native']) != sorted(targets(provider))
                or set(part['mobile_inputs']) != mobile
                or sorted(part['checks']) != (sorted(core_steps) if provider == 'github' else [])
                or sorted(b['project'] for b in part['browsers']) != (sorted(projects) if provider == 'github' else [])):
            raise ValueError(f'incomplete or mismatched {provider} release evidence')
    native = sorted(github['native'] + apple['native'], key=lambda r: r['target'])
    mobile = github['mobile_inputs'] | apple['mobile_inputs']
    for row in native:
        if row['archive'] != archive_name(version, *row['target'].split('/')):
            raise ValueError('unexpected native release filename')
    ipa = mobile['ios/arm64']
    if ipa['archive'] != ipa_name(version):
        raise ValueError('unexpected iOS release filename')
    sums = ''.join(f"{r['archive_sha256']}  {r['archive']}\n" for r in sorted([*native, ipa], key=lambda x: x['archive']))
    manifest = {'schema': 2, 'stage': 'inputs', 'version': version, 'source': source, 'run': run,
                'checks': sorted(core_steps), 'browsers': github['browsers'], 'native': native, 'mobile_inputs': mobile,
                'checksums_sha256': hashlib.sha256(sums.encode()).hexdigest(),
                'providers': {'frontend_sha256': frontend,
                              'github': {'run': run, 'manifest_sha256': hashlib.sha256(encode(github)).hexdigest()},
                              'codemagic': {'build': build, 'manifest_sha256': hashlib.sha256(encode(apple)).hexdigest()}}}
    if 'prepared_inputs' in github:
        manifest['prepared_inputs'] = github['prepared_inputs']
        if manifest['prepared_inputs']['manifest']['frontend'] != frontend:
            raise ValueError('prepared frontend differs from the provider receipts')
    return manifest, sums


def apple_files(apple):
    return [*apple['native'], apple['mobile_inputs']['ios/arm64']]


def pack_apple(bundle, output):
    """Keep the small independent receipt separately downloadable before signing."""
    apple = json.loads((bundle / 'candidate.json').read_bytes())
    output.mkdir(parents=True, exist_ok=False)
    with ZipFile(output / MANIFEST_ZIP, 'x') as z:
        z.write(bundle / 'candidate.json', 'candidate.json')
    with ZipFile(output / INPUT_ZIP, 'x', compression=ZIP_STORED) as z:
        for r in apple_files(apple):
            z.write(bundle / r['archive'], r['archive'])


def https_url(url):
    u = urlsplit(url)
    if (u.scheme != 'https' or u.username is not None or u.password is not None or u.fragment or u.port not in (None, 443)
            or not (u.hostname in ('api.codemagic.io', 'codemagic.io', 'storage.googleapis.com')
                    or (u.hostname or '').endswith('.storage.googleapis.com'))):
        raise ValueError('unexpected Codemagic download origin')
    return url


class ArtifactRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, hdrs, newurl):
        if req.has_header('X-auth-token'):
            raise ValueError('Codemagic API must not redirect authenticated requests')
        return super().redirect_request(req, fp, code, msg, hdrs, https_url(newurl))


def response(url, token=None):
    request = Request(https_url(url), headers={'User-Agent': 'Vista-release-verifier'})
    if token:
        if not url.startswith('https://codemagic.io/api/v3/'):
            raise ValueError('credentials are confined to the Codemagic build API')
        request.add_unredirected_header('X-auth-token', token)
    try:
        return build_opener(ArtifactRedirect()).open(request, timeout=30)
    except URLError:
        # The URL or error body can contain a short-lived download credential.
        raise ValueError('Codemagic API or artifact download unavailable') from None


def cm_token():
    token = os.environ.get('CODEMAGIC_API_TOKEN')
    if not token:
        p = Path.home() / '.config/codemagic/token'
        if (p.is_symlink() or not p.is_file() or p.stat().st_mode & 0o077 or p.stat().st_uid != os.getuid()
                or p.stat().st_size > 8192):
            raise ValueError('configure local read access to Codemagic')
        token = p.read_text().strip()
    if not re.fullmatch(r'[!-~]{1,8192}', token):
        raise ValueError('invalid Codemagic API credential')
    return token


def cm_api(path, token):
    with response('https://codemagic.io/api/v3/' + path, token) as r:
        data = r.read(META_LIMIT + 1)
    if len(data) > META_LIMIT:
        raise ValueError('oversized Codemagic build metadata')
    return json.loads(data)


def download(asset, path, maximum):
    size = asset['size_in_bytes']
    if type(size) is not int or not 0 < size <= maximum:
        raise ValueError('invalid Codemagic artifact size')
    with response(asset['short_lived_download_url']) as r, path.open('xb') as out:
        remaining = size
        while remaining:
            data = r.read(min(1024**2, remaining))
            if not data:
                raise ValueError('incomplete Codemagic artifact')
            out.write(data)
            remaining -= len(data)
        if r.read(1):
            raise ValueError('Codemagic artifact exceeds its registered size')


def checked_members(z, expected):
    if (sorted(z.namelist()) != sorted(expected) or any(i.compress_type != ZIP_STORED or i.file_size > expected[i.filename]
            or stat.S_ISLNK(i.external_attr >> 16) for i in z.infolist())):
        raise ValueError('unexpected Apple release ZIP contents')


def build_actions(build, token):
    page = cm_api(f'builds/{build}/actions?page_size=100', token)
    if page['current_page'] != 1 or page['total_pages'] != 1:
        raise ValueError('incomplete Codemagic build actions')
    return page['data']


def checkout_matches(detail, actions, source, token):
    commit = (detail.get('commit') or {}).get('hash')
    if commit is not None:
        return commit == source
    # Manual builds may omit commit metadata. Only accept the provider's own
    # fetching step, never a user script, a branch name, or an input variable.
    fetch = [a for a in actions if a['type'] == 'fetching' and a['status'] == 'success']
    if len(fetch) != 1 or not re.fullmatch(r'[\w-]+', fetch[0]['id'], re.ASCII):
        raise ValueError('missing independent Codemagic checkout identity')
    log = cm_api(f"builds/{detail['id']}/actions/{fetch[0]['id']}/log?max_bytes=65536", token)['data']
    if log.get('state') != 'available' or log.get('truncated'):
        raise ValueError('incomplete Codemagic checkout log')
    # Require an unambiguous full Git hash in the checkout result.
    hashes = re.findall(r'(?m)^\s*(?:commit |Current commit: |Checked out commit )?([0-9a-f]{40})\s*$', log['text'])
    if len(set(hashes)) != 1:
        raise ValueError('Codemagic did not report an unambiguous full checkout SHA')
    return hashes[0] == source


def apple_evidence(version, source, build, temp):
    app = os.environ.get('VISTA_CODEMAGIC_APP_ID', '')
    if not all(isinstance(v, str) and re.fullmatch('[0-9a-f]{24}', v) for v in (app, build)):
        raise ValueError('expected the trusted Codemagic application ID and a build ID')
    token = cm_token()
    detail = cm_api('builds/' + build, token)['data']
    config = cm_api('apps/' + app, token)['data']
    if (config['id'] != app or config['repository']['url'].removesuffix('.git').rstrip('/') != 'https://github.com/willvar/vista'
            or (detail['id'], detail['app_id'], detail['workflow']['id'], detail['status']) != (build, app, WORKFLOW, 'finished')
            or detail['build_inputs'].get('release_version') != version or detail['build_inputs'].get('source') != source):
        raise ValueError('Codemagic build does not match the official candidate')
    actions = build_actions(build, token)
    required = STEPS | ({'Check the iOS simulator'} if version != 'v0.0.1' else set())
    if (not checkout_matches(detail, actions, source, token)
            or sorted(a['name'] for a in actions if a['name'] in required and a['status'] == 'success') != sorted(required)
            or any(a['status'] in ('failed', 'canceled') for a in actions)):
        raise ValueError('missing or failed Codemagic source or action evidence')
    check_apple_history(config['team_id'], app, source, token)
    items = [a for a in detail['artifacts'] if a['name'] in (MANIFEST_ZIP, INPUT_ZIP)]
    if sorted(i['name'] for i in items) != sorted([MANIFEST_ZIP, INPUT_ZIP]):
        raise ValueError('missing or duplicate Codemagic artifacts')
    assets = {i['name']: i for i in items}
    path = temp / MANIFEST_ZIP
    download(assets[MANIFEST_ZIP], path, META_LIMIT)
    with ZipFile(path) as z:
        checked_members(z, {'candidate.json': META_LIMIT})
        return json.loads(z.read('candidate.json')), assets


def check_apple_history(team, app, source, token):
    if not re.fullmatch('[0-9a-f]{24}', team):
        raise ValueError('invalid Codemagic team identifier')
    query = {'app_id': app, 'workflow_id': WORKFLOW, 'page_size': 100}
    seen = set()
    while True:
        batch = cm_api(f'teams/{team}/builds?' + urlencode(query), token)
        for b in batch['data']:
            if b['status'] not in ('failed', 'canceled', 'timeout'):
                continue
            if (b.get('commit') or {}).get('hash') not in (None, source):
                continue
            if not re.fullmatch('[0-9a-f]{24}', b['id']):
                raise ValueError('invalid historical build ID')
            actions = build_actions(b['id'], token)
            assertions = {'Check the Apple Silicon desktop archive', 'Build the iOS device package', 'Check the iOS simulator'}
            if any(a['name'] in assertions and (a.get('status') == 'failed' or a.get('started_at')
                       and a.get('status') not in ('success', 'skipped')) for a in actions):
                if checkout_matches(b, actions, source, token):
                    raise ValueError('a Codemagic check failed after starting on this source; use a new source commit')
        cursor = batch['cursor']
        if not cursor:
            return
        if not isinstance(cursor, str) or cursor in seen:
            raise ValueError('incomplete Codemagic build history')
        seen.add(cursor)
        query['cursor'] = cursor


def add_apple_files(dest, temp, apple, assets):
    path = temp / INPUT_ZIP
    download(assets[INPUT_ZIP], path, 2 * FILE_LIMIT)
    rows = apple_files(apple)
    sizes = {r['archive']: r['archive_size'] for r in rows}
    if any(type(n) is not int or not 0 < n <= FILE_LIMIT for n in sizes.values()):
        raise ValueError('invalid Apple package size')
    with ZipFile(path) as z:
        checked_members(z, sizes)
        for r in rows:
            name = r['archive']
            # join() has already checked these against the two canonical basenames.
            if Path(name).name != name or z.getinfo(name).file_size != sizes[name]:
                raise ValueError('unexpected Apple package name or size')
            p = dest / name
            with z.open(name) as src, p.open('xb') as out:
                shutil.copyfileobj(src, out)
            with p.open('rb') as f:
                if hashlib.file_digest(f, 'sha256').hexdigest() != r['archive_sha256']:
                    raise ValueError('Codemagic package differs from the authenticated receipt')
