#!/usr/bin/env python3
"""Upgrade an existing viewing Mac's isolated VPN helper without re-entering credentials."""
import json
from pathlib import Path
import re
import subprocess
import sys

if len(sys.argv) != 2 or not re.fullmatch(r'[a-z][a-z0-9-]{0,31}', sys.argv[1]):
    sys.exit('Usage: upgrade-profile.py PROFILE_ID')
root = Path.home() / '.dsh/cross-device'
if not (root / 'vpn' / sys.argv[1] / 'profile.json').is_file():
    sys.exit('Unknown VPN profile')
web = json.loads((root / 'config.json').read_text()).get('web') or {}
pins = {p['fingerprint'][:24]: p['fingerprint'] for p in web.get('paired_peers', [])
        if re.fullmatch(r'[0-9a-f]{64}', p.get('fingerprint', '')) and p['device_id'] not in web.get('blocked_peers', [])}
guest = ['limactl', 'shell', '--workdir=/', 'dsh-vpn-' + sys.argv[1], '--', 'sudo', '-n']
subprocess.run(guest + ['sh', '-ec', 'python3 -c "import cryptography" || (apt-get -qq update && apt-get -y -qq install python3-cryptography)'], check=True)
source = Path(__file__).with_name('guest-stream.py').read_text()
# Validate all pins before replacing either file. If an upgrade is interrupted,
# retrying both atomic replacements converges to the same configuration.
upgrade = """
import json, os, re, sys, tempfile
from pathlib import Path
pins, source = json.load(sys.stdin)
config = Path('/etc/dsh-vpn/targets.json')
targets = json.loads(config.read_text())
for key, value in targets.items():
    if isinstance(value, list) and len(value) == 2 and key in pins:
        targets[key] = {'host': value[0], 'fingerprint': pins[key]}
    pin = targets[key].get('fingerprint', '') if isinstance(targets[key], dict) else ''
    if not re.fullmatch(r'[0-9a-f]{64}', pin) or pin[:24] != key:
        sys.exit('Missing trusted device pin. Pair the target or reinstall this profile using its full pin.')
compile(source, 'guest-stream.py', 'exec')
for path, mode, text in [(config, 0o600, json.dumps(targets)), (Path('/usr/local/lib/dsh-vpn-stream'), 0o755, source)]:
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        os.fchmod(out.fileno(), mode)
        out.write(text.encode())
    os.replace(out.name, path)
"""
subprocess.run(guest + ['python3', '-c', upgrade], input=json.dumps([pins, source]).encode(), check=True)
print('VPN helper is ready for on-demand connections.')
