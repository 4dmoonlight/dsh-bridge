#!/usr/bin/env python3
"""Run the frps pinned by the locally selected Hub release, as the FRP service user."""

import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile


SELECTOR = Path('/etc/systemd/system/dsh-bridge.service.d/zzzz-release.conf')
RELEASES = Path('/opt/dsh-bridge-rollouts/releases')
TAG = r'hub-v(?:0|[1-9][0-9]{0,8})(?:\.(?:0|[1-9][0-9]{0,8})){2}'
LIMIT = 64 * 1024 * 1024


def selected_package(selector, releases):
    if not selector.exists():
        return None  # The Hub has rolled back to the original systemd unit.
    match = re.search(r'^ExecStart=/\S+/node ' + re.escape(str(releases)) +
                      r'/(' + TAG + r')/apps/server/src/index\.js$', selector.read_text(), re.M)
    if not match:
        raise ValueError('unrecognized Hub release selector')
    return json.loads((releases / match[1] / 'apps/server/package.json').read_text())


def distribution(package, machine):
    config = package.get('mobileFrp') if package is not None else None
    if config is None:
        return None  # Includes releases from before the optional service existed.
    arch = {'x86_64': 'amd64', 'aarch64': 'arm64'}[machine]
    version, digest = config['version'], config['linux_' + arch]
    if not re.fullmatch(r'\d{1,4}\.\d{1,4}\.\d{1,4}', version) or not re.fullmatch('[a-f0-9]{64}', digest):
        raise ValueError('invalid mobileFrp release pin')
    return version, f'frp_{version}_linux_{arch}', digest


def checked(path, digest):
    return path.is_file() and path.stat().st_size <= LIMIT and hashlib.sha256(path.read_bytes()).hexdigest() == digest


def prepare(cache, runtime, pin):
    version, name, digest = pin
    archive = cache / (digest + '.tar.gz')
    if not checked(archive, digest):
        url = f'https://github.com/fatedier/frp/releases/download/v{version}/{name}.tar.gz'
        with tempfile.TemporaryDirectory(dir=cache) as staging:
            download = Path(staging) / 'archive'
            subprocess.run(['/usr/bin/curl', '-fsSL', '--proto', '=https', '--proto-redir', '=https',
                            '--max-time', '120', '--retry', '2', '--max-filesize', str(LIMIT),
                            '-o', str(download), url], check=True)
            if not checked(download, digest):
                raise ValueError('frp distribution SHA-256 mismatch')
            download.replace(archive)
    binary = runtime / 'frps'
    with tarfile.open(archive, 'r:gz') as source, tempfile.TemporaryDirectory(dir=runtime) as staging:
        member = source.getmember(f'{name}/frps')
        if not member.isfile() or not 0 < member.size <= LIMIT:
            raise ValueError('invalid frps executable in verified distribution')
        target = Path(staging) / 'frps'
        with target.open('xb') as out, source.extractfile(member) as stream:
            shutil.copyfileobj(stream, out)
        target.chmod(0o500)
        target.replace(binary)
    return binary


def main():
    pin = distribution(selected_package(SELECTOR, RELEASES), platform.machine())
    if pin is None:
        print('Selected Hub release has no mobile FRP service.')
        return
    binary = prepare(Path(os.environ['CACHE_DIRECTORY']), Path(os.environ['RUNTIME_DIRECTORY']), pin)
    config = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'frps.toml'
    os.execl(binary, 'frps', '-c', str(config))


if __name__ == '__main__':
    main()
