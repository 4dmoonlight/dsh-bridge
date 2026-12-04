#!/usr/bin/env python3
"""Install a local macOS plugin VPN profile from private JSON on standard input."""
import argparse
import json
import fcntl
import os
from pathlib import Path
import platform
import uuid
import re
import shutil
import subprocess
import sys
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("profile", help="local profile ID, for example work")
parser.add_argument("label", help="name in the Mac device menu")
parser.add_argument("--state-dir", type=Path, default=Path.home()/'.dsh/cross-device')
parser.add_argument("--operation", choices=("detail", "create", "update", "install"), default="install")
args = parser.parse_args()
if platform.system() != 'Darwin' or not re.fullmatch(r'[a-z][a-z0-9-]{0,31}', args.profile):
    parser.error('Requires macOS and a valid profile ID')
if not args.label.strip() or len(args.label) > 80 or sys.stdin.isatty():
    parser.error('Pass a display name and private profile JSON on stdin')
os.umask(0o077)
settings = json.load(sys.stdin)
directory = args.state_dir/'vpn'/args.profile
creating = args.operation in ('create', 'install')
if not creating and not directory.is_dir():
    sys.exit('vpn_profile_missing')
directory.mkdir(parents=True, exist_ok=True, mode=0o700)
if directory.is_symlink() or directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o077:
    sys.exit('vpn_profile_permissions')
lock = (directory/'.lock').open('a')
try:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit('vpn_profile_busy')
marker = directory/'profile.json'
pending = directory/'.provisioning'
previous = json.loads(marker.read_text()) if marker.exists() else None
if args.operation == 'create' and previous:
    sys.exit('vpn_profile_conflict')
if args.operation in ('detail', 'update') and not previous:
    sys.exit('vpn_profile_missing')
revision = (previous or {}).get('revision', 'legacy')
if args.operation == 'update' and settings.pop('revision', None) != revision:
    sys.exit('vpn_profile_conflict')

source = Path(__file__).resolve().parent
vm = 'dsh-vpn-' + args.profile


def installed(view):
    command = ['limactl', 'shell', '--workdir=/', vm, '--', 'sudo', '-n', 'python3', '-', view]
    script = (source/'read-guest.py').read_bytes()
    result = subprocess.run(command, input=script, capture_output=True)
    if result.returncode != 0:
        instances = subprocess.check_output(['limactl', 'list', '--format', '{{.Name}}'], text=True).splitlines()
        if vm not in instances:
            sys.exit('vpn_guest_unavailable')
        subprocess.run(['limactl', 'start', '--tty=false', vm], stdout=subprocess.DEVNULL, check=True)
        result = subprocess.run(command, input=script, capture_output=True, check=True)
    return json.loads(result.stdout)


if not shutil.which('limactl'):
    sys.exit('vpn_lima_required')

if args.operation == 'detail':
    fields = (previous or {}).get('details')
    if fields is None:
        fields = installed('detail')
    print(json.dumps({**fields, 'label': previous['label'], 'revision': revision, 'id': args.profile}))
    sys.exit(0)


def valid_text(value, limit=512):
    return isinstance(value, str) and 0 < len(value) <= limit and value.isprintable()


def valid_host(value):
    import ipaddress
    if not valid_text(value, 253):
        return False
    try:
        ipaddress.ip_address(value)
        return '%' not in value
    except ValueError:
        return all(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', part)
                   for part in value.rstrip('.').split('.'))


if not valid_text(args.label, 80):
    sys.exit('invalid_vpn_profile')
targets = settings.get('targets')
if not isinstance(targets, dict) or not 1 <= len(targets) <= 64:
    sys.exit('invalid_vpn_targets')
# Older CLI input included a fixed port beside the hostname.
targets = {pin: addr[0] if args.operation == 'install' and isinstance(addr, list) and len(addr) == 2 else addr
           for pin, addr in targets.items()}
if not all(re.fullmatch(r'[a-f0-9]{64}', pin) and valid_host(host) for pin, host in targets.items()):
    sys.exit('invalid_vpn_targets')
if len(set(pin[:24] for pin in targets)) != len(targets):
    sys.exit('invalid_vpn_targets')
if not valid_host(settings.get('gateway')) or not valid_text(settings.get('username')):
    sys.exit('invalid_vpn_profile')
