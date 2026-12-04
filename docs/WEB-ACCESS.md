# Open remote DSH Web with Google

1. Install the plugin built for your Hub on both Macs. Open **跨设备 → 使用 Google 登录** and choose the same Google account.
2. Click **打开 Web** next to an online Mac. Each plugin keeps its private key on that Mac. The trusted Hub introduces same-account device fingerprints; both ends pin the first fingerprint and require mutual TLS before opening native DSH.
3. Online Macs receive a macOS notification when another device enrolls. The device list also marks new enrollments for 24 hours. Choose **撤销设备** to invalidate that device’s Web credential across the account and close its active connections. Rejoining requires a fresh Google login.

### Automatic FRP

With the [Google STCP service](DEPLOY.md#google-stcp) enabled on the deployment, both plugins start outbound frpc clients. The target registers a private STCP service and the viewer opens a loopback visitor. Both obtain scoped credentials through the authenticated Hub. Each Mac needs only the deployment plugin and a Google login. On a clean Mac the plugin downloads the pinned macOS frpc release and verifies its SHA-256. The encrypted Hub carrier remains available during download or an FRP outage.

### Legacy TCP configuration

With the [Bridge FRP client profile](DEPLOY.md#mobile-plugin-frp) installed under `~/.config/dsh-bridge-frp/`, enter its server hostname and a free **proxy** port in the panel. Keep the mobile plugin’s own proxy port reserved. The server must allow the Bridge port in frps and the firewall. Its control port (typically 7000) is separate. The plugin starts a dedicated outbound frpc when the signed-in host registers, using the existing token file and trusted server certificate. It looks for a cached mobile-plugin frpc or a binary on PATH. Set `DSH_BRIDGE_FRPC_BIN` to select an absolute executable path.

For an independently managed frpc, set `DSH_BRIDGE_FRPC_MODE=external` and map your public TCP port to `127.0.0.1:51988` on the target. `DSH_BRIDGE_FRP_LOCAL_PORT` overrides this loopback port when multiple DSH profiles share a Mac. Forward only to the Bridge listener. The listener checks the active Google lease and paired device certificate before admitting any HTTP/2 streams. The raw DSH Web port and native credentials stay local.

The Hub must be online for authorization on all paths. A selected [private VPN](#private-vpn-lan-access) gets the first connection attempt. Automatic STCP gets a 1.2 s head start for visitor startup. Legacy TCP gets 350 ms. A failure starts Hub preparation immediately. A slow attempt can continue while the Hub also establishes mutual TLS. Only one path sends the lease admission preface. After two FRP failures or slow races, the Hub gets a 1.2 s head start for 30 s. Changing network interfaces or the endpoint resets that history. A broken carrier closes its active streams. New browser requests can reconnect using the same unexpired lease. The plugin never replays an in-flight request.

An active paired Mac view requests renewed authorization five minutes before its 29-minute lease ends. The Hub rechecks both Google device bindings and enrolled keys. The target confirms its saved peer and an authenticated browser session with an open request, WebSocket or recent activity. A successful renewal preserves the browser origin, session cookie and encrypted carrier. After a tab closes, the viewer releases its idle listener after 60 seconds. A Hub outage permits retries only until the last confirmed expiry. Older peers and portal views retain their original expiration. The Hub logs `lease.renew` and the viewer logs `view.renewed` under the original connection ID.

## Connection diagnostics

The device row shows the current carrier, the last successful connection’s handshake time and its 24-character log ID. The ID is a truncated, domain-separated hash of the lease ID. It grants no access. A reopened view receives a new lease, while a carrier reconnect inside a view keeps the ID.

The Hub emits one JSON object per event on stdout. The installed systemd service sends stdout to the journal, whose retention follows the server’s journald configuration. Each Mac plugin writes newline-delimited JSON to `~/.dsh/cross-device/connections.jsonl` with mode 0600. At 1 MiB it keeps the previous file as `connections.jsonl.1`. Collect both Macs’ files for a timeline across the three processes. Timestamps are UTC; elapsed times are measured locally.

On the Hub, paste the log ID from the device row after `cid=` and search the intended time window:

```sh
cid=0123456789abcdef01234567
journalctl -u dsh-bridge.service --since '24 hours ago' -o cat --grep="$cid"
```

On either Mac, use the same ID. This command also works before the first rotation:

```sh
cid=0123456789abcdef01234567
rg --no-filename --fixed-strings "$cid" "$HOME/.dsh/cross-device" -g 'connections.jsonl*'
```

- `lease.open` and `lease.close` delimit authorization on the Hub. `hub.carrier_requested` means a standby was prepared. `route.selected` on the viewer identifies the actual path. The target records `carrier.accept` or `carrier.rejected` when it can associate a request with a lease.
- `route.failed` records a bounded reason such as `dns`, `refused`, `timeout` or `authentication`. `frp_slow` means Hub won the race. `cooldown` means recent failures gave the Hub a head start. `endpoint.updated` confirms a verified address change.
- For missed state changes, search the plugin file for `state.catchup` or `state.resync`. The `feed`, `cursor_seq` and `changed_rows` fields distinguish Google presence from the sync sidebar. An expired cursor or Hub restart triggers a fresh snapshot. Session lists are refreshed per changed device. Commands and terminal input are never replayed.
- Connection diagnostics contain only event names, correlation IDs, timing, route and bounded status fields. Device keys, tokens, addresses, request URLs, session content and terminal input are excluded. Local files are bounded and best effort. Long-term storage can ingest the existing JSON stream without changing the protocol.

The field selection follows the [OpenTelemetry log data model](https://opentelemetry.io/docs/specs/otel/logs/data-model/) and the [OWASP guidance on log content](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude).

## Browser-only entry (optional)

A configured Hub serves the device list at its HTTPS origin plus /remote.
A viewing phone or computer needs only a browser. Sign into Google with the
same account as the target, then select an online target that has explicitly
allowed access from the server website. This opens the target’s actual DSH
Web, not a copy of its UI. The portal switch starts off after a DSH restart.
Turning it off disconnects active browser sessions. The original
plugin-to-plugin mode does not require enabling the browser mode.

**Trust the Hub and its HTTPS reverse proxy.** This mode terminates the Web
session on your server, which can read the DSH content and act with DSH owner
permissions while the portal lease is valid. The target’s native DSH cookie
stays on the target. The browser never receives a persistent Web device token.

Set BRIDGE_PORTAL_ORIGIN to the exact HTTPS origin of the existing Hub Google
callback, without a trailing slash. Set BRIDGE_PORTAL_DATA_DOMAIN to a separate
dedicated subdomain, such as views.example.net. Configure wildcard DNS and
correctly validated HTTPS for *.views.example.net. Route those hosts to the
same Hub process, preserving the original Host, and allow WebSocket upgrades.
By default the data origin uses standard HTTPS (443). For a separate HTTPS
listener on 8443, set BRIDGE_PORTAL_DATA_PORT=8443 and forward the complete
Host including :8443. This setting alone only changes the public data URL.
For direct TLS, also set BRIDGE_PORTAL_TLS_CERT_FILE and
BRIDGE_PORTAL_TLS_KEY_FILE to absolute paths readable by the Hub service. The
built-in listener binds IPv4 port 8443 and serves only the data origin. The
ordinary Hub stays on loopback. Renew the trusted wildcard certificate before
it expires; the built-in listener reads it on restart. A DNS-only listener
publishes the origin IP and may be unreachable from networks that block 8443.
Make the wildcard data host scope exclusive to the portal; disable response
caching, content modification and logging of query strings, headers or bodies.
Rate-limit new login attempts by trusted client IP at the edge. Verify TLS
on both legs if an external edge terminates public TLS. Never cache /remote or
data responses. The portal is off when both variables are unset. Partial or
mismatched configuration fails startup. Do not use path-based isolation on
the main Hub origin or reuse data hostnames across sessions. The login session
lasts one hour; individual views follow bounded relay leases and each uses a
different origin. The portal exposes native DSH Web and its MUX; it does not
expose target sign-in, cross-device controls, or arbitrary custom HTTP routes.
Use a current browser (Safari 16.4 or later); some native operations require
[Fetch Metadata headers](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Fetch-Site).

## Measuring the web tunnel

With an updated Hub and plugins, requests in a view share a pinned TLS tunnel.
Binary frames carry the encrypted bytes and each logical stream has its own
HTTP/2 flow-control window. Upgrading the Hub and target enables this for the
browser portal. For plugin-to-plugin access, upgrade the viewer plugin too.

Run `node scripts/bench-web-relay.mjs` for a repeatable portal benchmark.
It starts an isolated loopback Hub and host, launches a fresh headless Chrome
profile per sample, and measures first contentful paint of a synthetic page
with four blocking scripts totaling 480 KiB. It then downloads and uploads a reproducible
1 MiB binary fixture and verifies the content in both directions.
The navigation includes lease activation. Google login and device discovery
precede the measurement. Defaults are three samples and 80 ms of added round-trip
latency between the target and Hub. Set `CHROME_BIN`, `RTT_MS` or `SAMPLES` to
change the browser executable or test conditions.

## Hub setup: enable Google sign-in

Each computer signs in with the same allowlisted account. Upgrade both ends of
the device relay with the Hub. Old invitation-based Web identities can sign in
with Google without resetting their identity or legacy sync settings.

1. In [Google Auth Platform](https://developers.google.com/identity/gsi/web/guides/get-google-api-clientid),
   configure the consent screen, add your account as a test user if the app
   is in Testing, and create a **Web application** OAuth client. Add this exact
   **Authorized redirect URI** (use the Hub’s real public HTTPS origin):
   `https://hub.example.com/api/v1/web/google/callback`.
2. Set the following environment variables **only for the Hub process**.
   Store the client secret in a restricted file or in your service manager,
   not in the plugin, shell history, chat, or Git:

   ```dotenv
   BRIDGE_GOOGLE_CLIENT_ID=<Web OAuth client ID>
   BRIDGE_GOOGLE_CLIENT_SECRET=<Web OAuth client secret>
   BRIDGE_GOOGLE_REDIRECT_URI=https://hub.example.com/api/v1/web/google/callback
   BRIDGE_GOOGLE_ALLOWED_EMAILS=owner@example.com
   # Optional: only if signing in from DSH itself served at a non-loopback HTTPS origin:
   # BRIDGE_GOOGLE_RETURN_ORIGINS=https://dsh-mac.example.com,https://dsh-laptop.example.com
   ```

   If using the Linux systemd installer, keep these values in a separate
   root-only file (for example `/etc/dsh-bridge/google.env`) and point to it
   from a `systemctl edit dsh-bridge` drop-in with `[Service]` and
   `EnvironmentFile=/etc/dsh-bridge/google.env`. The deploy script regenerates
   the main environment file. Restart the Hub after configuring it. An
   unauthenticated `GET /api/v1/web/google/status` should return `{"enabled":true}`.
   Loopback HTTP is supported for local development. Other Hub origins must
   use HTTPS; use the exact same root Hub URL in the plugin.
3. On each computer, open **跨设备 → 使用 Google 登录**. Use the same Hub and
   Google account. With local DSH at `http://127.0.0.1:<port>` or `http://localhost:<port>`,
   no additional return origin is needed. If you are signing in from a DSH
   page already served at HTTPS, add its exact origin to the return allowlist.
   Finish in the browser where you started. Devices appear automatically.

## Access and revocation

- Mutually paired Macs on the same Google account have **DSH owner access**
  while the target plugin is running. This includes actions DSH itself allows, such as
  running Agent turns and using enabled terminals. It is not OS screen sharing.
- Revoking a device from another Mac deletes its registered identity and key, denies its existing token, and terminates its inbound and outbound Web leases. The account owner can explicitly sign in again. Other DSH credentials and work already performed have their own lifecycle.
- The first automatic key exchange trusts Google and the deployment Hub. A compromised account can enroll a new device, and a compromised Hub can introduce a new identity. Locally saved pins, including previously imported cards, cannot be silently replaced. After loss or expiry of a device key, revoke the old identity from a second Mac and sign in again to create a fresh identity and key. Keep local device keys under `~/.dsh/cross-device/` private.
- The viewing browser uses a fresh local hostname per session to keep cookies
  separate from its own DSH and other local services. Native DSH logins stay
  separate. The target runs
  its ordinary HTTP and WebSocket authentication locally; the new browser tab
  doesn't receive the target's DSH login cookie, and cannot visit the target's
  Cross-device settings or identity endpoints through the relay.
- The old DSH Web invitation and direct URL APIs remain on the Hub for older
  clients, but never grant access to this new relay. Legacy iOS/macOS session
  sync is separate and unchanged.

## Private VPN LAN access

Both Macs use plugin 0.2.2 or later. On the target Mac, sign in with Google. The plugin allocates its LAN port only when an authenticated viewer asks to open that device. Upgrading a 0.2.1 target retires the fixed listener automatically. If a previous `vpn-lan.json` specified an interface, that restriction still applies. Its old port setting is ignored. A fresh target needs no configuration file.

With plugin 0.2.3 on the viewing Mac, open **跨设备 → 管理 VPN 配置**. Click an existing profile to inspect or edit it, or choose **添加 VPN 配置**. Enter the gateway, account, shared secret and at least one paired Mac with its internal host or address. Choose a known device or enter its certificate fingerprint. Saving provisions or updates the local Lima guest. A connection-setting change restarts only that profile. Existing credential fields are write-only and can be left blank. Select a saved profile beside the intended device. The management calls require an authenticated owner at the local loopback DSH origin.

On the viewing Mac, install Lima 2.x and run the following command from the checkout. Keep the input outside Git with mode 0600. The installer uses a dedicated Debian guest, a full PPP-capable kernel, strongSwan and xl2tpd. It registers the guest to start at login. In the private JSON provide `gateway`, `username`, `password`, `psk` and `targets`. Each target key is the full paired certificate SHA-256 fingerprint and its value is the internal hostname or private IP of that Mac. Obtain the target fingerprint from its pairing card through a trusted channel. Optional `ike_proposals` and `esp_proposals` use values supplied by the VPN administrator. The installer sends credentials on standard input to the guest. Its secret files are root-readable. Use an IP or a hostname resolvable inside the guest.

```sh
python3 scripts/vpn/install-profile.py work 'Office VPN' < "$HOME/.config/dsh-private/vpn.json"
```

For an existing 0.2.1 profile, run `python3 scripts/vpn/upgrade-profile.py work` on the viewing Mac after upgrading its plugin. The helper migrates the existing target using its saved device certificate fingerprint. The VPN credentials and PPP connection remain in place.

Choose the profile beside the target computer, then open its Web view. The VPN guest generates a fresh challenge for its configured peer and resolves that peer’s internal address. Over an end-to-end encrypted Hub connection, the viewer asks the target to listen on that specific address. The target checks both device identity and lease, verifies that it owns the private address, and asks the OS for a free port. The guest checks the target’s signature, its own challenge and the offer expiry before connecting through PPP. The target closes its listener as soon as it admits the data connection. Unused offers expire within eight seconds. Lease cancellation, replacement and shutdown also release listeners.

Browser data on a successful VPN connection flows directly between Macs. Discovery, lease authorization and the encrypted negotiation use the Hub. If VPN preparation fails, the plugin tries FRP first when available, with encrypted Hub fallback. The device row shows the actual data route. Older peers can still connect through the existing FRP/Hub paths.

In a remote Web tab the Cross-device panel shows the route of the authenticated request stream. While visible, it refreshes every 15 seconds and after focus returns, including after a failover. An expired or unavailable route is never inferred from the selected VPN profile. The target serves only the view type and route at `GET /plugins/dsh-cross-device/view-context.json` after validating the view cookie. Device management remains local.

Use `limactl autostart disable dsh-vpn-work` and `limactl stop dsh-vpn-work` to stop the example guest and disable startup at login. Selecting the empty option on a single device restores normal FRP/Hub routing for that peer.
