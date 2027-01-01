# CLAUDE.md

Project rules for coding assistants (Claude Code reads this file) and for
human contributors.

## What this is

A Gladys Assistant **external integration** of type `device`: a Node.js
service (Node 22+, ESM, no build step) in its own sandboxed Docker container,
talking to Gladys 5.3+ through `@gladysassistant/integration-sdk` (v0.16). It
drives the internet radios built on a **Frontier Silicon** module (Roberts,
Hama, Medion, Revo, Lenco, Auna... the UNDOK family) through FSAPI, their
HTTP + XML API on the LAN: one device per radio (power, volume, mute,
source, transport, playback state, now playing, the music player and its
catalog), a scene trigger, three scene actions and a dashboard widget. Local
only, but for the artwork when the user allows it. Unofficial: not
affiliated with Frontier Smart Technologies.

## Commands

```bash
npm install
npm test                                  # node --test, the built-in runner
node --test test/app.test.js              # one file
npm run lint                              # ESLint
npm run format:check                      # Prettier, as the CI runs it
npm run format                            # Prettier, fix in place
npm run audit                             # npm audit --omit=dev
npx github:GladysAssistant/integration-store .   # store admission checks
```

Run `format:check`, `lint`, `test` and `audit` before every commit.

## Architecture

```
index.js              SDK wiring only (handlers registered before connect())
src/app.js            FrontierApp: discovery, the paced reading of the radios,
                      commands, scene trigger and actions, widget, buttons
src/fsapi/nodes.js    every FSAPI name: nodes, statuses, play status/control,
                      mode ids -> families, SSDP targets
src/fsapi/xml.js      the small hardened XML parser (pure)
src/fsapi/model.js    answers -> values, modes, presets, readings (pure)
src/fsapi/discovery.js SSDP answers, descriptions, FSAPI addresses (pure)
src/fsapi/client.js   one radio: GET / SET / LIST_GET_NEXT, one request at a
                      time, spacing, FsapiError
src/fsapi/menu.js     the menus of a radio: walk, read, search
src/devices.js        the radio device, feature keys, external id, states (pure)
src/music.js          the music player: now playing, catalog items (pure)
src/artwork.js        which artwork addresses may be read (pure)
src/triggers.js       readings -> now_playing_changed (pure)
src/widget.js         the "radio" widget (pure)
src/config.js         config_schema normalized, the `hosts` grammar
src/constants.js      pacing, limits, manifest keys
src/i18n.js           runtime texts (en/fr)
src/http.js           the only network access (fetch, timeout, size cap,
                      no redirect, Connection: close; getImage for artwork)
test/fixtures/        answers of a real radio (the afsapi 1.0.2 recordings,
                      Apache-2.0, radio id anonymized), a description and an
                      SSDP answer shaped after the documentation, the SSDP
                      answer of a Pure Evoke C-F6 (anonymized)
test/helpers/         a fake radio behind a fake fetch, fake timers; Gladys is
                      the SDK's fake
```

## The protocol, as built

- `GET <fsapi>/GET/<node>?pin=1234`, `SET/<node>?pin=&value=`,
  `LIST_GET_NEXT/<node>/<after key>?pin=&maxItems=50` (pages start at -1,
  each one after the last key received). Answers:
  `<fsapiResponse><status>FS_OK</status><value><u8>1</u8></value>...`,
  values typed `c8_array` (text) or `u8/u16/u32/s8/s16/s32/e8` (integers).
  HTTP 403 is a wrong PIN.
- **No session, on purpose.** `CREATE_SESSION` takes the radio's only
  session and kicks the UNDOK app out; `GET_NOTIFIES` (the long poll) needs
  that session, so it is not used: the radios are polled. afsapi (Home
  Assistant) reads and writes every node with the PIN alone too, and only
  opens a session to retry after an HTTP 404 or a timeout: this client has
  no such fallback (a 404 is reported, a timeout counts toward offline).
- The FSAPI address comes from the description the SSDP LOCATION points to
  (`<webfsapi>`), else `http://<ip>/device`, else `http://<ip>/fsapi`. The
  host is always the address the radio answered from (`fsapiBase`): a
  description never sends the PIN elsewhere.
