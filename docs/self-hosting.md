# Running your own Riddler directory

The public directory at `openred.space/riddler` is free and runs on donations. You do not have to use it,
and for a company you probably should not: a private directory means your peer names, your
invite codes and your rendezvous traffic never touch anybody else's machine.

This is the same code that runs the public instance. There is no "community edition".

## What the server actually does

Two processes in one, and it is worth knowing what you are running:

| Port | What | Why it exists |
|---|---|---|
| 8021 | **Directory** | Accounts, devices, peer identity, invites, room membership. An HTTP JSON API under `/v1`. |
| 8020 | **Signalling** | WebRTC rendezvous. Peers exchange SDP and ICE candidates through it, then talk directly. Also the relay fallback for peers that cannot reach each other. |

**It stores no user content.** No message bodies, encrypted or otherwise. A message to a peer
who is offline waits in an outbox on the sender's disk. The signalling server answers
`undeliverable` and hands the envelope back rather than holding it.

What it does store: email addresses, peer names, public key packages, room membership and
invite codes. That is the whole schema, and `db.ts` carries an explicit
`DROP TABLE IF EXISTS mailbox` so a database that ran an older schema does not keep holding
anything.

## Point a client at it

One environment variable, on each machine:

```sh
export RIDDLER_SERVER=https://riddler.example.com
```

Nothing else in the client is host-aware. The signalling URL is not hardcoded anywhere: the
server reports it from `GET /v1/config`, so moving the deployment later is a server-side change
and clients pick it up on their next call.

## Build and run

Requires Node 20.10 or newer.

```sh
git clone https://github.com/michaelhairetis/riddler
cd riddler
npm install
npx tsc --build

RIDDLER_DB=/var/lib/riddler/riddler.db \
RIDDLER_API_PORT=8021 \
RIDDLER_SIGNAL_PORT=8020 \
RIDDLER_HOST=127.0.0.1 \
RIDDLER_SIGNAL_URL=wss://riddler.example.com/signal \
node server/dist/main.js
```

### Environment

| Variable | Default | Notes |
|---|---|---|
| `RIDDLER_DB` | `/var/lib/riddler/riddler.db` | SQLite. One file. Back it up. |
| `RIDDLER_API_PORT` | `8021` | Directory API. |
| `RIDDLER_SIGNAL_PORT` | `8020` | Signalling WebSocket. |
| `RIDDLER_HOST` | `127.0.0.1` | Loopback by default; put a reverse proxy in front for TLS. |
| `RIDDLER_SIGNAL_URL` | `ws://<host>:<port>` | 🔴 What the server **tells clients** to connect to. Must be reachable from a client, which `127.0.0.1` is not. |
| `RIDDLER_BASE_PATH` | *(empty)* | Set to e.g. `/riddler` only if you mount it under an existing site rather than its own domain. |
| `RIDDLER_OPEN_SIGNUP` | *(open)* | `0` makes it private. See below. |
| `RIDDLER_STUN_URLS` | public STUN | Comma-separated. Replace if you do not want clients contacting an outside STUN server. |

🔴 **`RIDDLER_SIGNAL_URL` is the one that goes wrong.** It is handed to clients, not used by the
server, so a wrong value produces a directory that answers every API call perfectly while no
peer can ever connect. If you set `RIDDLER_BASE_PATH`, these two must agree with your proxy
config or clients are sent to a URL that does not resolve.

## Make it private

By default anyone who can reach your server can create an account and use it. For a company
directory that is not what you want:

```
RIDDLER_OPEN_SIGNUP=0
```

Accounts can still be created, but a new one is inert until you enable it:

```sh
riddler-admin grant alice@example.com open 365   # 365 days
riddler-admin list
riddler-admin revoke alice@example.com
```

A client refused by a private directory is told plainly that riddler is free and this
particular directory is private, so nobody thinks they have hit a paywall.

## Behind nginx

The server binds loopback and expects a proxy to terminate TLS. Both the API and the WebSocket
need to be reachable:

```nginx
server {
    listen 443 ssl;
    server_name riddler.example.com;

    # Directory API. Every route is under /v1 or /health.
    location /v1/ {
        proxy_pass http://127.0.0.1:8021;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
    location /health {
        proxy_pass http://127.0.0.1:8021;
    }

    # Signalling. An idle channel is the normal state, not a stalled one, so the
    # read timeout must be long or nginx will cut live peers loose.
    location /signal {
        proxy_pass http://127.0.0.1:8020;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

🔴 **The long read timeout is not optional.** A riddler channel that nobody is actively using
looks exactly like a stalled connection to a default nginx config, which will close it after 60
seconds. Peers then appear to drop for no reason.

## As a systemd unit

```ini
[Unit]
Description=Riddler directory and signalling server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=riddler
Group=riddler
WorkingDirectory=/opt/riddler
ExecStart=/usr/bin/node /opt/riddler/server/dist/main.js
Restart=on-failure
RestartSec=5

Environment=NODE_ENV=production
Environment=RIDDLER_DB=/var/lib/riddler/riddler.db
Environment=RIDDLER_API_PORT=8021
Environment=RIDDLER_SIGNAL_PORT=8020
Environment=RIDDLER_HOST=127.0.0.1
Environment=RIDDLER_SIGNAL_URL=wss://riddler.example.com/signal
EnvironmentFile=-/etc/riddler/riddler.env

NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/riddler
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
MemoryMax=512M

[Install]
WantedBy=multi-user.target
```

The server handles ciphertext it cannot read and nothing it does needs the rest of the
filesystem, so the hardening above costs nothing.

## On a private network

If every peer is already on a VPN, you can skip the public internet entirely. Run the directory
on a WireGuard address, point `RIDDLER_SERVER` and `RIDDLER_SIGNAL_URL` at it, and peers will
negotiate host candidates on the VPN subnet without a STUN server at all. Set `RIDDLER_STUN_URLS`
to your own STUN server, or to an empty value, if you do not want ICE reaching outside.

## Checking it works

```sh
curl -fsS https://riddler.example.com/health          # {"ok":true}
curl -fsS https://riddler.example.com/v1/config       # must report your signalling URL
```

Then from a client machine:

```sh
export RIDDLER_SERVER=https://riddler.example.com
riddler signup you@example.com
riddler register this-machine
riddler status                                        # server line must be yours, enabled: yes
```
