# TODO

## Before announcing

- [ ] Test on a real Gladys 5.3+ with at least one radio (testers wanted on
      the forum): discovery by SSDP, a typed address, every command, the
      widget, the three scene actions, the trigger during an evening of
      internet radio and of DAB.
- [ ] Ask for reports model by model (Roberts, Hama, Medion, Revo, Lenco,
      Auna...): firmware (`firmware` param), what works, what does not.
- [ ] Add the `gladys-assistant-integration` topic to publish in the store.
- [ ] Turn on "Private vulnerability reporting" (SECURITY.md points there).

## To confirm (built blind)

Confirmed on a Pure Evoke C-F6 (firmware 2.9.10) on 2026-12-23: the SSDP
answer (its own target, LOCATION on `/device`), `play.status` 2 on DAB, FM,
AUX and internet radio, pause and stop, a preset of another source (the 1 s
pause after the mode is enough), the presets in standby, power on from
standby. Still open, on this radio or on others:

- [ ] Spotify, files and CD while they really play: `duration`, `position`,
      seek (cap 256), shuffle, repeat, the artwork address.
- [ ] The menus on another brand: is the first search entry the one of the
      stations (`RadioMenu.findSearch`)? Can they be read in standby?
- [ ] A radio that has no `play.caps`: pause is tried, then mutes.
- [ ] Does a volume change unmute a radio paused by a mute?
- [ ] `play.info.text` on DAB: how often the scrolling text changes (the
      `track` events), and whether `artist` / `album` are filled on
      internet radio or only on Spotify / the music player.
- [ ] `netRemote.nav.state = 1` while the user browses the radio's own
      menu: does reading the presets disturb it?
- [ ] The radios that drop off the network in standby: does a command
      (power on) ever reach them, or only the remote / the knob?
- [ ] `netRemote.sys.info.radioId` on every model (else the MAC is the id).
- [ ] The rendering in Gladys of `television` / `volume` with the radio's
      own scale (0-32) and of the `text` / `select` source list.

## Ideas

- `GET_MULTIPLE` (one request for all the "now playing" nodes) where the
  firmware supports it (404 on a Pure Evoke C-F6), with a fallback to single
  GETs.
- The station artwork in the "Internet radio" widget too (`src/artwork.js`).
- Previous / next on internet radio: the previous / next preset?
- The equalizer presets and the sleep timer (`sys.caps.eqPresets`,
  `sys.sleep`), an alarm clock view.
- A scene action or a button that stores the station playing as a preset
  (`play.addPreset`): it overwrites the slot.
- The menus of the other sources in the library (the stations of DAB, the
  files of the music player): `nav.list` serves the current source.
- A per-radio PIN when several radios have different PINs.
- An SSDP scan when a created radio stays offline, to follow a new address
  without a manual Discovery.

## Decisions

- 2026-12-23 — Artwork from the internet: an option, off by default (the integration stays local only unless the user says so).
- 2026-12-23 — Gladys 5.3 minimum: the `music` field of the manifest is refused before.
- 2026-12-08 — Logo: not taken; https://www.frontiersmart.com/ shows a header logo but the site answers 403 (Cloudflare) to a download and the real file URL is not readable, so no logo file could be fetched from the official site (to retry later); holder read in the footer: Frontier Smart Technologies Ltd (No. 04213838).