- **SSDP**: every brand answers its own target (`undok:fsapi:1`,
  `pure_308:fsapi:1`...) and the Gladys core searches the **first** declared
  `st` only: the manifest declares `ssdp:all` alone, `ssdpRadio` filters. The
  answers come within 5 s (MX), the scan listens 8 s.
- **`netRemote.play.caps` tells the truth, the writes do not** (Pure Evoke
  C-F6, firmware 2.9.10): on internet radio a stop, a shuffle or a repeat
  answers FS_OK and does nothing; pause is FS_FAIL on every live source.
  Check the caps before a write (`requireCap`). Values seen: internet radio
  2050, DAB and FM 2060, AUX 0, CD 13, Bluetooth 12, Spotify 2253.
- One answer in thirteen stalls for 5 s on the same radio (6 % of the packets
  lost on its Wi-Fi), while a second connection is answered in 30 ms: a read
  is asked again after 1.2 s (`STALL_AFTER`), a write never is. It also
  unmutes when it is turned on, reads its presets in standby, and has no
  `GET_MULTIPLE` (404). Durations and positions are milliseconds.
- **The menus** (`netRemote.nav.list`) are a place the radio stands in, not
  an address: one `navigate` per level (-1, unsigned, goes up). The old menu
  still shows for a while, "ready" included: wait for `nav.depth` to move,
  then for `nav.status` to leave 0. No 1 s pause needed;
  35 entries per answer at most, 3835 in "all the stations" of France; the
  list of an empty folder is FS_FAIL. Entry types: 0 folder, 1 station, 2
  search (write `nav.searchTerm`, then `navigate` to it), 3 text. Only
  `selectItem` changes what plays. Never go up from the root: it is accepted
  and `nav.depth` falls to 255, off by one from then on (repaired by entering
  a folder, then `nav.state` 0, 4 s, 1). The help page holds an access code: never
  show the texts.
- Presets need `netRemote.nav.state = 1` and depend on the mode; their keys
  start at 0, the radio shows them from 1 (`number`). The volume scale is
  `0 .. volumeSteps - 1` (afsapi recording: 33 steps, 0-32).

## Rules

- **Unofficial.** Every user-facing surface says "unofficial connector, not
  affiliated with Frontier Smart Technologies" (and the radio brands). Never
  use a Frontier, UNDOK or radio brand logo.
- **Keys are forever**: the manifest keys and the widget action keys
  (`src/constants.js`), the trigger values (`SOURCES`, `CHANGES`), the
  feature keys (`FEATURE` in `src/devices.js`) and the external id shape
  `radio:<radio id>` (the radioId, else the MAC, else `ip-<address>`) are
  stored in user scenes and dashboards. Never rename them. Same for the
  catalog ids (`preset:<mode id>:<number>`, `mode:<mode id>`,
  `menu:<mode id>:<steps>`, `src/music.js`).
- **Local only, the PIN is a secret**: the client only talks to the radios'
  addresses on the LAN. One exception, off by default: `internet_artwork`
  lets `getImage` read the artwork (`src/artwork.js`: never another local
  address, three redirects at most and each one checked like the first
  address, images only, 300 KB). Nothing else follows a redirect, above all
  not the FSAPI calls. The PIN travels in the query string FSAPI requires, so
  no URL ever reaches a log, an error or a status (`http.js` keeps the cause
  code only, `FsapiError` names the node).
- **Be gentle with the radios** (small single-threaded devices):
  - one request at a time per radio (`FsapiClient.exclusive`; only a stalled
    one may overlap the next), 0.3 s after a
    write, 1 s after a slow one (power, mode, navigation, preset), as
    afsapi does; `Connection: close` frees the radio at once;
  - a 2 s scheduler tick sends nothing unless a radio is due; a radio is
    read every `poll_interval` (30 s by default, 10 s minimum): 1 request in
    standby, 11 when on (up to 15 on a source that plays tracks); the modes
    once a day (or when an unknown mode shows up, at most once a minute);
  - after a command: read back after 2 s, then every 5 s for a minute;
  - two failed readings make a radio **offline** (some models leave the
    network in standby): it reads as off, one log line, retried once a
    minute; a refused PIN is retried every 10 minutes or on a new PIN;
  - the presets are read on demand only (widget, catalog, scene action,
    button), cached an hour per mode, never in the background poll (reading
    them switches the radio to navigation mode).
