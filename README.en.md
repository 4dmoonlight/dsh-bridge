# dsh-bridge

Hub-mediated **session sync** for DeepSeek Harness (DSH). A Mac reads its local
sessions and pushes them to a hub you control; other devices read from the hub,
or ask it to fetch the live version from the Mac.

The native clients still synchronize sessions only, not terminals, files,
model settings or chat. The Cross-device plugin can also list paired devices and
open the original DSH Web running on a device in a new tab.

```
Mac (dsh-bridge)  ──push──►  hub server  ◄──list/read──  other clients
       ▲                        │
       └──── long-poll ─────────┘   live fetch while online, stored copy while offline
```

## Why this shape

Two mature implementations were used as references:

- [ds-harness-remote](https://github.com/liguobao/ds-harness-remote): WebSocket
  control plane, blind hub, Noise end-to-end encryption; the server never stores
  session content. Complete, but large.
- [dsh-mobile-plugin](https://github.com/WNLUO/dsh-mobile-plugin): host dials out
  over WSS with a binary frame codec and QR pairing.

This project keeps their core shape — **host dials outward, device identity on
every request, monotonic server revision, explicit live vs stored distinction** —
but swaps in plain HTTP with a long-poll and actually persists the snapshot:

- no public IP, inbound port, or certificate on the Mac;
- clients still see the last snapshot while the Mac is asleep;
- about 2.2k lines of implementation (900 server, 1.3k Mac), no build chain (zero-dependency server, one SwiftPM package).

The cost: the single-tenant hub holds plaintext offline session snapshots — see
[docs/SECURITY.md](docs/SECURITY.md).

## Quickstart

Requirements: macOS 13+, Node ≥ 22.5, Xcode command line tools, `zstd`
(`brew install zstd`).

```bash
git clone https://github.com/4dmoonlight/dsh-bridge.git
cd dsh-bridge
./install.sh all
```

The installer generates a hub token, starts the hub (LaunchAgent, port 8787),
builds and installs `dsh-bridge` to `~/.local/bin`, registers this Mac, and starts
the host loop (second LaunchAgent).

Verify:

```bash
~/.local/bin/dsh-bridge doctor
~/.local/bin/dsh-bridge push --limit 50
~/.local/bin/dsh-bridge list
```

GUI: `~/.local/bin/dsh-bridge ui`.

With session sync enabled, the plugin coalesces filesystem changes and periodically checks the inventory. A normal Mac push checks its device checkpoint with the Hub and skips reading and uploading confirmed, unchanged files. Explicit `--full` still reads the complete inventory. The device panel pauses background refreshes and reads current status when visible again.

## Open remote DSH in the browser

Install the deployment plugin on both Macs, sign in with the same Google account and click **打开 Web** beside the online device. Plugins automatically pin device certificates and prefer private FRP (STCP) when enabled, with encrypted Hub fallback. The device list marks new enrollments and supports immediate device revocation. [Setup and diagnostics](docs/WEB-ACCESS.md)

When both Macs and the Hub support renewal, an active paired Web view renews its authorization before expiry and keeps its original tab and WebSocket. Closing the tab releases its connection after the idle grace period. Revoking a device ends its authorization immediately.

Each remote computer has a VPN menu on the viewing Mac. Selecting a local profile prefers its private encrypted LAN endpoint, with FRP and Hub as fallbacks. The peers negotiate a one-use port when you open a device. See [private VPN access](docs/WEB-ACCESS.md#private-vpn-lan-access).

The Cross-device panel in a remote Web tab shows the route carrying that session. Use the viewing Mac to manage pairing, VPN selection and device revocation.

On the viewing Mac, open **跨设备 → 管理 VPN 配置** to view, add or edit local L2TP/IPSec profiles and their target Macs. Leave the password and shared secret blank when editing to retain them.

An optional Hub portal lets a phone or another computer connect with Google
using only a browser. The target must opt in separately, and the server can
read DSH traffic in this mode. See [browser-only access](docs/WEB-ACCESS.md#browser-only-entry-optional).

A remote Web view can load resources concurrently over one TLS tunnel. Upgrade the Hub and target plugin for the browser portal. Plugin-to-plugin access also uses the updated viewer plugin. [Benchmark instructions](docs/WEB-ACCESS.md#measuring-the-web-tunnel).

## Commands

| Command | Purpose |
| --- | --- |
| `register --hub URL --token T` | register this Mac, store a device token |
| `push [--limit N] [--full]` | Upload the 50 most recent sessions by default. A full push reads the entire inventory and aborts if an explicit limit is exceeded or a session cannot be read. |
| `serve` | host mode: periodic push + answer live hub fetches |
| `list [--query Q]` | list sessions on the hub |
| `show <id>` | print one session |
| `ui` | SwiftUI window |
| `doctor` | check sessions dir, zstd, config, hub health |
| `config` | print config (tokens masked) |

## Hub

Zero dependencies:

```bash
BRIDGE_PORT=8787 BRIDGE_DATA_DIR=~/.dsh-bridge/hub-data \
  node apps/server/src/index.js
```

For remote deployments always put it behind TLS (Caddy, nginx, Cloudflare Tunnel).
See [installation](docs/INSTALL.md). For the Hub, [optional release-driven deployments](docs/DEPLOY.md#optional-release-driven-automatic-deployments) do not restart the server on ordinary pushes.

The [AI-HUB mobile plugin](https://github.com/WNLUO/dsh-mobile-plugin) can use an optional [frp connection](docs/DEPLOY.md#mobile-plugin-frp) on the same Hub host. The plugin manages frpc on the Mac. The deployed Hub tag selects the frps version.

The optional [mobile protocol relay](docs/DEPLOY.md#mobile-protocol-relay) is built from the upstream Rust source pinned by the Hub tag. The plugin registers over WSS and phones reach the relay on a dedicated HTTPS hostname.

## Docs

- [docs/PROTOCOL.md](docs/PROTOCOL.md) — `bridge/1`, all endpoints and error codes
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — data paths and trade-offs
- [docs/INSTALL.md](docs/INSTALL.md) — install and troubleshooting
- [docs/SECURITY.md](docs/SECURITY.md) — threat model and limits
- [AGENTS.md](AGENTS.md) — install/verify playbook for coding agents

## Tests

GitHub Actions tests the Hub, plugin, release tooling and Apple clients on each PR and push to `main`. The macOS job also builds the iOS simulator app and checks live session fetch and offline fallback against a local Hub.

```bash
(cd apps/server && npm test)   # Hub auth, pairing, sync and forwarding
(cd packages/dsh-cross-device && npm test)  # session publishing, device panel and relay
python3 -B -m unittest discover -s scripts -p 'test_*.py'  # release selection, validation and rollback
(cd apps/macos && swift test)  # models, config, DSH v4 parsing
swift test --package-path apps/ios  # iOS session reading (on macOS)
bash scripts/e2e.sh           # native client live and stored paths
node scripts/e2e-web.mjs           # requires the dsh CLI; two local profiles, simulated Google and relay
node scripts/e2e-web.mjs --managed-frp  # real frps/frpc, routing and failover
node scripts/e2e-web.mjs --portal  # browser-only, native WebSocket and revocation
```

## Limits

- Legacy session sync does not transfer terminals, files, attachments or model
  settings. Remote DSH Web uses the capabilities DSH provides; paired Mac Web traffic uses end-to-end encryption over a private VPN, FRP or the Hub.
- Session sync is single-tenant: every valid sync token reads every stored
  session. Web-device credentials do not grant this access.
- Session-sync snapshots are stored in plaintext (2000 messages
  per session, 20k chars per message).
- Single-process storage (atomic JSON replace); never share a data dir between
  instances.
- The macOS host and iOS client continue to use the session-sync protocol;
  Web pairing uses separate authorization.

## License

MIT
