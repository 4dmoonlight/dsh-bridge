"""Provision a dedicated Debian 13 Lima guest. Receive local secrets only on stdin."""
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys
import tempfile


def write(path, content, mode=0o600):
    dest = Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as tmp:
        os.fchmod(tmp.fileno(), mode)
        tmp.write(content.encode())
    os.replace(tmp.name, dest)


def host(value):
    try:
        return str(ipaddress.ip_address(value))
    except ValueError:
        if len(value) <= 253 and all(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', part)
                                     for part in value.rstrip('.').split('.')):
            return value
    raise ValueError("invalid hostname")


def quoted(value):
    if not isinstance(value, str) or not value or not value.isprintable():
        raise ValueError("invalid credential field")
    return '"' + value.replace('\\', '\\\\').replace('"', '\\"') + '"'


if os.getuid() != 0 or not socket.gethostname().startswith('lima-dsh-vpn-'):
    sys.exit("Run inside the dedicated dsh-vpn Lima guest.")
os.umask(0o077)
config = json.load(sys.stdin)
gateway = host(config['gateway'])
username = quoted(config['username'])
password = quoted(config['password'])
quoted(config['psk'])
# Algorithms are local policy from the VPN administrator, not public defaults.
policy = {}
for field in ('ike_proposals', 'esp_proposals'):
    value = config.get(field, 'default')
    if not isinstance(value, str) or not re.fullmatch(r'[a-z0-9,-]{1,512}', value):
        sys.exit("Invalid VPN algorithm list")
    policy[field] = value
targets = config['targets']
if not isinstance(targets, dict) or not 1 <= len(targets) <= 64:
    sys.exit("Invalid endpoint list")
for key, target in targets.items():
    pin = target['fingerprint']
    if not re.fullmatch(r'[0-9a-f]{64}', pin) or key != pin[:24]:
        sys.exit("Invalid target device")
    host(target['host'])

write('/etc/swanctl/conf.d/dsh-vpn.conf', f"""connections {{
  dsh-vpn {{
    version = 1
    proposals = {policy['ike_proposals']}
    remote_addrs = {gateway}
    encap = yes
    local {{ auth = psk }}
    remote {{ auth = psk
              id = %any }}
    children {{
      dsh-l2tp {{
        mode = transport
        esp_proposals = {policy['esp_proposals']}
        local_ts = dynamic[udp/1701]
        remote_ts = dynamic[udp/1701]
        start_action = trap|start
        dpd_action = restart
      }}
    }}
    dpd_delay = 30s
  }}
}}
secrets {{
  ike-dsh-vpn {{
    secret = 0x{config['psk'].encode().hex()}
  }}
}}
""")
write('/etc/xl2tpd/xl2tpd.conf', f"""[global]
port = 1701
[lac work]
lns = {gateway}
pppoptfile = /etc/ppp/options.dsh-vpn
autodial = yes
redial = yes
redial timeout = 30
length bit = yes
""")
write('/etc/ppp/options.dsh-vpn', f"""name {username}
password {password}
noauth
nodefaultroute
noipdefault
ipcp-accept-local
ipcp-accept-remote
usepeerdns
hide-password
mtu 1360
mru 1360
lcp-echo-interval 30
lcp-echo-failure 4
""")
# Plain UDP/1701 must never leave the guest, including during renegotiation.
write('/etc/systemd/system/xl2tpd.service.d/dsh.conf', """[Unit]
After=strongswan.service
Requires=strongswan.service
[Service]
ExecStartPre=/bin/sh -ec '/usr/sbin/iptables -C OUTPUT -p udp --dport 1701 -m policy --dir out --pol none -j DROP || /usr/sbin/iptables -I OUTPUT -p udp --dport 1701 -m policy --dir out --pol none -j DROP'
""")
write('/etc/ppp/ip-up.d/80-dsh-routes', """#!/bin/sh
set -eu
[ "$1" = ppp0 ] || exit 0
ip route replace default dev "$1" table 2200
ip rule del priority 12200 oif "$1" lookup 2200 2>/dev/null || true
ip rule add priority 12200 oif "$1" lookup 2200
""", 0o755)
# Retire sockets for devices removed from this VPN profile before reboot.
units = Path('/etc/systemd/system')
for old in units.glob('dsh-vpn-*.socket'):
    match = re.fullmatch(r'dsh-vpn-([a-f0-9]{24})\.socket', old.name)
    if match and match[1] not in targets:
        subprocess.run(['systemctl', 'disable', '--now', old.name], check=True)
        old.unlink()
        (units/('dsh-vpn-' + match[1] + '@.service')).unlink(missing_ok=True)
write('/etc/dsh-vpn/targets.json', json.dumps(targets))
for key in targets:
    prefix = '/etc/systemd/system/dsh-vpn-' + key
    write(prefix + '.socket', f"""[Socket]
ListenStream=/run/dsh-vpn/{key}.sock
Accept=yes
SocketMode=0666
DirectoryMode=0755
MaxConnections=32
[Install]
WantedBy=sockets.target
""")
    write(prefix + '@.service', f"""[Service]
ExecStart=/usr/local/lib/dsh-vpn-stream {key}
StandardInput=socket
StandardOutput=inherit
StandardError=null
NoNewPrivileges=true
""")
subprocess.run(['systemctl', 'daemon-reload'], check=True)
subprocess.run(['systemctl', 'enable', 'strongswan', 'xl2tpd',
                *['dsh-vpn-' + key + '.socket' for key in targets]], check=True)
