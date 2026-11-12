# Environment and configuration reference

This file describes how a TracyHill RP deployment is configured: the environment variables each process reads, the
settings an administrator changes in the app, the commands an operator runs on the server, and the optional coding
panels. [`README.md`](README.md) covers installation.

**Contents**

- [How configuration works](#how-configuration-works)
- [1. Core runtime](#1-core-runtime): ports, paths, the session secret, proxies, logging
- [2. Chat providers](#2-chat-providers): server-wide API keys
- [3. Local embeddings](#3-local-embeddings): a self-hosted embeddings server
- [4. Subscription runner](#4-subscription-runner): Claude and ChatGPT subscription sign-ins
- [5. Email](#5-email)
- [6. Two-factor sign-in](#6-two-factor-sign-in)
- [7. Coding panels](#7-coding-panels): the optional Claude Code, Kimi (K3) and Codex workspaces
- [8. First-run setup and development](#8-first-run-setup-and-development)

---

## How configuration works

### Nothing is required

On a fresh clone, `docker compose up -d` starts a working server without a `.env` file. Every variable has a working
default, and the first start creates the deployment's own random session secret (see
[`SESSION_SECRET`](#session_secret)). The shipped `docker-compose.yml` marks `.env` as optional (`required: false`,
which needs Docker Compose 2.24 or later).

To change a setting, copy `.env.example` to `.env`, uncomment and edit the lines you need, and run
`docker compose up -d` again; Compose recreates the containers whose configuration changed. Every setting in
`.env.example` is commented out and shows its default, so a copied file changes nothing until you edit it.

### How a value reaches a container

The shipped Compose file runs four services:

| Service | What it runs | Loads `.env` |
|---|---|---|
| `tracyhill-rp-init` | one-shot preparation before the others start ([details](#the-init-service)) | yes |
| `tracyhill-rp` | the API, which also serves the web app | yes |
| `tracyhill-rp-worker` | the background job worker | yes |
| `tracyhill-rp-runner` | the [subscription runner](#4-subscription-runner) | no |

Each variable below says how the shipped Compose file treats it, in one of these terms:

- **Listed:** the service's `environment:` block names the variable as `${NAME:-default}`. A value from `.env`, or
  from the shell that runs `docker compose`, reaches the container (the shell's value wins); a blank or missing value
  gets the default shown.
- **`.env` only:** the service's `environment:` block does not name it, but the API, worker and init services load the
  whole `.env` file (`env_file`), so a line in `.env` reaches them unchanged (a blank line arrives blank). A variable
  exported only in the shell does not reach them.
- **Compose only:** Compose itself reads the value, from `.env` or the shell, to build the configuration.
- **Not passed:** the runner loads no `.env`, so a variable its `environment:` block does not list can be set only with
  an override file.

### Override file

Compose reads `docker-compose.override.yml` from the same folder, when it exists, and merges it into
`docker-compose.yml`. Use one for anything the base file does not cover: mounting a CA file for a coding panel
([§ 7](#making-a-ca-file-readable-inside-the-container)), adding an embeddings server
([§ 3](#running-an-embeddings-server-with-compose)), or setting a runner-only variable:

```yaml
services:
  tracyhill-rp-runner:
    environment:
      RUNNER_CODEX_IDLE_MS: "900000"
```

An override's `environment:` and `volumes:` entries are added to the base file's; an entry with the same variable name
or mount target replaces the base one.

### Admin: Server settings

Administrators change most of the server's behaviour in the app, under **Admin: Server settings**. Changes apply at
once, without a restart.

| Page | What it holds |
|---|---|
| Accounts | sign-up Off or Open (Open needs working email), whether sign-up asks people to accept the terms, and the terms and privacy texts |
| Two-factor | the two-step sign-in policy and its methods ([§ 6](#6-two-factor-sign-in)) |
| Email | SendGrid or SMTP, the sender, and a test email ([§ 5](#5-email)) |
| Shared keys | server-wide provider API keys ([§ 2](#2-chat-providers)) and server-wide Claude and ChatGPT sign-ins ([§ 4](#4-subscription-runner)) |
| Sessions | the hour and time zone of the daily sign-out |
| New sessions | the starting world stance and depiction tier of new sessions |
| Server | read-only: `TRUST_PROXY`, `ALLOWED_IPS`, and the state of each coding panel |

The values live in the database. Secrets entered there (the SendGrid key, the SMTP password and the shared keys) are
encrypted with a key derived from `SESSION_SECRET`; after saving, the page shows only that one is set and its last four
characters.

**A value set in the environment wins.** Where an environment variable sets something the page also offers, the page
shows the field locked ("Set in the server's configuration (.env)") and refuses changes to it:

| Variable | Locks |
|---|---|
| `SENDGRID_API_KEY` | the email provider, the SendGrid key and every SMTP field |
| `EMAIL_FROM` | the sender address |
| `EMAIL_FROM_NAME` | the sender name |
| a provider key such as `OPENAI_API_KEY` | that provider's shared key |

### What stays in the environment

Ports, `TRUST_PROXY`, `ALLOWED_IPS`, HTTPS and the coding panels are configured only in the environment: the app needs
them before it starts, and a wrong value saved from a web page could lock everyone out. HTTPS is not an app setting at
all. The app serves plain HTTP and expects a reverse proxy in front of it to provide HTTPS (see
[`TRUST_PROXY`](#trust_proxy)).

### Servers that predate Server settings

When the API starts on a database that already has accounts but no record of first-run setup (a database from an
earlier release), it records settings that keep the server's earlier behaviour: sign-up Open, two-factor Optional with
both the authenticator and email-code methods on, the daily sign-out at 3 AM America/New_York, and a starting world
stance of 1 and depiction tier of 0 for new sessions. A server set up through [first-run setup](#first-run-setup)
starts with sign-up Off, two-factor Optional with the authenticator method only, the daily sign-out at 3 AM in the time
zone of the browser that ran setup, and the built-in starting stance 4 and tier 3. Everything can be changed on the
page afterwards.

### Empty values

A blank value (`NAME=` in `.env`) counts as unset for most variables: everything the API reads through its
configuration loader (the coding panels' settings included), `LOG_LEVEL`, `DEFAULT_MODEL_ID`, the worker's
`SESSION_SECRET` and `PIPELINE_POLL_MS` (which logs a warning), and the variables of the init service and the runner.
The exceptions:

- `INLINE_WORKERS`, `CONTEXT_SCORING_WORKER` and `CHAT_PRECOMPOSER_OVERLAP` are on unless the value is exactly `0`, so
  a blank value turns them on.
- `SEED_DEMO_USER`, `MOCK_PROVIDER` and `EXPOSE_AUTH_CODES` are on only when the value is exactly `1`.
- The worker uses a blank `DB_FILE` as it is; under Compose a blank `DB_FILE` gets the listed default. A blank
  `WORKER_HEARTBEAT_FILE` means the default, for the worker and for its healthcheck alike.

### The init service

Compose runs `tracyhill-rp-init` to completion before it starts the API, the worker and the runner. It runs as root
and then exits. It:

1. hands `./data` to the app's user (UID 1001) when root owns it (Docker creates a missing bind-mount folder owned by
   root), leaves a folder owned by anyone else as it is, and creates `data/v2`;
2. creates the session secret in `data/v2/session.secret` on the first start when `SESSION_SECRET` is unset, and keeps
   it on every later start;
3. writes the runner's secret, derived from the session secret, to the small `secrets` volume, unless `RUNNER_SECRET`
   is set.

If it fails, nothing else starts, and `docker compose logs tracyhill-rp-init` says why. It stops with an error rather
than replace a `session.secret` file that holds fewer than 32 characters. Besides `SESSION_SECRET` and `RUNNER_SECRET`
it reads `RUNNER_SECRET_FILE` (set by the Compose file) and `INIT_DATA_DIR` (default `/app/data`; leave it unset).

### Running without Docker

The images use Node.js 24. Outside Docker:

- The npm scripts do not read `.env`: export the variables in each shell.
- Several defaults differ from the Compose file. `PORT` is 4010; inline workers are on unless `INLINE_WORKERS=0`;
  `ALLOWED_IPS` is empty, which allows every peer; `DB_FILE`, `WEB_DIST_DIR` and the session secret file
  (`data/v2/session.secret`) resolve against the process's working directory.
- `npm run start:api` and `npm run start:worker` run from the repository root, so the two share `./data`. The
  `dev:api` and `dev:worker` scripts run inside `apps/api` and `apps/worker`. With them, set the same absolute
  `DB_FILE` in both shells, and the same `SESSION_SECRET`: otherwise each process looks for its own
  `data/v2/session.secret`, and the worker refuses to start when it finds none.
- Run jobs in one place only: the API alone with inline workers, or the API with `INLINE_WORKERS=0` plus the worker.
- The subscription runner needs its own dependencies (`npm --prefix apps/runner ci`), then `npm run start:runner`.
  Give it a writable `RUNNER_DATA_DIR` (the default is `/srv/subscriptions`) and the same `SESSION_SECRET` (or
  `RUNNER_SECRET`) as the API and the worker, and point those two at it with `RUNNER_URL=http://127.0.0.1:7710` (the
  default names the Compose service).

---

## 1. Core runtime

### `SESSION_SECRET`

The deployment's root secret. It signs the session cookies, and the app derives two keys from it:

- an AES-256-GCM key (through HKDF-SHA256) that encrypts, in the database, every account's provider API keys and
  custom-endpoint keys, the authenticator-app secrets, and the secrets saved in Admin: Server settings (the SendGrid
  key, the SMTP password and the shared provider keys);
- the [runner's secret](#runner_secret), unless `RUNNER_SECRET` is set.

Passwords, recovery codes, invite links and trusted devices are stored as hashes and do not depend on it.

- **Default:** none to set. With the variable unset, the first start generates 48 random bytes from the system's
  secure random generator (96 hexadecimal characters) and stores them in `data/v2/session.secret` with mode 0600, which
  is `./data/v2/session.secret` on the host under Compose, wherever `DB_FILE` points. Under Docker the init service
  writes it before anything else starts; a bare-Node API writes it on its first start. A stored secret is never
  replaced: a file that exists but holds no usable secret (under 32 characters) stops the init service and the API
  until you fix or remove it, or set `SESSION_SECRET`.
- **Precedence:** a value in the variable always wins, and then nothing is stored. Otherwise every process uses the
  stored file. Under `NODE_ENV=test` the API uses a fixed development value instead.
- **Read by:** the init service, the API and the worker. The runner reads it only when you set it (to derive its own
  secret); otherwise it reads the derived secret the init service wrote.
- **Compose:** listed (blank when unset) for all four services, so a value in `.env` or exported in the shell reaches
  every one of them.
- **When to set it:** only to carry over an existing deployment's secret. Use a long random value, for example the
  output of `openssl rand -hex 48`.
- **Backups:** keep the secret with the database. A database restored without its `session.secret` file, or started
  with a different `SESSION_SECRET`, cannot decrypt the values listed above. Copying the whole `./data` folder keeps
  the two together.
- **Changing it** signs everyone out and makes every value it encrypts unreadable: each account enters its provider
  and custom-endpoint keys again (the Providers dialog flags them), an administrator enters the Server settings secrets
  again, and people with an authenticator app sign in with a recovery code (or have an administrator reset their
  two-factor) and set the app up again. Subscription sign-ins are not affected. Change it with the stack stopped
  (`docker compose down`, edit `.env`, `docker compose up -d`), so that every service starts with the new value and
  the init service writes the runner's new secret.

### `PORT`

The port the API listens on inside its container.

- **Default:** `3000` under Compose; `4010` when the API runs outside Docker
- **Read by:** the API
- **Compose:** listed for the API (`3000`). Compose also uses it as the container side of the published port and in
  the API's healthcheck.

### `HOST_PORT`

The port published on the Docker host. The app is reachable at `http://<host>:<HOST_PORT>`.

- **Default:** `3000`
- **Compose:** Compose only
- **Example:** `HOST_PORT=8080`. The value may include an address: `HOST_PORT=127.0.0.1:3000` publishes the port on
  the host's loopback interface only, for a reverse proxy on the same machine.

### `DB_FILE`

Path of the SQLite database.

- **Default:** `/app/data/v2/tracyhill-rp-v2.sqlite` under Compose; `data/v2/tracyhill-rp-v2.sqlite` under the working
  directory outside Docker
- **Read by:** the API, the worker, and the three server commands
  ([email adoption](#moving-email-from-env-into-server-settings), [recovery](#lost-phone-or-locked-out) and the
  re-encryption of a copied database's secrets, [README § Data persistence](README.md#data-persistence)), which take it
  from the app container's environment
- **Compose:** listed for the API and the worker
- **Notes:** the API and the worker create the folder when it is missing. Under Compose keep the file inside
  `/app/data`, the bind-mounted `./data`: anywhere else the database does not survive a container rebuild, and the
  app's user may not be allowed to write there.

### `WEB_DIST_DIR`

The built web app that the API serves.

- **Default:** `/app/apps/web/dist` under Compose, where the image build puts it; `apps/web/dist` under the working
  directory outside Docker
- **Read by:** the API
- **Compose:** listed for the API

### `INLINE_WORKERS`

Whether the API process also runs the background jobs (the campaign pipeline and the campaign wizard). With `1` the API
starts queued jobs itself; with `0` the dedicated worker picks them up by polling the database.

- **Default:** `0` under Compose; on (anything but `0`) outside Docker
- **Read by:** the API
- **Compose:** listed for the API (`0`)
- **Leave it at `0` under the shipped Compose file.** The worker container runs whatever this says, and two processes
  that both run jobs requeue each other's running jobs whenever either one starts. Use inline workers only where no
  dedicated worker runs, such as a single API started with Node.

### `CONTEXT_SCORING_WORKER`

Whether the per-turn retrieval scoring of context assembly (keyword activation with recursion, the remap of compressed
trigger keywords, the scene-present character match) runs on a worker thread of the API process. The scoring is pure
CPU work; on a large campaign it would otherwise hold up the API's other requests while a turn assembles.

- **Default:** on (anything but `0`, blank included)
- **Values:** `1` (a worker thread) or `0` (the API's main thread, with the same results)
- **Read by:** the API
- **Compose:** `.env` only
- **Failure behaviour:** if the thread cannot start, crashes, or takes longer than 30 seconds on a turn, that turn is
  scored on the main thread with the same results, a `context_assembly` warning is recorded in the system events, and
  the next turn starts a new thread. At start the API logs `retrieval scoring worker online`, or that the worker is
  disabled.

### `CHAT_PRECOMPOSER_OVERLAP`

Whether a campaign turn starts its two world-model helper calls, the antagonist-intent pass and the contested-action
classifier, alongside context assembly instead of after it. Neither call reads the assembled context, so running them
together shortens the wait before the reply starts. The state they write (nemesis promotion, threat-fuse burns, the
player's contest roll) is still applied in the original order.

- **Default:** on (anything but `0`, blank included)
- **Values:** `1` (overlap) or `0` (the serial order: assembly, then the intent pass, then the classifier)
- **Read by:** the API, so a change takes effect when the API container is recreated
- **Compose:** `.env` only
- **Notes:** every campaign turn records a "Pre-composer phases" note with each phase's duration in the turn's context
  information, which makes the two settings easy to compare. With overlap on, a turn's helper model calls run at the
  same time, which matters on a rate-limited provider account.

### `PIPELINE_POLL_MS`

How often the dedicated worker checks the database for queued jobs, in milliseconds.

- **Default:** `1000`
- **Read by:** the worker
- **Compose:** listed for the worker (`1000`)
- **Notes:** a blank or non-integer value, or one below 50, falls back to 1000 and the worker logs why (also in its
  start-up system event). The worker updates its heartbeat about every 15 seconds, or once per poll when the interval
  is longer; keep the interval well under 90 seconds, past which the container's healthcheck reports the worker
  unhealthy.

### `WORKER_HEARTBEAT_FILE`

The file the dedicated worker updates as its liveness signal, about every 15 seconds (see
[`PIPELINE_POLL_MS`](#pipeline_poll_ms)). The worker also updates a database row on the same schedule, which the API's
health endpoint and liveness checks read.

- **Default:** `/tmp/worker-heartbeat`
- **Read by:** the worker
- **Compose:** `.env` only
- **Healthcheck:** the worker container's healthcheck reads the same variable from the container's environment (a
  blank value means the default) and reports the container unhealthy when the file is more than 90 seconds old.

### `TRUST_PROXY`

Tells the API that reverse proxies sit in front of it, and how many.

- **Default:** off
- **Values** (any letter case): `1`, `true`, `yes` or `on` trust one proxy; `0`, `false`, `no`, `off` or blank turn it
  off; a whole number of 2 or more trusts that many proxies in a row; anything else is handed to Express as a list of
  trusted addresses, subnets or presets (for example `loopback, 192.0.2.10`), which Express checks at start, so an
  invalid entry stops the API.
- **Read by:** the API
- **Compose:** listed for the API (`false`)
- **Effect:** with trust on, Express takes the client's address from `X-Forwarded-For` and the protocol from
  `X-Forwarded-Proto`, so the per-address limits on sign-in, setup and verification codes count each client
  separately. Turning it on also marks the session cookie `Secure`, lets the trusted-device cookie be `Secure` on
  requests the proxy reports as HTTPS, and adds a `Strict-Transport-Security` header (one year, subdomains included).
- **Set it** when a reverse proxy that provides HTTPS connects to the app. With trust on, the app sets the session
  cookie only on requests the proxy reports as HTTPS (`X-Forwarded-Proto: https`), so without such a proxy nobody can
  stay signed in. Leave it off when browsers connect to the app directly.
- **Count only the proxies between the client and the container.** Use `1` when the proxy connects to the container
  directly, and a larger number only when several proxies really are chained. Too low a count makes the nearest
  proxy's address everyone's address, so all clients share one rate-limit budget; too high a count lets a client pick
  its own address with a forged `X-Forwarded-For`.
- Shown read-only in Admin: Server settings, Server page.

### `ALLOWED_IPS`

Restricts which hosts may open connections to the API, normally your reverse proxy. It checks the TCP peer of each
connection and never `X-Forwarded-For`, so it does not filter end users.

- **Default:** `*` under Compose; empty outside Docker. Both allow every peer.
- **Values:** `*`, blank, or a comma-separated list of exact IP addresses. Ranges and CIDR notation are not supported.
- **Read by:** the API
- **Compose:** listed for the API (`*`)
- **Example:** `ALLOWED_IPS=192.0.2.10` (the reverse proxy's address)
- **Notes:** an IPv4-mapped IPv6 peer (`::ffff:192.0.2.10`) matches its plain IPv4 entry. `127.0.0.1` and `::1` always
  pass; inside a container they are the container itself, which the healthcheck uses. Under Docker, list the address
  the container sees: connections from other machines normally keep their own address, while connections made to the
  published port from the Docker host itself normally arrive from the Compose network's gateway. A refused connection
  gets `403 {"error":"forbidden"}`. Shown read-only in Admin: Server settings, Server page.

### `CUSTOM_ENDPOINT_ALLOW_HOSTS`

Host names whose custom endpoints may point at private addresses. Accounts add OpenAI-compatible endpoints under
**Options → Providers → Custom Endpoints**, and by default each endpoint's base URL must resolve to a public address
(loopback, private, link-local, carrier-grade NAT, multicast and reserved ranges are refused). A host listed here
skips that check, which allows a server on your own network such as LM Studio or Ollama.

- **Default:** empty
- **Values:** comma-separated host names, matched without regard to letter case
- **Read by:** the API
- **Compose:** `.env` only
- **Example:** `CUSTOM_ENDPOINT_ALLOW_HOSTS=lmstudio.local,ollama.lan`
- **Security:** every custom endpoint must still use `https://`, listed or not, so a server on your network needs a
  certificate the API container trusts. List only hosts you control: a listed host lets accounts make the API send
  requests into your network.

### `LOG_LEVEL`

Verbosity of the structured JSON logs.

- **Default:** `info` (blank means `info`)
- **Values:** `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent`. An unknown value stops the process at
  start.
- **Read by:** the API and the worker
- **Compose:** listed for the API, the worker and the runner (`info`); the runner does not use it

### `DOCKER_LOG_MAX_SIZE` / `DOCKER_LOG_MAX_FILE`

Rotation of the container logs (Docker's `json-file` driver), for every service.

- **Defaults:** `10m` and `5` (up to five files of 10 MB per container)
- **Compose:** Compose only
- **Example:** `DOCKER_LOG_MAX_SIZE=50m`, `DOCKER_LOG_MAX_FILE=3`

### `DEFAULT_MODEL_ID`

A deployment-wide default chat model. When it names a chat model in the app's catalog, it replaces the built-in
default wherever a default applies: new blank sessions, the campaign wizard's model picker, and the model every
automated worker or helper falls back to. Explicit session, wizard and job choices still win.

It applies to the accounts that can use its model. For an account that cannot (no key or sign-in for that model's
provider), a new session starts as described below for a server without the variable, every helper and worker dial is
written into the session so none of them falls back to the variable's model, and the wizard and the lorebook import
preselect a model the account has. While an account can use no provider at all, the variable's model stands.

Without it, a new session (a campaign's session, the wizard's or a lorebook import's, or a session outside any campaign)
starts on Claude Opus 4.6 when the
account can use it: `claude-opus-4-6` with an Anthropic key, else `claude-opus-4-6-bridge` with a Claude sign-in. When it
cannot, the session starts on the first catalog model of the first provider the account can reach, in this order:
Anthropic, Claude sign-in, OpenAI, ChatGPT sign-in, Google, xAI, DeepSeek, Moonshot, Z.ai, Xiaomi, Fireworks, GMICloud,
then the account's custom endpoints. "Can reach" counts the account's own key or sign-in, a server-wide one, and the
environment's keys. The helper and worker dials keep their shipped Claude defaults when the account has a Claude
sign-in; with an Anthropic key and no sign-in they move to the same models through the API, and otherwise to the
session's own model. The choices are written into the session.

An administrator can give one account its own model for new sessions in Admin: Users. It comes first for that account
whenever the account can use it, ahead of this variable and the built-in default, and covers the same sessions.

Embedding models are not affected by this variable. A new session whose account cannot reach Google's embedding model
embeds with OpenAI's `text-embedding-3-large`, or with the local server when `LOCAL_EMBEDDING_URL` is set, and keeps the
Google default otherwise (keyword retrieval only until one is available). Engine settings belong to each session.

- **Default:** unset (each surface keeps its built-in default)
- **Example:** `DEFAULT_MODEL_ID=claude-sonnet-4-6`
- **Read by:** the API and the worker
- **Compose:** `.env` only
- **An invalid id** is ignored, the built-in defaults stay in effect, and the API reports it as a catalog error at
  start. With `NODE_ENV=production` (the Compose setting) it logs the error, records it in the system events and keeps
  running; with any other `NODE_ENV` the API refuses to start.

### `TZ`

The time zone a new server's daily sign-out falls back to.

- **Default:** unset, which means UTC for this purpose
- **Read by:** the API
- **Compose:** `.env` only
- **Notes:** first-run setup normally records the time zone of the browser that ran it; `TZ` applies when that browser
  reported no zone the server knows, and before setup has run. After setup the zone is a Server setting (Sessions
  page). `TZ` is also the standard variable for a process's local time zone. It must be an IANA time zone name such as
  `Europe/Berlin` or `America/New_York`: POSIX forms the operating system also accepts (`CET-1CEST`, `UTC0`,
  `EST5EDT,M3.2.0,M11.1.0`, `:/etc/localtime`) are not zone names to the API, so do not set one. If one is set, the
  API uses UTC instead and records a warning among the system events; a stored Sessions zone that cannot be loaded
  falls back the same way, with an error event, until the page is saved again.

---

## 2. Chat providers

Every provider key is optional. For each provider, an account uses its own key when it has one (**Options →
Providers**); otherwise it uses the server's key, which is the environment variable when that is set and otherwise the
shared key saved in **Admin: Server settings → Shared keys**. Setting the variable locks that provider's shared key on
the page. Every account without a key of its own can use a server key, and the provider charges that use to the key's
owner. Keys are read whenever a model runtime is built, so a shared key saved on the page applies from the next turn;
a change to the environment needs `docker compose up -d`.

An account's own keys are encrypted in the database (see [`SESSION_SECRET`](#session_secret)), and no status response
returns a stored key, only a short preview.

| Variable | Provider and what it unlocks | Compose | Where to get a key |
|---|---|---|---|
| `ANTHROPIC_API_KEY` | Anthropic: Claude models | listed | [console.anthropic.com](https://console.anthropic.com/) |
| `DEEPSEEK_API_KEY` | DeepSeek models | listed | [platform.deepseek.com](https://platform.deepseek.com/) |
| `FIREWORKS_API_KEY` | Fireworks AI: Kimi K3.1 Pro, K3 and K3 Fast | `.env` only | [fireworks.ai](https://fireworks.ai/) |
| `GMICLOUD_API_KEY` | GMICloud: Xiaomi MiMo models | `.env` only | [gmicloud.ai](https://www.gmicloud.ai/) |
| `GOOGLE_API_KEY` | Google: Gemini models, Google embeddings | listed | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) |
| `MOONSHOT_API_KEY` | Moonshot AI: Kimi K3.1 Pro (and HighSpeed), K3 and K2.6 | `.env` only | [platform.moonshot.ai](https://platform.moonshot.ai/) |
| `OPENAI_API_KEY` | OpenAI: GPT models, OpenAI embeddings | listed | [platform.openai.com](https://platform.openai.com/api-keys) |
| `XAI_API_KEY` | xAI: Grok models | listed | [console.x.ai](https://console.x.ai/) |
| `XIAOMI_API_KEY` | Xiaomi MiMo models | `.env` only | [platform.xiaomimimo.com](https://platform.xiaomimimo.com/) |
| `ZAI_API_KEY` | z.ai: GLM models | listed | [z.ai](https://z.ai/) |

All ten are read by the API and the worker; "listed" means listed for both.

**Embeddings.** Semantic and hybrid retrieval need an embedding provider. New sessions use hybrid retrieval with
Google's embedding model, so a session whose account has no Google key of its own, on a server without one, falls back
to keyword retrieval and records a warning in the system events. A session can switch to an OpenAI model or to a
[local model](#3-local-embeddings) in its Context Engine settings.

**Custom endpoints.** Any OpenAI-compatible service (OpenRouter, LM Studio, Ollama, Together AI, Groq, vLLM and
others) can be added per account under **Options → Providers → Custom Endpoints**, with no environment variable. Each
endpoint must use `https://`, and one on your own network also needs its host listed in
[`CUSTOM_ENDPOINT_ALLOW_HOSTS`](#custom_endpoint_allow_hosts).

---

## 3. Local embeddings

Semantic retrieval can compute its embeddings on an OpenAI-compatible embeddings server you run yourself (Hugging Face
Text Embeddings Inference, Ollama, LM Studio, vLLM and similar) instead of OpenAI or Google. No API key is needed, and
the lorebook text goes only to the server you configure. The `local:` embedding models stay unavailable until
`LOCAL_EMBEDDING_URL` is set; nothing changes for sessions that use other embedding models.

### `LOCAL_EMBEDDING_URL` / `LOCAL_EMBEDDING_KEY`

- **`LOCAL_EMBEDDING_URL`:** the server's base URL, ending in `/v1`. The app posts to `<URL>/embeddings` with
  `{"input": [...], "model": "<name>"}`, where the name is the model id after `local:`. Plain `http://` works, and the
  private-address check of custom endpoints does not apply to this server-level setting.
- **`LOCAL_EMBEDDING_KEY`:** optional; sent as `Authorization: Bearer <key>` for servers that require one.
- **Default:** unset (the local models are unavailable)
- **Read by:** the API and the worker, so lorebook updates made by background jobs use the same server
- **Compose:** `.env` only
- **Example:** `LOCAL_EMBEDDING_URL=http://embeddings.lan:11434/v1`

### Models

| Model id | Dimensions | Notes | Starting threshold |
|---|---|---|---|
| `local:nomic-embed-text-v1.5` | 768 | Runs well on a CPU. The app adds the `search_document:` and `search_query:` prefixes the model was trained with. | 0.35 |
| `local:bge-m3` | 1024 | Larger and heavier to run. No prefix. | 0.55 |

The server must answer to the model name after `local:` (`nomic-embed-text-v1.5` or `bge-m3`).

Cosine similarity runs on a different scale for each model family, so a good semantic threshold depends on the model.
The starting thresholds above are estimates recorded in the model catalog; the app does not show or apply them. Each
session's similarity threshold (default 0.25) is set in its Context Engine settings; check retrieval on a few known
turns before relying on a value.

### Using a local model

1. Set `LOCAL_EMBEDDING_URL` (and `LOCAL_EMBEDDING_KEY` if needed) in `.env` and run `docker compose up -d`.
2. Open a session's **Context Engine** settings, page **Context**, group **Retrieval**. Set **Retrieval mode** to
   Semantic or Hybrid and choose a Local model under **Embedding model**.
3. Switching the embedding model re-embeds the session's whole campaign (disabled entries included) in the background,
   skipping entries already embedded with the same text under that model. Start and result are recorded in the system
   events, and retrieval is keyword-only until it finishes. Vectors are stored per model, so switching back to an
   earlier model reuses the vectors that are still current.
4. The lorebook panel's **Rebuild Embeddings…** re-embeds the campaign's enabled entries on demand: only the stale and
   missing ones, or all of them.

A session set to a local model while `LOCAL_EMBEDDING_URL` is unset falls back to keyword retrieval and records a
warning. Each request to the local server may take up to 120 seconds, and indexing sends up to 32 entries per request.

### Running an embeddings server with Compose

Either example goes in `docker-compose.override.yml` next to `docker-compose.yml`. The service joins the app's Compose
network, where the API and the worker reach it by its service name; no port needs to be published on the host. Run
`docker compose up -d` afterwards.

**Hugging Face Text Embeddings Inference** (serves one model; downloads it on the first start):

```yaml
services:
  embeddings:
    image: ghcr.io/huggingface/text-embeddings-inference:cpu-1.9
    command: ["--model-id", "nomic-ai/nomic-embed-text-v1.5", "--pooling", "mean", "--served-model-name", "nomic-embed-text-v1.5"]
    volumes:
      - embeddings-data:/data
    restart: unless-stopped

volumes:
  embeddings-data:
```

With `LOCAL_EMBEDDING_URL=http://embeddings/v1` in `.env`. On an ARM host use the `cpu-arm64-1.9` tag.

**Ollama:**

```yaml
services:
  embeddings:
    image: ollama/ollama:latest
    volumes:
      - ollama-models:/root/.ollama
    restart: unless-stopped

volumes:
  ollama-models:
```

With `LOCAL_EMBEDDING_URL=http://embeddings:11434/v1` in `.env`. Ollama's library calls the nomic model
`nomic-embed-text`, so pull it and copy it to the name the app sends; `bge-m3` already has the right name:

```bash
docker compose exec embeddings ollama pull nomic-embed-text
docker compose exec embeddings ollama cp nomic-embed-text nomic-embed-text-v1.5
docker compose exec embeddings ollama pull bge-m3
```

---

## 4. Subscription runner

The `tracyhill-rp-runner` service serves the composer's subscription-backed models: the `-bridge` Claude models through
the Claude Code binary bundled with the Claude Agent SDK, and the `-codex-bridge` ChatGPT models through the Codex
app server. Both official binaries are installed when the runner image is built (versions pinned in
`apps/runner/package.json`).

Each account signs in to its own subscription under **Options → Providers → Subscriptions**. An administrator can also
connect a server-wide Claude or ChatGPT sign-in under **Admin: Server settings → Shared keys**, which every account
without its own sign-in then uses; the page warns that sharing a subscription may get that account banned. A
subscription model appears in an account's pickers once its own sign-in, or the server-wide one, is connected. The
runner keeps one credential home per account, written only by the official binaries, on the named volume
`subscriptions`; the app never sees a token. That volume is not part of `./data`: a backup of `./data` does not include
the sign-ins, and `docker compose down -v` deletes them.

The runner publishes no port. The API and the worker reach it over the Compose network with a shared secret, and
nothing needs to be set for the shipped deployment.

### `RUNNER_URL`

Base URL of the runner. The API and the worker call `/v1/messages`, `/v2/composer/messages`, `/accounts/...`, `/homes`
and `/healthz` under it.

- **Default:** `http://tracyhill-rp-runner:7710` (the Compose service name)
- **Read by:** the API and the worker
- **Compose:** listed for the API and the worker
- **Example:** `RUNNER_URL=http://runner.example.internal:7710` for a runner on another host
- **Notes:** 15 seconds after it starts, the API checks the runner's `/healthz` and records a warning in the system
  events when the runner cannot be reached.

### `RUNNER_SECRET`

The bearer secret between the API and worker on one side and the runner on the other.

- **Default:** derived from the session secret (HKDF-SHA256, salt `tracyhill-rp`, info `runner-secret`). Under Compose
  the init service writes the derived value to the `secrets` volume for the runner, so the runner never holds the
  session secret itself.
- **Read by:** the API, the worker, the init service (which writes nothing when it is set) and the runner
- **Compose:** listed for all four
- **When to set it:** for a runner on another host: set the same value for the API, the worker and the runner.
  `openssl rand -hex 32` prints a suitable value.

### `RUNNER_MEMORY_LIMIT`

The runner container's memory cap (Compose `mem_limit`). Every Claude turn runs a Claude Code process for its duration,
and every signed-in ChatGPT account keeps a Codex app server running while it is in use.

- **Default:** `3g`
- **Compose:** Compose only

### Runner-only variables

The runner reads these itself. The shipped Compose file sets the first three and passes none of the others, so set
those in a [`docker-compose.override.yml`](#override-file) under `tracyhill-rp-runner`.

| Variable | Default | What it does |
|---|---|---|
| `RUNNER_PORT` | `7710` | Listening port. Compose sets `7710`, which `RUNNER_URL` and the runner's healthcheck also use. |
| `RUNNER_DATA_DIR` | `/srv/subscriptions` | Where the credential homes live; the `subscriptions` volume is mounted here. |
| `RUNNER_SECRET_FILE` | `/run/tracyhill-secrets/runner.secret` | Where the init service writes, and the runner reads, the derived secret. |
| `RUNNER_CODEX_IDLE_MS` | `1800000` (30 minutes) | A signed-in account's Codex app server stops after this long unused. |
| `CLAUDE_CODE_MAX_OUTPUT_TOKENS` | `64000` | The output cap of a Claude Code process whose request names none; a request's own `max_tokens` (the API sends the model's catalog figure) replaces it. |
| `MAX_BODY_BYTES` | `104857600` (100 MiB) | The largest request body the runner accepts. |
| `CODEX_BIN` | `apps/runner/node_modules/.bin/codex` | The Codex binary. |
| `CLAUDE_CLI_WRAPPER` | `apps/runner/cli-wrapper.sh` | The script that starts the SDK's bundled Claude Code binary (behind a pipe, which keeps very large inputs readable for it). |

The runner refuses to start when it has no secret at all (no `RUNNER_SECRET`, no `SESSION_SECRET`, and no secret file
from the init service). Its `/healthz` reports the versions of the two binaries.

---

## 5. Email

The server sends email for sign-up verification codes, forgot-password codes, email codes at sign-in
([§ 6](#6-two-factor-sign-in)), confirming the deletion of one's own account, and adding or changing an account's email
address. Without working email, the sign-in page offers neither sign-up nor forgot-password, administrators create
accounts or invite links and reset passwords in **Admin: Users**, and accounts cannot delete themselves or change
their email address.

### Setting it up in the app

In **Admin: Server settings → Email**, choose what to **Send email with**:

- **SendGrid:** an API key with the Mail Send permission.
- **SMTP:** the server's host name, its port and encryption, and a username and password if it needs them. STARTTLS
  (the default, usually port 587) upgrades the connection and refuses to send when the server cannot; TLS (usually
  port 465) encrypts from the first byte; None sends unencrypted, for a relay on a network you trust.

Enter the sender address (your provider may require it to be verified) and the sender name (blank uses
`TracyHill RP`), save, then use **Send test**. Email counts as working only after a test succeeds with exactly the
saved settings; any later change makes it untested until the next successful test. The SendGrid key and the SMTP
password are stored encrypted (see [`SESSION_SECRET`](#session_secret)).

### `SENDGRID_API_KEY`

Sends email through SendGrid with this key and takes precedence over the page: email counts as working without a test,
and the page shows the provider, the key and the SMTP fields locked.

- **Default:** unset (email comes from the page)
- **Read by:** the API
- **Compose:** listed for the API (blank)
- **Where to get one:** [app.sendgrid.com](https://app.sendgrid.com/settings/api_keys), with the Mail Send permission

### `EMAIL_FROM`

The sender address. Set here, it locks the sender address on the page.

- **Default:** unset: the address saved on the page. With `SENDGRID_API_KEY` set and no address anywhere, mail goes out
  from `noreply@example.com`, which SendGrid accepts only from a verified sender, so set a verified address.
- **Read by:** the API
- **Compose:** listed for the API (blank)

### `EMAIL_FROM_NAME`

The sender name. Set here, it locks the sender name on the page.

- **Default:** unset: the name saved on the page, else `TracyHill RP`
- **Read by:** the API
- **Compose:** listed for the API (blank)

### Moving email from `.env` into Server settings

A server that sends with `SENDGRID_API_KEY` (and possibly `EMAIL_FROM` and `EMAIL_FROM_NAME`) keeps doing so, with the
page locked. To hand email over to the page without a gap, run the adoption command in the app container once the
current version has started:

```bash
docker compose exec tracyhill-rp node --import tsx apps/api/src/deployment/adoptEnvEmailMain.ts --to <address>
```

It saves the values the server sends with today (including the defaults it falls back to) as the page's SendGrid
settings, the key encrypted, then sends a test email to `<address>` using only the stored copy, and records the result
with the same audit entries the page writes. Nothing secret is printed.

- **Exit 0:** the stored settings work on their own. Remove `SENDGRID_API_KEY`, `EMAIL_FROM` and `EMAIL_FROM_NAME` from
  `.env` and run `docker compose up -d`; the page then shows email from settings, working and unlocked. Until then the
  environment keeps winning.
- **Exit 2:** the test failed. The values are stored but unproven, so keep the `.env` lines until a test succeeds.
- **Exit 1:** the command stopped with an error and printed the reason, for example because `SENDGRID_API_KEY` is not
  set or `--to` is not a valid address.

---

## 6. Two-factor sign-in

Two-step sign-in has no environment variables. An administrator sets it in **Admin: Server settings → Two-factor**.

### Policy and methods

- **Off:** nobody is asked for a second step, even where one is set up.
- **Optional:** accounts that have a second step are asked for it; the others sign in with their password.
- **Required:** everyone is asked. Anyone without a second step sets up an authenticator app at their next sign-in,
  before reaching the app, administrators included. A trusted device skips the code, never the setup.

The methods are:

- **Authenticator app** (TOTP: six digits, 30-second steps, SHA-1; one step of clock drift is accepted either way, and
  each code works once). It needs no email. Required needs this method, because it is how someone without a second
  step sets one up.
- **Email codes:** a code sent at sign-in to every account whose email address is verified, while email works
  ([§ 5](#5-email)).

Optional and Required need at least one method. Authenticator codes depend on the server's clock, so keep it
synchronized.

When email stops working, nobody is asked for an email code. Under Optional an account whose only second step is email
then signs in with its password alone; under Required it is asked to set up an authenticator instead. Each such
sign-in records an error in the system events.

### Signing in

People set up an authenticator under **Options → MFA**: a QR code or the key to type, confirmed with a current code.
Setup shows ten one-time recovery codes once (they can be regenerated later and are stored hashed). At sign-in, after
the password, the person enters the authenticator code, a recovery code, or, where the server allows it, an email code.
"Trust this device" skips the second step on that device for 30 days, for up to 10 devices per account.

### Lost phone or locked out

An administrator resets someone's two-step sign-in in **Admin: Users** (open the person, then Reset two-step sign-in), which removes the authenticator,
the recovery codes and the trusted devices. For the administrator's own account, or when nobody can sign in, run the
recovery command in the app container:

```bash
docker compose exec tracyhill-rp node --import tsx apps/api/src/deployment/recoverAccountMain.ts --user <name> --reset-two-factor
```

| Flag | Effect |
|---|---|
| `--user <name>` | The account to work on (letter case does not matter). Needed with the next two flags. |
| `--reset-two-factor` | Removes the account's authenticator, recovery codes and trusted devices. |
| `--new-password` | Sets a new random 16-character password, prints it once, and signs the account out everywhere. Change it afterwards under Options → Password. |
| `--two-factor-off` | Turns two-step sign-in off for the whole server; needs no `--user`. Restart the app afterwards (`docker compose restart tracyhill-rp`), because the API caches its settings. Turn it back on in Admin: Server settings once you are signed in. |
| `--help` | Lists the flags. |

Flags can be combined in one run. Every run writes an entry to the audit log.

---

## 7. Coding panels

Administrators can open three full-screen coding workspaces from the **Coding** menu (desktop layout): **Claude
Code**, **Kimi (K3)** and **Codex**. All three run on one agent service that ships in this repository,
`tools/coding-agent-service`. It runs outside Docker, on the machine the agents should work on and under the account
they should work as, and the API connects to it over HTTPS with a shared secret. The service runs Claude Code through
the Claude Agent SDK for the Claude Code panel, the same Claude Code pointed at Moonshot's Anthropic-compatible
endpoints for the Kimi panel, and the Codex App Server for the Codex panel. The composer's `-codex-bridge` chat models
do not use this service; they run on the [subscription runner](#4-subscription-runner), like the `-bridge` models.

**What the agents can do.** They act on that machine as the service's account. In the Claude Code and Kimi panels'
**Full Execution** mode and in the Codex panel's **YOLO** mode they read and change files and run commands with all of
that account's access, without asking first. **Research & Planning** (Claude Code and Kimi) and **Read Only** (Codex)
are the restricted modes, and new sessions start in them unless the browser remembers another choice. Both still let
the agent read every file the account can read, and a Research & Planning session with shell access turned on runs
commands as that account. Run the service under an account that holds only what you are willing to hand to every
administrator of this app.

To turn the panels on: run the service ([Running the coding-agent service](#running-the-coding-agent-service)), make
its certificate readable inside the API container, set `CODING_AGENT_HOST`, `CODING_AGENT_SECRET` and
`CODING_AGENT_CA_PATH` in `.env`, run `docker compose up -d`, and reload the app in the browser. All the panel
variables are read by the API only.

### Panel states

**Nothing is set up automatically.** The API gives each panel one of five states, from its connection settings and
from what the service reports on its service route
([What the service offers the app](#what-the-service-offers-the-app)):

| State | Meaning | In the Coding menu |
|---|---|---|
| Ready | the service offers the panel and has the sign-in or key it needs | offered |
| Not set up | the panel has no host or no secret ([Connection settings](#connection-settings)) | greyed out: "Not set up on this server" |
| Not offered by its service | the service answers, but its `PANELS` setting leaves the panel out | greyed out |
| Not ready | the service offers the panel but lacks its sign-in or key, or cannot report on it | greyed out, with the reason |
| Service not answering | no usable answer: the service is down or out of reach, refuses this server's secret or address, fails the certificate check, or is not the coding-agent service | offered: the panel opens and reports the error |

- A greyed-out panel shows its reason as a tooltip, is left out of the command palette, and leaves its keyboard
  shortcut (Ctrl/⌘+Shift+C, X or K) to the browser. While the states load, or when they cannot be read, every panel is
  offered.
- The Coding button shows greyed out when no panel is offered, and still opens its menu, where a note points to the
  setup steps or to the reasons.
- At start the API records one info event that names the panels that are not set up.
- **Admin: Server settings → Server** shows each panel's state, with the reason or the settings that connect it.
- The Claude Code panel's model and effort pickers, and the Kimi panel's effort picker, list what the service reports.

The browser reads the states from `GET /api/coding-panels` (administrators only): the Coding menu when the app loads,
the Server page each time it opens. The API keeps the service route's answer for a minute (ten seconds after a
failure).

### Connection settings

| Variable | Default | Compose | What it does |
|---|---|---|---|
| `CODING_AGENT_HOST` | none (the panels are not set up) | listed | the service machine's host name or address, as the API container reaches it |
| `CODING_AGENT_PORT` | `7702` | listed | the service's `AGENT_PORT` |
| `CODING_AGENT_SECRET` | none | listed | the service's `AGENT_SECRET` |
| `CODING_AGENT_CA_PATH` | none (public authorities only) | listed | the service's certificate, or the CA that signed it, as the API container sees it |
| `CODING_AGENT_SERVERNAME` | `coding-agent` | listed | the name the service's certificate carries |
| `CODEX_TURN_LIMIT` | `40` | `.env` only | how many of a session's newest turns the Codex panel loads |
| `CODEX_DESCENDANT_TURN_LIMIT` | `4` | `.env` only | how many newest turns it loads for each subagent thread |

Every panel uses the `CODING_AGENT_*` connection unless it has a service of its own, on another machine or under
another account. A panel whose own `_HOST` is set uses all five of its own settings and none of the shared ones, so a
secret meant for one service is never sent to another; with a host but no secret of its own, it is not set up.

| Panel | Its own settings | Default port | Default server name |
|---|---|---|---|
| Claude Code | `CLAUDE_CODE_HOST`, `CLAUDE_CODE_PORT`, `CLAUDE_CODE_SECRET`, `CLAUDE_CODE_CA_PATH`, `CLAUDE_CODE_SERVERNAME` | `7702` | `coding-agent` |
| Kimi (K3) | `KIMI_CODE_HOST`, `KIMI_CODE_PORT`, `KIMI_CODE_SECRET`, `KIMI_CODE_CA_PATH`, `KIMI_CODE_SERVERNAME` | `7702` | `coding-agent` |
| Codex | `CODEX_HOST`, `CODEX_PORT`, `CODEX_SECRET`, `CODEX_CA_PATH`, `CODEX_SERVERNAME` | `7701` | `codex-agent` |

The shipped Compose file lists all fifteen for the API, blank unless set, so these defaults apply. Panels that share a
connection share one read of its service route.

A panel's own connection may also lead to an older agent service that serves that panel alone and has no service
route. When `GET /v2/service` answers 404 there, the app uses that service's old paths (the root for Claude Code and
Kimi, `/v2/` for Codex) and counts the panel as ready. On the shared connection the same 404 is an error: that service
is not the coding-agent service, and its panels show as not answering.

The two Codex limits bound what the panel shows at once and say so in the panel when turns are left out; the export
always contains the full history. A blank, zero, negative or non-numeric limit means the default, and the service caps
both at 500.

### Making a CA file readable inside the container

The API checks the service's certificate against the connection's `*_CA_PATH` file. The image contains no certificate
folder, and the shipped Compose file mounts only `./data`, so mount a folder with the CA file into the API container
with an override file:

```yaml
# docker-compose.override.yml
services:
  tracyhill-rp:
    volumes:
      - ./certs:/app/certs:ro
```

Put the CA file in `./certs` next to `docker-compose.yml` (readable by the app's user, UID 1001) and give its path
relative to `/app`, for example `CODING_AGENT_CA_PATH=certs/coding-agent.pem`; an absolute path inside the container
works too. Only the API needs it. For a self-signed certificate, the CA file is the service's certificate itself.
Without a CA path the API accepts only certificates from the public authorities Node.js trusts, and records a warning
at start that the CA path is unset. A CA file that cannot be read does not stop the app: the API records a warning at
start, and the panels on that connection show as not answering and fail every request with the reason.

### Running the coding-agent service

The service needs Linux (x64 or arm64: it starts Claude Code through a script that finds the SDK's Linux builds) and
Node.js 22 or later. On that machine, as the account the agents should work as:

1. Give each panel what it needs there:

   | Panel | What it needs |
   |---|---|
   | Claude Code | a Claude Code sign-in for the account, kept as `.credentials.json` in `~/.claude` (or in `CLAUDE_CONFIG_DIR`), or `ANTHROPIC_API_KEY` in the service's environment. To sign in, run Claude Code once as that account; the service's dependencies include it (`node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude`). |
   | Kimi (K3) | `KIMI_API_KEY` (Moonshot's API, billed per token) or `KIMI_SUB_KEY` (a Kimi For Coding subscription) in the service's environment |
   | Codex | the Codex CLI on the `PATH` (for example `npm install -g @openai/codex`; this release is built against the version pinned in `apps/runner/package.json`), signed in once as that account with `codex login`, which keeps the credential in `~/.codex` (or in `CODEX_HOME`) |

   A panel the service offers without its sign-in or key shows as not ready. `PANELS` chooses the panels the service
   offers (all three by default). Leave out a panel the machine cannot run: while it offers Codex, the service does not
   start when it cannot start the Codex CLI.

2. Install the service's dependencies from a copy of this repository (an instance that offers only Codex needs none):

   ```bash
   npm --prefix tools/coding-agent-service ci
   ```

3. Create its TLS key and certificate in its `certs` folder, under these exact names. A self-signed certificate for the
   default server name:

   ```bash
   cd tools/coding-agent-service
   openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=coding-agent" \
     -addext "subjectAltName=DNS:coding-agent" -keyout certs/agent-key.pem -out certs/agent-cert.pem
   chmod 600 certs/agent-key.pem
   ```

   The API sends `CODING_AGENT_SERVERNAME` as the TLS server name, and the certificate must carry that name as a DNS
   subject alternative name. The host the API connects to may be an IP address.

4. Start it with a long random secret (`openssl rand -hex 32` prints one) and the addresses the app connects from
   ([Which address to allow](#which-address-to-allow)):

   ```bash
   AGENT_SECRET=<a long random value> ALLOWED_IPS=<address or range> npm start
   ```

   It logs `Coding agent service <version> listening on https://0.0.0.0:7702`, then the panels it offers, each engine,
   its data and upload folders, and the allowed addresses. It does not start without `AGENT_SECRET` or the two
   certificate files. It listens on every interface of the machine, so its address check and its secret decide who may
   use it. An instance that offers Codex exits after an unexpected error and expects to be restarted: keep the service
   under a service manager, such as the systemd unit below.

### Running it under systemd

`tools/coding-agent-service/coding-agent.service.in` is a systemd unit template that runs one instance per account
from a release folder:

- The instance name is the account: `coding-agent@<user>` runs as the user `<user>` and the group of the same name,
  from `/home/<user>/.local/share/coding-agent`. The part of the unit's name before the `@` names that folder, so the
  same file installed again as `coding-agent-test@.service` runs a separate instance, with its own data, certificate
  and settings, from `/home/<user>/.local/share/coding-agent-test`.
- That folder holds `current` (a link to the release in use), `releases/`, `data/`, `certs/` (`agent-cert.pem` and
  `agent-key.pem`) and `agent.env`: an owner-only file of `NAME=value` lines with the service's variables, such as
  `AGENT_SECRET`, `ALLOWED_IPS`, `AGENT_PORT`, `PANELS` and any keys. The unit points `DATA_DIR` and `CERT_DIR` at the
  folder's `data` and `certs`.
- It runs `/usr/bin/node --max-old-space-size=2048 server.js` in `current` (a 2 GB JavaScript heap), restarts it 5
  seconds after any exit, and caps the instance's memory at 13 GB (`MemoryMax`) plus 2 GB of swap. An out-of-memory
  kill takes only the offending process (`OOMPolicy=continue`), normally a command an agent started, so the service and
  its other sessions keep running. On a smaller machine, lower `MemoryMax` with
  `sudo systemctl edit coding-agent@<user>`.

To set it up:

1. Install the template once, as root:

   ```bash
   sudo install -m 644 tools/coding-agent-service/coding-agent.service.in /etc/systemd/system/coding-agent@.service
   sudo systemctl daemon-reload
   ```

2. As the account, install a release from a clone of this repository.
   `bin/release.sh <instance-folder> <package.tar> <release-name> [--no-install]` unpacks the package into
   `releases/<release-name>`, runs `npm ci --omit=dev` there (`--no-install` skips it, for an instance that offers
   only Codex) and points `current` at it. It creates the instance folder, `data/` and `certs/` owner-only when they
   are missing, keeps the three newest releases and the one in use, and does not restart the service.

   ```bash
   git archive -o /tmp/coding-agent.tar HEAD:tools/coding-agent-service
   tools/coding-agent-service/bin/release.sh ~/.local/share/coding-agent /tmp/coding-agent.tar \
     "$(git rev-parse --short HEAD)"
   ```

3. Put `agent-cert.pem` and `agent-key.pem` in the instance's `certs/`, and its settings in its `agent.env`
   (`chmod 600 ~/.local/share/coding-agent/agent.env`).
4. Start it with `sudo systemctl enable --now coding-agent@<user>`; `journalctl -u coding-agent@<user>` shows the lines
   it logs at start.

To update, install the new release the same way and run `sudo systemctl restart coding-agent@<user>`. A restart ends
the running turns of every panel the instance offers; their sessions survive it.

### Connecting the app

On the Docker host:

1. Copy the service's `certs/agent-cert.pem` to `./certs/coding-agent.pem` next to `docker-compose.yml`, and mount
   `./certs` as shown in
   [Making a CA file readable inside the container](#making-a-ca-file-readable-inside-the-container).
2. In `.env`, set `CODING_AGENT_HOST` to the service machine's address, `CODING_AGENT_SECRET` to the service's
   `AGENT_SECRET`, and `CODING_AGENT_CA_PATH=certs/coding-agent.pem`. When the service runs on the Docker host itself,
   use the host's network address: inside the container, `localhost` is the container. Keep `CODING_AGENT_PORT` and
   `CODING_AGENT_SERVERNAME` in step with `AGENT_PORT` and the certificate's name if you changed them.
3. Run `docker compose up -d` and reload the app. **Admin: Server settings → Server** shows each panel's state.

### Which address to allow

The service's `ALLOWED_IPS` is a comma-separated list of exact addresses and IPv4 ranges in CIDR form; IPv6 ranges are
not supported. An IPv4-mapped IPv6 peer (`::ffff:192.0.2.10`) matches its IPv4 entry, and loopback (`127.0.0.1`,
`::1`) is always allowed. The service answers any other address with 403, which the app reports as the service
refusing this server's address; a wrong secret gets 401, reported as the service refusing this server's secret. The
service's `ALLOWED_IPS` is unrelated to the app's variable of the same name.

- **The service on another machine:** connections from the API container normally arrive from the Docker host's own
  address. Allow that address.
- **The service on the Docker host itself:** connections arrive from the API container's address on its Compose
  network, which can change when the container is recreated. Allow the range Docker gives its networks instead,
  `172.16.0.0/12` on a default install. The range lets every container on the host past the address check; the secret
  still applies. This command shows the API container's current address, which should fall in the range:

  ```bash
  docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' tracyhill-rp
  ```

### What the service offers the app

What follows is the contract between the app and the service, for anyone replacing the service. The API's client for
it is `apps/api/src/domain/codingAgent/codingAgentClient.ts`.

- **HTTPS** on the connection's host and port, with a certificate that the CA file verifies and that carries the
  connection's server name as a DNS subject alternative name.
- **Authorization:** every request, the service route included, carries `Authorization: Bearer <secret>`. The service
  answers 401 to a wrong secret and 403 to an address it does not allow.
- **JSON:** request and answer bodies are JSON, apart from the event streams and the Markdown exports. An error answer
  carries `{"error": "<message>"}`, and the app shows the message.
- **Timeouts:** the API opens a fresh connection for every request. It gives a JSON call 30 seconds, and a call that
  starts or reshapes work (a turn, a fork, a compaction, a review, a rewind, a shell command), diagnostics, the MCP
  server list, the Kimi key probe and reading a Codex session 120 seconds. A download may go 60 seconds without data.
- **Event streams** are server-sent events. Both engines send a keepalive every 10 seconds while a stream is open, and
  the app drops a stream that carries no data for 120 seconds.
- **The service route**, `GET /v2/service`, says which panels the service offers; the app gives it 15 seconds. A
  shortened answer:

```json
{
  "ok": true,
  "service": "coding-agent",
  "version": "1.0.0",
  "panels": [
    { "id": "claude-code", "ok": true, "ready": true, "auth": "sign-in",
      "models": [{ "id": "claude-opus-4-8", "label": "Opus 4.8" }], "defaultModel": "claude-opus-4-8",
      "efforts": ["low", "medium", "high", "xhigh", "max"], "defaultEffort": "max" },
    { "id": "kimi", "ok": true, "ready": false, "efforts": ["low", "high", "max"], "defaultEffort": "max" }
  ]
}
```

`panels` lists the panels the service offers, by the ids `claude-code`, `kimi` and `codex`. Each entry carries `ok`
(`false`, with an `error`, when the service could not report on the panel) and `ready` (whether the panel has the
sign-in or key it needs); for the Claude Code and Kimi pickers the app also reads `models` (entries with an `id` and a
`label`), `defaultModel`, `efforts` and `defaultEffort`. The service adds what each engine reports: `auth` (`sign-in`,
`api-key` or `missing`; Codex also `not-needed` or `unknown`), `protocol`, `activeSessions`, the SDK or CLI version,
Kimi's `servingModes`, and for Codex the body of its `/status` route. A 404 marks an older service (see
[Connection settings](#connection-settings)); any other failure, or a body without a `panels` list, shows the panels
as not answering.

<a name="6-claude-code-admin-panel-optional-admin-feature"></a>

### Claude Code panel routes

The panel's routes are under `/v2/claude-code/`, with bodies as defined by the `claudeCode` schemas in
`packages/contracts/src/claudeCode.ts`. The API's client for them is
`apps/api/src/domain/claudeCode/claudeCodeBridgeService.ts`.

| Method and path | Purpose |
|---|---|
| `GET /sessions`, `POST /sessions` | list sessions; send a message (a new session when the request names none) |
| `GET /sessions/<id>/messages`, `GET /sessions/<id>/status` | the transcript; the session's state |
| `PATCH /sessions/<id>`, `DELETE /sessions/<id>` | rename or pin a session; delete it |
| `GET /sessions/<id>/stream?after=<n>` | server-sent events, replayed from event index `n` |
| `POST /sessions/<id>/interrupt`, `/answer`, `/rewind`, `/mode`, `/approve-plan`, `/reject-plan`, `/compact`, `/fork` | session controls |
| `GET /sessions/<id>/doctor`, `/context`, `/commands`, `/export` | diagnostics, context usage, slash commands, a Markdown export |
| `GET /commands`, `GET /fs/tree?path=` | commands outside a session; the file tree |
| `GET /memory`, `GET /memory/read?path=`, `PUT /memory/write` | memory files |
| `POST /upload` | attachments |

The stream's events follow `claudeCodeStreamEventSchema`. A turn ends with an `event: done` frame and the replay of an
idle session with `event: stream_end`; the API reports an error to the browser when a stream closes without either.

<a name="6b-kimi-coding-panel-optional-admin-feature"></a>

### Kimi (K3) panel routes

The Kimi panel uses the Claude Code panel's routes under `/v2/kimi/`, where each route sees only Kimi's sessions, plus
three routes for how Kimi is served: `GET /serving` (the serving modes, `api` and `subscription`, and which of them
have a key), `POST /serving/probe` (one small request with a mode's key) and `POST /sessions/<id>/serving` (move a
session to another mode). Their bodies are the `kimiServing` schemas in the same contracts file.

<a name="7-codex-panel-and-codexbridge-provider-optional"></a>

### Codex panel routes

The panel's routes are under `/v2/codex/`, with bodies as defined by the `codex` schemas in
`packages/contracts/src/codex.ts`. The API's client for them is `apps/api/src/domain/codex/codexBridgeService.ts`.

| Method and path | Purpose |
|---|---|
| `GET /status` | the models, workspaces, modes and warnings |
| `GET /sessions`, `POST /sessions` | list sessions; start a turn (in a new session when the request names none) |
| `GET /sessions/<id>?turnLimit=<n>&descendantTurnLimit=<n>` | a session with its newest turns |
| `PATCH /sessions/<id>`, `DELETE /sessions/<id>` | rename or pin a session; delete it |
| `GET /sessions/<id>/stream?after=<n>` | server-sent `codex_event` frames, replayed from cursor `n` |
| `POST /sessions/<id>/steer`, `/settings`, `/interrupt`, `/compact`, `/fork`, `/review`, `/shell`, `/answer`, `/archive`, `/unarchive` | session controls |
| `GET /sessions/<id>/export` | a Markdown export |
| `GET /fs/search`, `GET /skills`, `GET /mcp`, `GET /doctor` | file search in a workspace, skills, MCP servers, diagnostics |
| `POST /upload` | attachments |

The stream's events follow `codexStreamEventSchema`; a client that loses the stream reconnects from the last cursor it
received. The service also answers `POST /v2/codex/composer/messages`, which this release of the app does not call.

### Service variables

The service reads its own variables, not the app's `.env`; under systemd they come from the instance's `agent.env`. Its
data folder holds a folder per engine (`claude-code`, `codex`) with the session lists and event logs, and the uploads.

Every panel:

| Variable | Default | What it does |
|---|---|---|
| `AGENT_SECRET` | none | the bearer secret the app sends; the service does not start without it |
| `AGENT_PORT` | `7702` | HTTPS port |
| `ALLOWED_IPS` | none (loopback only) | comma-separated addresses and IPv4 CIDR ranges allowed to connect besides loopback; anything else gets 403 |
| `PANELS` | `claude-code,kimi,codex` | the panels this instance offers; an unknown name stops it at start |
| `DATA_DIR` | `data` in the service folder | the session lists, the event logs and the uploads |
| `CERT_DIR` | `certs` in the service folder | the folder that holds `agent-key.pem` and `agent-cert.pem` |
| `MAX_BODY_BYTES` | `83886080` (80 MiB) | the largest JSON request body any panel accepts (a larger one gets 413, one that does not parse 400); one Codex upload is also limited to 20 MB |
| `UPLOAD_DIR` | `uploads` in the data folder | files attached in the panels, in a folder per panel. Claude Code and Kimi remove a file when the query that sent it ends, and an unsent one 24 hours after its upload (a send naming a removed one is refused with `attachment_expired`); Codex removes one a turn used 2 hours after that use, and an unused one 24 hours after its upload |
| `EVENTS_RETENTION_DAYS` | `30` | the event log of a session untouched this long is removed (Claude Code and Kimi) or cut down to a stub (Codex); the session itself still opens from Claude Code's or Codex's own session store |
| `EVENTS_MAX_MB` | `750` for Claude Code and Kimi, `500` for Codex | when an engine's event logs together exceed this, its oldest inactive ones go first. The two engines keep separate logs and separate caps, and a value set here applies to each |

Claude Code and Kimi (K3):

| Variable | Default | What it does |
|---|---|---|
| `ANTHROPIC_API_KEY` | none | Claude Code runs on this key instead of the account's sign-in |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's folder: its sign-in, its session store and the memory files |
| `DEFAULT_CWD` | the account's home folder | where a session starts when the panel names no folder, and the root of the file browser |
| `CONTEXT_USAGE_WAIT_MS` | `5000` | how long a turn's end waits for Claude Code's context-usage snapshot before going on without it |
| `RETENTION_SWEEP_MS` | `21600000` (6 hours) | how often the event logs are pruned, besides at start (Codex prunes every 6 hours) |
| `KIMI_API_KEY` | none | the Moonshot API key of the `api` serving mode; without it that mode is unavailable |
| `KIMI_API_BASE` | `https://api.moonshot.ai/anthropic` | the `api` mode's endpoint |
| `KIMI_API_MODEL` | `kimi-k3` | the `api` mode's model |
| `KIMI_API_SMALL_MODEL` | `KIMI_API_MODEL` | the model for Claude Code's small background calls in the `api` mode |
| `KIMI_API_CONTEXT` | `1048576` | the `api` mode's context window in tokens; Kimi sessions run up to it and are never compacted |
| `KIMI_SUB_KEY` | none | the Kimi For Coding key of the `subscription` serving mode; without it that mode is unavailable |
| `KIMI_SUB_BASE` | `https://api.kimi.com/coding` | the `subscription` mode's endpoint |
| `KIMI_SUB_MODEL` | `k3` | the `subscription` mode's model |
| `KIMI_SUB_SMALL_MODEL` | `KIMI_SUB_MODEL` | the model for small background calls in the `subscription` mode |
| `KIMI_SUB_CONTEXT` | `262144` | the `subscription` mode's context window in tokens |
| `KIMI_DEFAULT_MODE` | `api` | the serving mode used when neither the request nor the session names one; `subscription` makes it Kimi For Coding |
| `KIMI_MAX_OUTPUT_TOKENS` | none | replaces `CLAUDE_CODE_MAX_OUTPUT_TOKENS` in Kimi sessions |
| `KIMI_ENABLE_TODO_TOOLS` | none | Kimi sessions keep `CLAUDE_CODE_ENABLE_TODO_TOOLS` only when this is set |
| `KIMI_STALL_MS` | `360000` (6 minutes) | a Kimi turn that produces nothing for this long is interrupted with an error, unless it waits for an answer or a plan approval |

Codex:

| Variable | Default | What it does |
|---|---|---|
| `CODEX_BIN` | `codex` | the Codex CLI the service runs (`codex app-server`) |
| `WORKSPACES_JSON` | the account's home folder plus each folder in `~/projects` | the folders Codex sessions can start in, as JSON: `{"notes": {"name": "Notes", "cwd": "/srv/notes"}}` |
| `LIVE_EVENTS_MAX_MB` | `4` | how much of a running turn's events one session read or stream subscriber may carry |
| `BOOT_COMPACT_MIN_MB` | `8` | event logs larger than this are compacted once at start |
| `COMPOSER_DIR` | `codex/composer` in the data folder | the working folder of the service's composer route, which this release of the app does not call |

The engines pass their environment on: Claude Code's own variables (for example `CLAUDE_CODE_MAX_OUTPUT_TOKENS`) reach
the Claude Code the service runs, and the Codex CLI's (for example `CODEX_HOME`) reach Codex. A Kimi session also gets
its serving mode's endpoint, key and models in place of any Anthropic settings.

`LEGACY_PANEL`, `LEGACY_LISTENERS`, `AGENT_SECRET_<port>` and `CERT_DIR_<port>` exist only to keep an older client
working on an older agent service's paths and ports while it moves to the new ones. `LEGACY_PANEL` names the panel that
answers paths without a panel segment (the root for Claude Code and Kimi, `/v2/` for Codex), `LEGACY_LISTENERS` adds
ports that each answer one panel's old paths (`<port>:<panel>`, comma-separated), and `AGENT_SECRET_<port>` and
`CERT_DIR_<port>` give such a port its own secret and certificate. A new installation leaves them unset.

---

## 8. First-run setup and development

### First-run setup

A deployment with no accounts opens a setup page instead of the sign-in page. While no account exists, the API prints
a one-time setup code in its log at every start:

```bash
docker compose logs tracyhill-rp | grep -A 2 "setup code"
```

- The code has twelve characters in three groups (`XXXX-XXXX-XXXX`), drawn from letters and digits without look-alikes
  (no 0, O, 1, I, L or U). Letter case, dashes and spaces do not matter when you type it.
- It exists only in the API's memory and its log. Every restart prints a new one (the newest in the log is the one
  that works), and it stops working once any account exists.
- Ten wrong codes from one address lock that address out of setup for 15 minutes. Behind a reverse proxy, the address
  is the one [`TRUST_PROXY`](#trust_proxy) yields.

The setup page then:

1. asks for the code;
2. creates the first administrator (a username of 2 to 30 letters, digits, `-` or `_`, and a password of at least 8
   characters with an upper-case letter, a lower-case letter and a digit) and signs them in. The server records the
   setup browser's time zone for the daily sign-out (3 AM there; see [`TZ`](#tz)) and the new server's settings (see
   [Servers that predate Server settings](#servers-that-predate-server-settings));
3. asks for at least one model provider for the administrator's own account: an API key, or a sign-in to a Claude or
   ChatGPT subscription. **Finish setup** turns on once one is connected, and **Skip for now** leaves it for later
   (Options → Providers). A key entered here belongs to the administrator's account only; to share one with every
   account, use Admin: Server settings → Shared keys.

The page warns when it is opened over plain HTTP from another machine. Nothing configures first-run setup; it ends
when the first account exists. Of two setup forms sent at once, one wins.

### `SEED_DEMO_USER`

Development only. On a database with no accounts, the API creates an administrator from `DEMO_USERNAME` and
`DEMO_PASSWORD` at start, so first-run setup never appears.

- **Default:** `0`
- **Read by:** the API
- **Compose:** listed for the API (`0`)
- **Notes:** once any account exists it does nothing: it never creates a second account and never resets the password.
  Turning it off later leaves the account in place, still an administrator with whatever password it has; change the
  password (Options → Password) or delete the account (Admin: Users) before anyone else can reach the server. Because
  the account does not come from first-run setup, the server's settings take the older defaults described under
  [Servers that predate Server settings](#servers-that-predate-server-settings) from the API's next start.
- **Security:** the default credentials are public knowledge. Never turn this on for a server other people can reach.

### `DEMO_USERNAME`

Username of the seeded administrator.

- **Default:** `demo` (its email address is set to `<username>@example.com`, unverified)
- **Compose:** listed for the API

### `DEMO_PASSWORD`

Password of the seeded administrator. The seed does not apply the password rules.

- **Default:** `demo-pass`
- **Compose:** listed for the API

### `MOCK_PROVIDER`

With `1`, the API answers chat turns with a built-in mock runtime, the worker runs pipeline jobs on a mock chat
runtime, and the campaign wizard uses a deterministic stand-in, for fixture tests and interface work. It does not
isolate the server from the network: embeddings, email, the coding panels and subscription sign-ins still use their
real services, so keep real credentials and endpoints out of a test environment.

- **Default:** `0`
- **Values:** `0` or `1`
- **Read by:** the API and the worker
- **Compose:** listed for the API and the worker (`0`)

### `EXPOSE_AUTH_CODES`

Development only. With `1`, the verification codes for sign-up, forgot-password, sign-in, account deletion and email
changes are returned in the API's responses (and also emailed when email works), and the features that need email
count as available without it, so those flows can be tried without an email service.

- **Default:** `0`
- **Read by:** the API
- **Compose:** listed for the API (`0`)
- **Production guard:** with `NODE_ENV=production` the API refuses to start while it is `1`. The shipped Compose file
  sets production, so it cannot be used there.
- **Security:** never enable it outside local development: it hands verification codes to whoever makes the request.

### `NODE_ENV`

The standard Node.js environment switch.

- **Compose:** set to `production` for the API, the worker and the runner; the images also set it, which covers the
  init service.
- **`production`:** `EXPOSE_AUTH_CODES` is refused, and a model-catalog error at start (such as an invalid
  `DEFAULT_MODEL_ID`) is logged and recorded in the system events instead of stopping the API.
- **`test`:** for automated tests only. When `SESSION_SECRET` is unset the API uses a fixed, publicly known secret
  instead of generating one, skips the cross-site request (Origin) check, and skips the runner check at start. Never
  run a reachable server with it.
- **Anything else** (local development): a model-catalog error stops the API at start, and `EXPOSE_AUTH_CODES` works.

---

## Related reading

- [`README.md`](README.md): installation, the feature tour and the architecture
- [`SECURITY.md`](SECURITY.md): the security model and how to report a vulnerability
- [`CHANGELOG.md`](CHANGELOG.md): what changed in each release
- [`LICENSE`](LICENSE)
