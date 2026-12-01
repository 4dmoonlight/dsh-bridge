"""Select the newest published Hub build from paginated GitHub releases."""

import json
import re
import sys


STABLE = re.compile(r'hub-v(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})')


def select(releases):
    candidates = {}
    for release in releases:
        match = STABLE.fullmatch(release['tag_name'])
        if match and not release['draft'] and not release['prerelease']:
            candidates[tuple(map(int, match.groups()))] = release
    if not candidates:
        raise ValueError('no published Hub build found')

    newest = candidates[max(candidates)]
    tag = newest['tag_name']
    names = {asset['name'] for asset in newest['assets'] if asset['state'] == 'uploaded' and asset['size'] > 0}
    if not {f'dsh-hub-{tag}.tar.gz', f'dsh-hub-{tag}.sha256'} <= names:
        raise ValueError(f'incomplete release assets for {tag}')
    return tag


if __name__ == '__main__':
    print(select(json.loads(line) for line in sys.stdin))
