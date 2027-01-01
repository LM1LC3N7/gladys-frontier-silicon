# Changelog

All notable changes to this integration are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project
uses [semantic versioning](https://semver.org/).

Describe each change under `## [Unreleased]` as you make it. The Release
workflow moves that section under the version it ships, and the section becomes
the notes of the version's GitHub Release.

## [Unreleased]

### Security

- `ws` 8.23.4 in the lock (GHSA-rx28-c24h-x234, GHSA-w7p6-25gg-jppr,
  GHSA-8862-65x6-997w, GHSA-25qv-j4h4-x525, denials of service; dependency of
  the integration SDK).

### Fixed

- A station, a preset or a source that a slow radio takes more than 8.5 s to
  start no longer shows an error in the player: it is loading, then plays. It
  gives way to what you ask the radio meanwhile (another station, pause,
  standby...).
- Station logos and album covers whose address redirects (http to https for
  instance) show up. Every redirect is checked like the first address: never
  another device of the local network.

## [0.2.0] - 2026-12-30

### Added

- The Gladys music player (Gladys 5.3): station or title, artist, album,
  artwork, live badge or progress bar, play and pause, previous, next,
  shuffle, repeat, volume and mute, each where the source allows it.
- The library and the search of the player: the presets of the current source
  and the sources, also for the "play music on a speaker" scene action.
- Any internet radio station from the player: the menus of the radio (by
  country, by genre, popular...) are a folder of the library, and the search
  looks in the whole directory of the radio, not only in the presets.
- Option "Show artwork from the internet", off by default: without it, only the
  images served by the radio itself are shown.
- "Play" turns on a radio in standby.

### Changed

- Gladys 5.3 or later is required.
- To get the new features on a radio already added: open Discovery, scan, then
  press "Update" on the radio.
- The playback state is now 2 (stopped) instead of 0 for a radio in standby or
  stopped, and 3 while it loads; 0 now means paused only. Check the scenes
  that compare it.
- "Pause" works on live sources (internet radio, DAB, FM, AUX), which have no
  pause: the radio is muted, "play" gives the sound back.
- A command the source does not have (shuffle on DAB...) says so, instead of
  being silently ignored by the radio.

### Fixed

- Radios missing from Discovery: each brand answers its own SSDP target (a Pure
  Evoke C-F6 for instance), and Gladys only searched the first declared one.
- Play and pause show as buttons in the device list, no longer as "No value
  recorded".
- A radio that freezes for up to 5 seconds, as some do on a weak Wi-Fi, no
  longer loses the reading or the command, and is asked again after 1.2 s
  instead of being waited for.

## [0.1.3] - 2026-12-08

### Changed

- Trademark notice for Frontier Silicon (unofficial, not affiliated)

## [0.1.2] - 2026-12-03

### Security

- `ws` 8.23.1 in the lock (GHSA-37g9-w4hg-h9qr, memory exhaustion from unbounded pong replies; dependency of the integration SDK).

### Fixed

- Docs: the outputs of the scene actions come from the variable list
  (`{{<step>.<action>.<key>}}`), not `{{<key>}}`.

## [0.1.1] - 2026-10-14

### Added

- One device per Frontier Silicon radio (Roberts, Hama, Medion, Revo,
  Lenco...), found in Discovery through SSDP or typed by address: power,
  volume on the radio's own scale, mute, source (the modes the radio lists:
  DAB, FM, internet radio, Spotify, Bluetooth, AUX...), play, pause,
  previous, next, playback state and now playing.
- Local only, FSAPI with the radio's PIN and without a session, so the
  UNDOK app keeps working; one request at a time per radio, read every 30 s
  (every 5 s for a minute after a command), calm "offline" state for the
  radios that leave the network in standby.
- Scene trigger "now playing changed" (filters: radio, station or title,
  source), silent for the changes made through Gladys.
- Scene actions "play a preset" (by number or name, optionally in another
  source first), "change the source" and "now playing".
- Dashboard widget "Internet radio": now playing, volume, power and the
  presets as buttons.
- "Test the radios" and "List the presets" buttons.

[Unreleased]: https://github.com/LM1LC3N7/gladys-frontier-silicon/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/LM1LC3N7/gladys-frontier-silicon/compare/v0.1.3...v0.2.0
[0.1.3]: https://github.com/LM1LC3N7/gladys-frontier-silicon/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/LM1LC3N7/gladys-frontier-silicon/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/LM1LC3N7/gladys-frontier-silicon/releases/tag/v0.1.1
