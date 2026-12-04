#!/usr/bin/python3
"""One systemd-activated socket, bound exclusively to the guest PPP interface."""
import base64
import hashlib
import ipaddress
import json
import secrets
import socket
import struct
import sys
import time
from threading import Thread

from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding

PRIVATE = tuple(map(ipaddress.ip_network, ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7')))


def receive(sock, size):
    data = bytearray()
    while len(data) < size:
        chunk = sock.recv(size - len(data))
        if not chunk:
            raise EOFError()
        data.extend(chunk)
    return bytes(data)


def decode(value):
    return base64.b64decode(value + '=' * (-len(value) % 4), altchars=b'-_', validate=True)


def connect_target(incoming, target):
    socket.if_nametoindex('ppp0')
    records = socket.getaddrinfo(target['host'], None, type=socket.SOCK_STREAM)
    address = next(ipaddress.ip_address(row[4][0]) for row in records
                   if any(ipaddress.ip_address(row[4][0]) in subnet for subnet in PRIVATE))
    # The caller can request only the port picked and signed by this paired Mac
    # for this socket's fresh challenge. Even local callers cannot choose a port.
    hello = b'DLN2' + secrets.token_bytes(32) + str(address).encode().ljust(48, b'\0')
    incoming.settimeout(8)
    incoming.sendall(hello)
    size, = struct.unpack('!H', receive(incoming, 2))
    if not 1 <= size <= 4096:
        raise ValueError('invalid offer size')
    offer = json.loads(receive(incoming, size))
    port, expires = offer['port'], offer['expires']
    now = int(time.time() * 1000)
    if type(port) != int or not 1024 <= port <= 65535 or type(expires) != int or not now < expires <= now + 15000:
        raise ValueError('invalid offer')
    raw = decode(offer['cert'])
    if hashlib.sha256(raw).hexdigest() != target['fingerprint']:
        raise ValueError('wrong device')
    key = x509.load_der_x509_certificate(raw).public_key()
    key.verify(decode(offer['signature']), hello + struct.pack('!HQ', port, expires), padding.PKCS1v15(), hashes.SHA256())
    conn = socket.socket(socket.AF_INET if address.version == 4 else socket.AF_INET6, socket.SOCK_STREAM)
    try:
        conn.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b'ppp0\0')
        conn.settimeout(3)
        conn.connect((str(address), port))
        conn.settimeout(None)
        incoming.sendall(b'\x01')
        incoming.settimeout(None)
        return conn
    except BaseException:
        conn.close()
        raise


def copy(source, dest):
    try:
        while data := source.recv(65536):
            dest.sendall(data)
        dest.shutdown(socket.SHUT_WR)
    except OSError:
        for sock in (source, dest):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


if __name__ == '__main__':
    with open('/etc/dsh-vpn/targets.json') as file:
        target = json.load(file)[sys.argv[1]]
    with socket.socket(fileno=0) as incoming, connect_target(incoming, target) as outgoing:
        thread = Thread(target=copy, args=(outgoing, incoming), daemon=True)
        thread.start()
        copy(incoming, outgoing)
        thread.join()
