# TizenWatched

Watched-style app for Samsung Tizen TVs. It is a free TizenBrew app module.
It uses the open MediaURL / Watched addon protocol and plays streams with the TV player (AVPlay).

## Files

- `app/index.html`, `app/style.css`: TV UI.
- `app/mediaurl.js`: MediaURL/Watched addon client (discovery, catalogs, item, sources, resolve, subtitles, tasks).
- `app/app.js`: views, focus/remote keys, modals, player. WebRTC (`RTCPeerConnection`) is disabled to block WebRTC leaks.
- `service/index.js`: local HTTP relay + VPN kill switch (TizenBrew `serviceFile`). Self-contained.
- `test/`: mock addon, static server, protocol / UI / relay tests.

## Desktop tests

Needs Node (v24 tested) and Chrome for the UI test.

```bash
# 1. Protocol tests (starts its own mock addon)
node test/protocol.test.js

# 2. Relay + kill switch tests (fake SOCKS5, fake readyz, local upstream)
node test/relay.test.js

# 3. UI flow test
node test/mock-addon.js 3111 &
node test/serve.js 8080 &
node test/ui.test.js
```

Open the app on the PC: `http://127.0.0.1:8080/index.html?addon=http://127.0.0.1:3111`

## Relay service (port 9180)

Run it on the PC with `node service/index.js` (or let TizenBrew start it on the TV).

Endpoints (127.0.0.1 only, CORS enabled):

- `GET /status`: mode, tunnel health, whitelist, credential load flag (never the credentials).
- `POST /config`: `{ "vpn": true, "lanHosts": ["192.168.1.50:3111"], "socksPort": 25344 }`.
- `POST /wg`: `{ "config": "<WireGuard .conf text>" }` saves `wg.conf` in the data folder (never echoed).
- `GET /probe`: Node version, arch, wireproxy binary check (`X_OK`), crash marker, `wg.conf` present.
- `GET|POST /fetch?url=...&h=<json headers>`: fetch an addon API URL (POST body forwarded).
- `GET /stream?url=...&h=<json headers>`: stream relay. Rewrites `.m3u8` URIs and `URI="..."` attributes to local relay URLs, passes `Range` for MP4.

VPN mode (fail closed):

- When `vpn` is on, internet targets go ONLY through the local SOCKS5 proxy (wireproxy). Hostnames go to the proxy, so DNS is inside the tunnel.
- The relay polls `http://127.0.0.1:9080/readyz` (wireproxy `--info`). Not 200, or a proxy failure: all internet requests get 503/502. There is no direct fallback.
- Private/local targets (127.x, 10.x, 192.168.x, 172.16-31, localhost, IPv6 local) are blocked unless the host (or host:port) is in `lanHosts`. This also applies to every redirect hop.
- Proxy credentials are decrypted in memory only from `VPN_ENC_PATH` (default `C:\Users\pascal\Desktop\userpass.enc`) with `VPN_KEY`, using AES-256-GCM (`scryptSync(key, 'tizen-salt', 32)`, 12-byte IV, 16-byte tag, `username:password`). They are never logged, returned, or written to disk.
- `POST /wg` accepts the WireGuard config text and saves it with mode 600 (no echo).

App integration: in Settings, turn on **VPN relay**. The app then sends add-on calls, images, subtitles and streams through the relay, and posts `{vpn:true, lanHosts:[...]}` with LAN add-on hosts from your Add-ons list. hls.js is bundled locally (`app/hls.min.js`) so the HTML5 fallback also stays inside.

## Publish for the TV

The TV loads modules from npm/CDN. Publish the folder as a public npm package (for example `tizenwatched`), or push it to GitHub and use `gh/<user>/<repo>`.

1. Change `name`, `version`, and fill `description` in `package.json` if needed. Keep `packageType`, `appPath`, `serviceFile`, `keys`, `files`.
2. `npm login` then `npm publish --access public` (or `npm pack` to check the file list first).
3. On the TV: open TizenBrew -> Module Manager -> Add -> enter the npm package name -> install -> launch. TizenBrew starts `service/index.js` when the module launches.

## VPN on the TV

1. Probe first: call `GET /probe` on the TV. It reports Node version, CPU arch, and whether a `wireproxy` binary in the data folder is executable (`X_OK`). Do not execute a downloaded binary on retail TV without this check; some TVs kill the shared service process on fork.
2. Get a WireGuard config: ProtonVPN free (account.protonvpn.com -> Downloads -> WireGuard configuration) for a first test, or ask FastestVPN support for WireGuard keys/config "for router".
3. Put the `wireproxy` ARM/ARM64 binary and `wg.conf` in the data folder (or add a download step), start wireproxy with `[Socks5]` on 127.0.0.1:25344 and `--info 127.0.0.1:9080`.
4. Enable VPN in the relay (`POST /config { "vpn": true }`). If `/readyz` is not 200, playback stops with "VPN offline".