for key in ('ike_proposals', 'esp_proposals'):
    if not isinstance(settings.get(key, 'default'), str) or not re.fullmatch(r'[a-z0-9,-]{1,512}', settings.get(key, 'default')):
        sys.exit('invalid_vpn_proposals')
    settings.setdefault(key, 'default')
settings['targets'] = targets
details = {key: settings[key] for key in ('gateway', 'username', 'ike_proposals', 'esp_proposals', 'targets')}
old = installed('apply') if previous else None
for key in ('password', 'psk'):
    if settings.get(key, '') == '' and old:
        settings[key] = old[key]
    if not valid_text(settings.get(key)):
        sys.exit('invalid_vpn_credentials')


def guest_settings(values):
    return {**values, 'targets': {pin[:24]: {'fingerprint': pin, 'host': addr}
                                  for pin, addr in values['targets'].items()}}


def forwards_for(values):
    rules = []
    for pin in values['targets']:
        key = pin[:24]
        path = directory/(key + '.sock')
        if len(os.fsencode(path)) >= 104:
            sys.exit('vpn_profile_path')
        rules.append({'hostSocket':str(path), 'guestSocket':'/run/dsh-vpn/' + key + '.sock'})
    rules.append({'guestPortRange':[1,65535], 'proto':'any', 'guestIP':'0.0.0.0', 'ignore':True})
    return '.portForwards=' + json.dumps(rules)


forwards = forwards_for(settings)
def lima(*cmd, data=None):
    subprocess.run(['limactl', *cmd], input=data, check=True)


def guest(*cmd, data=None):
    lima('shell', '--workdir=/', vm, '--', 'sudo', '-n', *cmd, data=data)


instances = subprocess.check_output(['limactl', 'list', '--format', '{{.Name}}'], text=True).splitlines()
if vm in instances and not previous and not pending.is_file():
    sys.exit('vpn_profile_conflict')
if vm not in instances:
    if previous:
        sys.exit('vpn_guest_unavailable')
    pending.touch(mode=0o600)
    lima('create', '--tty=false', '--name='+vm, '--vm-type=vz', '--cpus=1', '--memory=1',
         '--disk=6', '--mount-none', '--containerd=none', '--set', '.propagateProxyEnv=false | '+forwards,
         'template:debian-13')
lima('start', '--tty=false', vm)
if not previous:
    guest('sh', '-ec', """
cloud-init status --wait >/dev/null
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update
arch=$(dpkg --print-architecture)
apt-get -o DPkg::Lock::Timeout=120 -y -qq install strongswan xl2tpd ppp iptables python3-cryptography "linux-image-$arch"
cat > /etc/default/grub.d/98-dsh-kernel.cfg <<'GRUB'
# Re-evaluate on kernel updates. Cloud kernels omit the PPP modules.
arch=$(dpkg --print-architecture)
GRUB_TOP_LEVEL=$(find /boot -maxdepth 1 -name "vmlinuz-*-$arch" ! -name '*-cloud-*' | sort -V | tail -1)
test -n "$GRUB_TOP_LEVEL"
GRUB_DEFAULT=0
GRUB
update-grub >/dev/null
""")
for name, dest in [('guest-stream.py', 'stream'), ('configure-guest.py', 'configure')]:
    guest('install', '-D', '-m', '755', '/dev/stdin', '/usr/local/lib/dsh-vpn-' + dest, data=(source/name).read_bytes())


def apply(values):
    guest('python3', '/usr/local/lib/dsh-vpn-configure', data=json.dumps(guest_settings(values)).encode())
    lima('stop', vm)
    lima('edit', '--tty=false', '--set', forwards_for(values), vm)
    lima('start', '--tty=false', vm)


try:
    if not old or old != {**details, 'password': settings['password'], 'psk': settings['psk']}:
        apply(settings)
    if not previous:
        lima('autostart', 'enable', '--condition=login', '--keep-alive=false', vm)
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as out:
        out.write(json.dumps({'label':args.label, 'revision':uuid.uuid4().hex, 'details':details}, ensure_ascii=False).encode())
    os.replace(out.name, marker)
    pending.unlink(missing_ok=True)
except (OSError, subprocess.CalledProcessError):
    if old:
        try:
            lima('start', '--tty=false', vm)
            apply(old)
        except (OSError, subprocess.CalledProcessError):
            sys.exit('vpn_restore_failed')
    sys.exit('vpn_apply_failed')
print('Profile saved.')
