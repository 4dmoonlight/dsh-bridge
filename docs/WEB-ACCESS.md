# Open remote DSH Web with Google

1. Update the Hub and both Cross-device plugins. Sign into the same Hub with the same Google account on each Mac. Google identifies devices eligible for pairing.
2. To use FRP, set **本机 FRP 公网地址** on each Mac that will host views, for example `frp.example.com:6002`. Choose a distinct allowed TCP port for each Bridge and each mobile plugin. Save before exchanging cards. An empty address selects the encrypted Hub route.
3. On each Mac, click **显示本机配对卡**. Exchange the two public cards over a trusted channel such as AirDrop. Paste the other Mac’s card into **对方配对卡** and click **导入配对卡** beside its Google-discovered device. This pins each device’s certificate locally. A card includes its Hub, device ID, certificate fingerprint and optional FRP address. After changing the FRP address, reimport that Mac’s card.
4. Click **打开 Web** beside the paired Mac. The device row shows the active FRP or Hub route. The plugin hosts automatically after Google sign-in and restores access for paired Macs whenever DSH starts. **解除配对** removes a stored fingerprint and closes active views.

### FRP setup

With the [Bridge FRP client profile](DEPLOY.md#mobile-plugin-frp) installed under `~/.config/dsh-bridge-frp/`, enter its server hostname and a free **proxy** port in the panel. Keep the mobile plugin’s own proxy port reserved. The server must allow the Bridge port in frps and the firewall. Its control port (typically 7000) is separate. The plugin starts a dedicated outbound frpc when the signed-in host registers, using the existing token file and trusted server certificate. It looks for a cached mobile-plugin frpc or a binary on PATH. Set `DSH_BRIDGE_FRPC_BIN` to select an absolute executable path.

For an independently managed frpc, set `DSH_BRIDGE_FRPC_MODE=external` and map your public TCP port to `127.0.0.1:51988` on the target. `DSH_BRIDGE_FRP_LOCAL_PORT` overrides this loopback port when multiple DSH profiles share a Mac. Forward only to the Bridge listener. The listener checks the active Google lease and paired device certificate before admitting any HTTP/2 streams. The raw DSH Web port and native credentials stay local.

The Hub must be online for authorization on both paths. FRP is tried first for each new carrier, with a bounded handshake. If unreachable, the plugins establish the same mutually authenticated TLS 1.3 session over the Hub relay. A broken carrier closes its active streams. New browser requests can reconnect using the same unexpired lease. The plugin never replays an in-flight request.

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
- Removing a pairing on the target immediately closes its active relay sockets
  and prevents the removed device from reconnecting. It cannot
  undo actions already taken or revoke other independent DSH access paths.
  If another device is lost, remove its pairing on each target. Existing
  Web credentials are persistent, and legacy unpairing is not device revocation.
- The two plugins pin each other’s certificate independently of the Hub. The Hub can observe device identities and lease metadata. A forwarding service can see traffic timing and size. Device private keys reside in 0600 files in `~/.dsh/cross-device/`. Replacing a device key requires a fresh exchange on the two Macs. To rotate an expiring certificate, stop DSH, move the relevant `web-cert-*.json` to a protected backup, restart DSH, and remove and reimport that device’s card on its peers. Certificates are valid for one year.
- The viewing browser uses a fresh local hostname per session to keep cookies
  separate from its own DSH and other local services. Native DSH logins stay
  separate. The target runs
  its ordinary HTTP and WebSocket authentication locally; the new browser tab
  doesn't receive the target's DSH login cookie, and cannot visit the target's
  Cross-device settings or identity endpoints through the relay.
- The old DSH Web invitation and direct URL APIs remain on the Hub for older
  clients, but never grant access to this new relay. Legacy iOS/macOS session
  sync is separate and unchanged.