- **One walk in the menus at a time** (`inMenus`), from where the last one
  stopped if it is recent and the depth agrees (UNDOK or the knob may have
  moved it), else from the root. Gladys gives 10 s: a search answers within
  8.5 s with what it has, a play says it is loading and goes on (`inTime`). A
  walk towards a station stops when another command changes what plays
  (`overtaken`): the last one asked wins. Browsing never turns the radio on
  nor changes its source.
- **One event per transition** (`src/triggers.js`): the first reading only
  arms; buffering (on, nothing to show) changes nothing; off/offline then
  playing fires; a change caused by a command sent through Gladys arms
  silently (`quietUntil`): no scene loop through the radio. No
  `preset_selected` trigger: no node tells which preset plays, and the
  presets selected through Gladys would be loops.
- **Mute is a toggle**: Gladys renders `television` / `volume-mute` as a
  button (learned on the Denon integration): each press flips the mute.
- **Play and pause are in the `television` category**, like power: Gladys
  has no button for `music` play / pause in the device list ("no value
  recorded"). The music player uses the writable `playback_state`.
- **Pause on a live source is a mute** (`silence`, `softPaused`): these sources
  have no pause. Everything that starts a playback calls `unpause` first or
  after, so nothing is ever played in silence.
- **Answer every write of the music player** (`confirmPlayer`), even when the
  value did not move: the player says "no response" after 15 s otherwise.
- **Built blind, then checked on one radio** (a Pure Evoke C-F6). Every FSAPI
  name lives in `src/fsapi/` so a tester's report fixes one place; `TODO.md`
  lists what to confirm.
- **Read-only rootfs**: write nothing on disk.
- **Versions belong to the Release workflow** (Actions → Release). Never edit
  `version` in `package.json` or in the manifest, nor the `docker_image` tag.
- **Changelog**: every user-visible change adds a line under
  `## [Unreleased]` in `CHANGELOG.md`.
- **Manifest texts** are `{ en, fr }` objects; the catalog description holds
  10 to 100 characters per language; `test/manifest.test.js` ties the
  manifest to the code.
- **User-facing text** is bilingual, `docs/en.md` and `docs/fr.md` kept in
  sync. Comments explain why, in English.
- **Tests never touch the network** (`installRadios` replaces `fetch`); the
  widget contents pass the SDK's `validateWidgetContent`.

## CI and pushes

- Group the commits and push **at most once a day**, unless the maintainer
  explicitly asks otherwise: the GitHub Actions quota is limited.
- If every CI job fails in under 2 seconds, the quota is exhausted: it is
  not a bug in the code.
- The Docker image cannot be built in the Claude Code cloud container (no
  network for `apk` inside `docker build`): the CI builds it.

## Refreshing the fixtures

The XML answers come from the recordings of afsapi's tests (a real radio,
"Keukenradio"), in its source archive on PyPI: download and unpack it
outside the repository, then copy the response bodies of
`tests/cassettes/**.yaml` (read them, never run the library):

```bash
curl -s https://pypi.org/pypi/afsapi/json | python3 -I -c "import json,sys; print([u['url'] for u in json.load(sys.stdin)['urls'] if u['packagetype'] == 'sdist'][0])"
```

With a radio on the LAN:

```bash
R=http://192.168.1.20/fsapi PIN=1234
curl -s "$R/GET/netRemote.sys.power?pin=$PIN"
curl -s "$R/LIST_GET_NEXT/netRemote.sys.caps.validModes/-1?pin=$PIN&maxItems=50"
curl -s "http://192.168.1.20/device"
```

Anonymize the radio id and the MAC addresses before an answer becomes a
fixture.
