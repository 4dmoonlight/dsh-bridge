"""Read the installed DSH guest's effective settings. Details always redact secrets."""
import json
from pathlib import Path
import re
import shlex
import sys

ipsec = Path('/etc/swanctl/conf.d/dsh-vpn.conf').read_text()
ppp = {}
for line in Path('/etc/ppp/options.dsh-vpn').read_text().splitlines():
    words = shlex.split(line)
    if len(words) == 2:
        ppp[words[0]] = words[1]


def setting(name):
    return re.search(r'^\s*' + name + r'\s*=\s*(\S+)\s*$', ipsec, re.M)[1]


targets = json.loads(Path('/etc/dsh-vpn/targets.json').read_text())
result = {
    'gateway': setting('remote_addrs'), 'username': ppp['name'],
    'ike_proposals': setting('proposals'), 'esp_proposals': setting('esp_proposals'),
    'targets': {device['fingerprint']: device['host'] for device in targets.values()},
}
if sys.argv[1:] == ['apply']:
    result.update(password=ppp['password'], psk=bytes.fromhex(setting('secret')[2:]).decode())
print(json.dumps(result))
