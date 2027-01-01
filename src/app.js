// -----------------------------------------------------------------------------
// The integration itself: discovery (SSDP through the core + typed
// addresses), the paced reading of every radio the user created, the
// commands, the music player and its catalog, the scene trigger and actions,
// the widget and the buttons.
// index.js only wires the SDK handlers to it.
//
// Pace (see CLAUDE.md): a 2 s scheduler tick that sends nothing unless a
// radio is due; each radio read every `poll_interval` seconds (30 by
// default, never below 10), every 5 s for a minute after a command, once a
// minute while it is offline. One request at a time per radio (FsapiClient).
// The presets are read on demand only (widget, catalog, scene action, button).
// -----------------------------------------------------------------------------

import {
  MUSIC_PLAYBACK_STATE,
  MUSIC_REPEAT_MODE,
  createLogger,
} from '@gladysassistant/integration-sdk';
import { artworkOrigin, hostOf } from './artwork.js';
import { normalizeConfig } from './config.js';
import { MENU, PACING, SCAN_TIMEOUT_SECONDS, WIDGET_ACTIONS, WIDGETS } from './constants.js';
import {
  FEATURE,
  buildRadioDevice,
  featureKey,
  ids,
  musicFeatureIds,
  parseExternalId,
  radioIdOf,
  radioOfDevice,
  radioStates,
} from './devices.js';
import { FsapiClient, FsapiError, createQueue } from './fsapi/client.js';
import { fsapiBase, ssdpRadio, urlHost } from './fsapi/discovery.js';
import { RadioMenu, searchFor } from './fsapi/menu.js';
import {
  can,
  findMode,
  findPreset,
  fold,
  modesOf,
  nowPlayingLine,
  presetsOf,
  readingOf,
} from './fsapi/model.js';
import {
  DEVICE_PATH,
  MENU_TYPE,
  NODES,
  PLAY_CAPS,
  PLAY_CONTROL,
  PLAY_STATUS,
} from './fsapi/nodes.js';
import { getImage } from './http.js';
import { T } from './i18n.js';
import {
  SOURCES_FOLDER,
  fromPercent,
  menuFolder,
  menuItems,
  modeItems,
  nowPlayingOf,
  page,
  parseMediaId,
  presetItems,
  searchItems,
  sourcesFolder,
  toPercent,
} from './music.js';
import { nowPlayingEvent, nowPlayingTransition } from './triggers.js';
import { radioWidget } from './widget.js';

const defaultTimers = { setTimeout, clearTimeout, setInterval, clearInterval };

/** What inTime() resolves when the job is not done yet. */
const LATE = Symbol('late');

export class FrontierApp {
  constructor({
    gladys,
    logger = createLogger({ name: 'frontier-silicon' }),
    now = Date.now,
    timers = defaultTimers,
    sleep,
  }) {
    this.gladys = gladys;
    this.logger = logger;
    this.now = now;
    this.timers = timers;
    this.sleep = sleep ?? ((ms) => new Promise((resolve) => this.timers.setTimeout(resolve, ms)));
    this.config = normalizeConfig();
    /** external id -> the runtime state of a radio (see stateOf) */
    this.radios = new Map();
    /** host -> the request queue of that radio, shared by all its clients */
    this.queues = new Map();
    this.tickTimer = undefined;
    this.ticking = undefined;
    this.lastStatus = undefined;
    this.generation = 0;
    this.discoveredAt = 0;
    this.discoveryKey = undefined;
    /** Addresses of the radios that refused the PIN during the last discovery. */
    this.discoveryRefused = [];
  }

  // --- Lifecycle -------------------------------------------------------------

  async start(raw = {}) {
    this.stop();
    const generation = ++this.generation;
    this.config = normalizeConfig(raw);
    // A new PIN or address list: new clients, and the triggers re-arm.
    this.radios.clear();
    if (this.config.invalidHosts.length > 0) {
      this.logger.warn(`Ignored addresses at position ${this.config.invalidHosts.join(', ')}`);
    }
    this.tickTimer = this.timers.setInterval(
      () => this.tick().catch((err) => this.logger.warn(`Tick failed: ${err.message}`)),
      PACING.TICK,
    );
    await this.tick();
    const key = JSON.stringify([this.config.pin, this.config.hosts]);
    const stale = this.now() - this.discoveredAt >= PACING.DISCOVERY_TTL;
    if (generation === this.generation && (stale || key !== this.discoveryKey)) {
      await this.publishDevices().catch((err) =>
        this.logger.warn(`Discovery failed: ${err.message}`),
      );
    }
  }

  stop() {
    this.generation += 1;
    this.timers.clearInterval(this.tickTimer);
    this.tickTimer = undefined;
    // A tick of the previous run must not hold back the first one of the next.
    this.ticking = undefined;
  }

  async setStatus(connected, message) {
    const key = JSON.stringify([connected, message ?? null]);
    if (key === this.lastStatus) {
      return;
    }
    this.lastStatus = key;
    await this.gladys
      .setConnectionStatus(connected, message)
      .catch((err) => this.logger.warn(`setConnectionStatus failed: ${err.message}`));
  }

  async updateStatus(devices = this.createdRadios()) {
    if (devices.length === 0 && this.discoveryRefused.length === 0) {
      await this.setStatus(true, T.noRadio);
      return;
    }
    const refused = devices.filter((d) => this.stateOf(d).pinRefused).map((d) => d.name);
    const hosts = new Set(devices.map((d) => radioOfDevice(d).host));
    refused.push(...this.discoveryRefused.filter((host) => !hosts.has(host)));
    if (refused.length > 0) {
      await this.setStatus(false, T.pinRefused(refused));
    } else if (this.config.invalidHosts.length > 0) {
      await this.setStatus(true, T.invalidHosts(this.config.invalidHosts));
    } else {
      const online = devices.filter((d) => !this.stateOf(d).offline).length;
      await this.setStatus(
        true,
        devices.length ? T.ok({ total: devices.length, online }) : T.noRadio,
      );
    }
  }

  refreshWidget() {
    try {
      this.gladys.requestWidgetRefresh(WIDGETS.RADIO);
    } catch (err) {
      this.logger.debug?.(`Widget refresh failed: ${err.message}`);
    }
  }

  // --- Radios ----------------------------------------------------------------------

  /** The radio devices the user created. */
  createdRadios() {
    return (this.gladys.devices ?? []).filter((d) => parseExternalId(d.external_id));
  }

  stateOf(device) {
    let state = this.radios.get(device.external_id);
    if (!state) {
      state = {
        nextAt: 0,
        failures: 0,
        offline: false,
        pinRefused: false,
        fastUntil: 0,
        quietUntil: 0,
        reading: undefined,
        memory: undefined,
        modes: undefined,
        modesAt: 0,
        presets: new Map(),
        client: undefined,
        clientKey: undefined,
        inflight: undefined,
        /** The presets the widget showed last: { modeId, list } */
        shownPresets: undefined,
        /** Commands sent, and the count the last reading started after. */
        commands: 0,
        readAfter: 0,
        /** Commands that change what plays: a slow start gives way to the next one. */
        turn: 0,
        /** Muted by "pause" on a source that has no pause (see silence). */
        softPaused: false,
        /** The walks in the menus, one after the other (see inMenus). */
        menuTail: Promise.resolve(),
        /** Where the last walk left the radio. */
        menuPlace: {},
        /** Where the search of the radio is (RadioMenu.findSearch), once looked for. */
        searchPath: undefined,
        /** Searches asked: only the last one typed is worth a walk. */
        searches: 0,
      };
      this.radios.set(device.external_id, state);
    }
    return state;
  }

  /** A client for a radio, on the request queue of its host. */
  newClient(baseUrl, host) {
    if (!this.queues.has(host)) {
      this.queues.set(host, createQueue());
    }
    return new FsapiClient({
      baseUrl,
      pin: this.config.pin,
      sleep: this.sleep,
      now: this.now,
      queue: this.queues.get(host),
    });
  }

  /** The client of a radio, kept while its address stays. */
  clientOf(state, radio) {
    if (state.clientKey !== radio.baseUrl) {
      state.client = this.newClient(radio.baseUrl, radio.host);
      state.clientKey = radio.baseUrl;
    }
    return state.client;
  }

  /** A created radio by external id -> { device, radio, state, client }. */
  target(externalId) {
    const device = this.createdRadios().find((d) => d.external_id === externalId);
    if (!device) {
      throw new Error(T.errors.unknownRadio);
    }
    const radio = radioOfDevice(device);
    if (!radio.baseUrl) {
      throw new Error(T.errors.unknownRadio);
    }
    const state = this.stateOf(device);
    return { device, radio, state, client: this.clientOf(state, radio) };
  }

  // --- Reading ---------------------------------------------------------------------

  tick() {
    if (!this.ticking) {
      const run = this.doTick().finally(() => {
        if (this.ticking === run) {
          this.ticking = undefined;
        }
      });
      this.ticking = run;
    }
    return this.ticking;
  }

  async doTick() {
    const now = this.now();
    const devices = this.createdRadios();
    const due = devices.filter((d) => this.stateOf(d).nextAt <= now);
    await Promise.all(due.map((d) => this.readRadio(d)));
    await this.updateStatus(devices);
  }

  /** Read one radio now (single-flight per radio). Never throws. */
  readRadio(device) {
    const state = this.stateOf(device);
    if (!state.inflight) {
      state.inflight = this.doRead(device, state).finally(() => {
        state.inflight = undefined;
      });
    }
    return state.inflight;
  }

  async doRead(device, state) {
    const generation = this.generation;
    const radio = radioOfDevice(device);
    if (!radio.baseUrl) {
      state.nextAt = this.now() + this.config.pollInterval * 1000;
      return;
    }
    const client = this.clientOf(state, radio);
    const commands = state.commands;
    try {
      const raw = await client.readState();
      if (raw.power === 1) {
        const modes = await this.ensureModes(state, client, raw.modeKey);
        await client.readTrack(raw, modes?.find((m) => m.key === raw.modeKey)?.source);
        // Unmuted on the radio itself: no longer paused. A reading started
        // before a command says nothing about what the command did.
        if (raw.mute === 0 && commands === state.commands) {
          state.softPaused = false;
        }
      }
      if (generation !== this.generation) {
        return;
      }
      if (state.offline || state.pinRefused) {
        this.logger.info(`${radio.name} answers again`);
      }
      state.failures = 0;
      state.offline = false;
      state.pinRefused = false;
      state.readAfter = commands;
      await this.applyReading(radio, state, readingOf(raw, state.modes ?? [], this.now()));
    } catch (err) {
      if (generation !== this.generation) {
        return;
      }
      await this.readFailed(radio, state, err);
    }
    state.nextAt = this.now() + this.delayOf(state);
  }

  delayOf(state) {
    if (state.pinRefused) {
      return PACING.PIN_RETRY;
    }
    if (state.offline) {
      return PACING.OFFLINE_RETRY;
    }
    return this.now() < state.fastUntil ? PACING.FAST_INTERVAL : this.config.pollInterval * 1000;
  }

  /** The modes of a radio: read once a day, or when an unknown mode shows up. */
  async ensureModes(state, client, modeKey) {
    const now = this.now();
    const unknown =
      Number.isInteger(modeKey) && !(state.modes ?? []).some((m) => m.key === modeKey);
    const stale = !state.modes || now - state.modesAt >= PACING.MODES_TTL;
    // An unknown key is re-read at most once a minute, not at every poll.
    if (!stale && !(unknown && now - state.modesAt >= 60_000)) {
      return state.modes;
    }
    try {
      state.modes = modesOf(await client.list(NODES.VALID_MODES));
    } catch (err) {
      if (err instanceof FsapiError && (err.unreachable || err.code === 'pin')) {
        throw err;
      }
      this.logger.debug?.(`Modes unavailable: ${err.message}`);
      state.modes ??= [];
    }
    state.modesAt = now;
    return state.modes;
  }

  async applyReading(radio, state, reading) {
    const previous = state.reading;
    state.reading = reading;
    await this.gladys
      .publishChangedStates(radioStates(radio.externalId, reading, radio.volumeMax), {
        heartbeat: 30 * 60_000,
      })
      .catch((err) => this.logger.warn(`States of ${radio.name} failed: ${err.message}`));
    await this.publishPlayer(
      radio,
      nowPlayingOf(reading, {
        volumeMax: radio.volumeMax,
        softPaused: state.softPaused,
        artworkUrl: this.artworkUrlOf(radio, reading),
      }),
    );
    const { memory, change } = nowPlayingTransition(state.memory, reading, {
      quiet: this.now() < state.quietUntil,
    });
    state.memory = memory;
    if (change) {
      const event = nowPlayingEvent(radio.externalId, radio.name, reading, change);
      await this.gladys
        .publishSceneEvent(event.key, event.data)
        .catch((err) => this.logger.warn(`Scene event ${event.key} failed: ${err.message}`));
    }
    if (shown(previous) !== shown(reading)) {
      this.refreshWidget();
    }
  }

  /** The states of the music player: the SDK publishes what changed. */
  async publishPlayer(radio, snapshot) {
    try {
      const { count } = await this.gladys.publishNowPlaying(radio.externalId, snapshot, {
        featureExternalIds: musicFeatureIds(radio.externalId),
      });
      return count;
    } catch (err) {
      this.logger.warn(`Player of ${radio.name} failed: ${err.message}`);
      return undefined;
    }
  }

  /**
   * The result of a command of the music player, one value. The player waits
   * for it and says the radio did not respond otherwise, so it is sent even
   * when nothing changed (51 % and 50 % are the same step of a 0-32 radio).
   */
  async confirmPlayer(radio, key, value) {
    if ((await this.publishPlayer(radio, { [key]: value })) !== 0) {
      return;
    }
    const id = musicFeatureIds(radio.externalId)[key] ?? ids.feature(radio.externalId, key);
    await this.gladys
      .publishStates([{ device_feature_external_id: id, state: Number(value) }])
      .catch((err) => this.logger.warn(`Player of ${radio.name} failed: ${err.message}`));
  }

  async readFailed(radio, state, err) {
    if (err instanceof FsapiError && err.code === 'pin') {
      if (!state.pinRefused) {
        this.logger.warn(`${radio.name} refused the PIN`);
      }
      state.pinRefused = true;
      this.refreshWidget();
      return;
    }
    state.failures += 1;
    if (state.offline) {
      return; // calm: already reported
    }
    if (state.failures < PACING.OFFLINE_AFTER) {
      this.logger.debug?.(`${radio.name}: reading failed (${err.message})`);
      return;
    }
    // Some models leave the network in standby: an offline radio reads as off.
    this.logger.info(`${radio.name} is offline (${err.message}); trying again every minute`);
    state.offline = true;
    await this.applyReading(radio, state, { online: false, power: false, playing: false });
  }

  /** A device was just created (or updated): read it now. */
  async deviceCreated(device) {
    if (!parseExternalId(device.external_id)) {
      return;
    }
    this.stateOf(device).nextAt = 0;
    await this.readRadio(device);
    await this.updateStatus();
  }

  async deviceDeleted(device) {
    this.radios.delete(device?.external_id);
    await this.updateStatus();
  }

  // --- Discovery -------------------------------------------------------------------

  async publishDevices() {
    const devices = await this.discover();
    await this.gladys.publishDiscoveredDevices(devices);
    // Gladys updates the params (a new address) of the created radios
    // silently: read the devices back so the poll uses the new address.
    await this.gladys
      .getDevices()
      .catch((err) => this.logger.warn(`Reading the devices failed: ${err.message}`));
    this.discoveredAt = this.now();
    this.discoveryKey = JSON.stringify([this.config.pin, this.config.hosts]);
    await this.updateStatus();
    return devices;
  }

  /** The radios answering SSDP and the typed addresses, read once each. */
  async discover() {
    const candidates = new Map();
    try {
      const results = await this.gladys.scanNetwork('ssdp', {
        timeoutSeconds: SCAN_TIMEOUT_SECONDS,
      });
      for (const result of Array.isArray(results) ? results : []) {
        const found = ssdpRadio(result);
        if (found && !candidates.has(found.host)) {
          candidates.set(found.host, found);
        }
      }
    } catch (err) {
      this.logger.warn(`SSDP scan unavailable (${err.message}): only the typed addresses are read`);
    }
    for (const { host, port } of this.config.hosts) {
      const key = port ? `${host}:${port}` : host;
      if (!candidates.has(key)) {
        candidates.set(key, { host, port });
      }
    }
    const refused = [];
    const radios = await Promise.all(
      [...candidates.values()].map((candidate) =>
        this.probe(candidate).catch((err) => {
          if (err instanceof FsapiError && err.code === 'pin') {
            refused.push(candidate.host);
          }
          this.logger.warn(`No radio read at ${candidate.host}: ${err.message}`);
          return undefined;
        }),
      ),
    );
    this.discoveryRefused = refused;
    const devices = new Map();
    for (const radio of radios) {
      if (radio && !devices.has(radio.radioId)) {
        devices.set(radio.radioId, buildRadioDevice(this.gladys, radio));
      }
    }
    this.logger.info(`Discovery: ${devices.size} radio(s) found`);
    return [...devices.values()];
  }

  /**
   * Find the FSAPI address of a candidate (its SSDP description, then
   * /device, then the default /fsapi) and read what a device needs.
   */
  async probe({ host, port, location, name }) {
    const origin = `http://${urlHost(host)}${port ? `:${port}` : ''}`;
    const describer = this.newClient(`${origin}/fsapi`, host);
    const bases = [];
    for (const url of [location, `${origin}${DEVICE_PATH}`]) {
      if (!url) continue;
      try {
        const description = await describer.describe(url);
        if (description.webfsapi) {
          bases.push(fsapiBase(host, description.webfsapi));
          break;
        }
      } catch (err) {
        this.logger.debug?.(`${host}: no description at ${new URL(url).pathname} (${err.message})`);
      }
    }
    bases.push(fsapiBase(host, `${origin}/fsapi`));
    let failure;
    for (const baseUrl of [...new Set(bases)]) {
      try {
        return await this.readInfo(baseUrl, host, name);
      } catch (err) {
        if (err instanceof FsapiError && err.code === 'pin') {
          throw err;
        }
        failure = err;
      }
    }
    throw failure;
  }

  async readInfo(baseUrl, host, hint) {
    const client = this.newClient(baseUrl, host);
    const friendlyName = await client.get(NODES.FRIENDLY_NAME);
    let radioId = '';
    for (const node of [NODES.RADIO_ID, NODES.WLAN_MAC, NODES.WIRED_MAC]) {
      const id = radioIdOf(await client.tryGet(node));
      if (id && !/^0+$/.test(id)) {
        radioId = id;
        break;
      }
    }
    const version = await client.tryGet(NODES.VERSION);
    const steps = await client.tryGet(NODES.VOLUME_STEPS);
    let modes = [];
    try {
      modes = modesOf(await client.list(NODES.VALID_MODES));
    } catch (err) {
      this.logger.debug?.(`${host}: modes unavailable (${err.message})`);
    }
    const name =
      String(friendlyName ?? '')
        .trim()
        .slice(0, 60) ||
      hint ||
      `Radio ${host}`;
    return {
      radioId: radioId || `ip-${host.replace(/[^a-z0-9]/gi, '-').toLowerCase()}`,
      host,
      baseUrl,
      name,
      version: typeof version === 'string' ? version : undefined,
      volumeSteps: steps,
      modes,
    };
  }

  // --- Commands --------------------------------------------------------------------

  /** Error from the radio -> a message for Gladys (never the URL nor the PIN). */
  commandError(radio, err) {
    if (err instanceof FsapiError) {
      if (err.code === 'pin') return new Error(T.errors.pin(radio.name));
      if (err.unreachable) return new Error(T.errors.unreachable(radio.name, err.message));
      if (err.code === 'status') return new Error(T.errors.refused(radio.name, err.status));
    }
    return err;
  }

  /**
   * Run a command on a radio. `quiet`: the "now playing" change it causes
   * fires no scene event. Then the radio is read soon, and often for a minute.
   * The job is given `overtaken`: was the radio asked to play something else since?
   */
  async command({ radio, state }, job, { quiet = true } = {}) {
    if (quiet) {
      state.quietUntil = this.now() + PACING.FAST_WINDOW;
      state.turn += 1;
    }
    const { turn } = state;
    try {
      return await job(() => turn !== state.turn);
    } catch (err) {
      throw this.commandError(radio, err);
    } finally {
      state.commands += 1;
      state.fastUntil = this.now() + PACING.FAST_WINDOW;
      state.nextAt = Math.min(state.nextAt, this.now() + PACING.SETTLE);
    }
  }

  async publishNow(states) {
    await this.gladys
      .publishChangedStates(states)
      .catch((err) => this.logger.warn(`States failed: ${err.message}`));
  }

  async ensurePower(client) {
    if ((await client.get(NODES.POWER)) !== 1) {
      await client.set(NODES.POWER, 1, { slow: true });
    }
  }

  /** Undo a "pause" that was a mute, before anything is played. */
  async unpause(t) {
    if (t.state.softPaused) {
      await t.client.set(NODES.MUTE, 0);
      t.state.softPaused = false;
      await this.showMute(t, false);
    }
  }

  /** The radio was just muted or unmuted: both mute features say so at once. */
  async showMute({ radio, state }, muted) {
    if (state.reading) {
      state.reading.mute = muted;
    }
    await this.publishNow([
      {
        device_feature_external_id: ids.feature(radio.externalId, FEATURE.MUTE),
        state: muted ? 1 : 0,
      },
    ]);
    await this.publishPlayer(radio, { mute: muted });
  }

  /** Refuse what the current source cannot do: the radio may say FS_OK and ignore it. */
  async requireCap({ radio, state, client }, bit) {
    const caps = await client.tryGet(NODES.PLAY_CAPS);
    if (!can(caps, bit)) {
      throw new Error(T.errors.notHere(radio.name, state.reading?.mode?.label));
    }
    return caps;
  }

  /** "Play" -> the playback state reached. In standby, it turns the radio on. */
  async resume(t) {
    if ((await t.client.get(NODES.POWER)) !== 1) {
      await t.client.set(NODES.POWER, 1, { slow: true });
      await this.unpause(t);
      return MUSIC_PLAYBACK_STATE.BUFFERING;
    }
    await this.unpause(t);
    const status = await t.client.tryGet(NODES.PLAY_STATUS);
    if (status !== PLAY_STATUS.PLAYING) {
      // "Play" only resumes a paused stream; a stopped one restarts with
      // "stop" (observed by Home Assistant's integration).
      const control = status === PLAY_STATUS.STOPPED ? PLAY_CONTROL.STOP : PLAY_CONTROL.PLAY;
      await t.client.set(NODES.PLAY_CONTROL, control);
    }
    return MUSIC_PLAYBACK_STATE.PLAYING;
  }

  /**
   * "Pause" or "stop" -> the playback state reached. A live source has no
   * pause (DAB, FM, AUX and internet radio answer FS_FAIL), and a Pure Evoke
   * C-F6 accepts "stop" on internet radio without stopping: the radio is then
   * muted, and "play" gives the sound back.
   */
  async silence(t, wanted) {
    const { client, state } = t;
    if ((await client.get(NODES.POWER)) !== 1) {
      return MUSIC_PLAYBACK_STATE.IDLE;
    }
    const status = await client.tryGet(NODES.PLAY_STATUS);
    const caps = await client.tryGet(NODES.PLAY_CAPS);
    if (wanted === MUSIC_PLAYBACK_STATE.IDLE) {
      if (status === PLAY_STATUS.IDLE || status === PLAY_STATUS.STOPPED) {
        return wanted; // "stop" would restart it
      }
      if (can(caps, PLAY_CAPS.STOP) && (await this.tryControl(client, PLAY_CONTROL.STOP))) {
        await this.sleep(PACING.STOP_CHECK);
        const after = await client.tryGet(NODES.PLAY_STATUS);
        if (after === PLAY_STATUS.IDLE || after === PLAY_STATUS.STOPPED) {
          return wanted;
        }
      }
    }
    if (status === PLAY_STATUS.PAUSED) {
      return MUSIC_PLAYBACK_STATE.PAUSED;
    }
    if (can(caps, PLAY_CAPS.PAUSE) && (await this.tryControl(client, PLAY_CONTROL.PAUSE))) {
      return MUSIC_PLAYBACK_STATE.PAUSED;
    }
    await client.set(NODES.MUTE, 1);
    state.softPaused = true;
    await this.showMute(t, true);
    return MUSIC_PLAYBACK_STATE.PAUSED;
  }

  /** A transport command -> false when the radio refuses it. */
  async tryControl(client, control) {
    try {
      await client.set(NODES.PLAY_CONTROL, control);
      return true;
    } catch (err) {
      if (err instanceof FsapiError && err.code === 'status') {
        return false;
      }
      throw err;
    }
  }

  async modesOf(state, client) {
    return (await this.ensureModes(state, client, null)) ?? [];
  }

  async currentMode(state, client) {
    const key = await client.tryGet(NODES.MODE);
    const modes = await this.ensureModes(state, client, key);
    return (modes ?? []).find((m) => m.key === key);
  }

  /** The presets of a mode, from the cache when recent. */
  async presetsFor(state, client, modeId, { fresh = false } = {}) {
    const cached = state.presets.get(modeId);
    if (!fresh && cached && this.now() - cached.at < PACING.PRESETS_TTL) {
      return cached.list;
    }
    const list = presetsOf(await client.readPresets());
    state.presets.set(modeId, { list, at: this.now() });
    return list;
  }

  async setValue(device, feature, value) {
    const t = this.target(device.external_id);
    const id = t.device.external_id;
    const key = featureKey(feature.external_id);
    const state = (k, v) => ({ device_feature_external_id: ids.feature(id, k), state: v });
    switch (key) {
      case FEATURE.POWER: {
        const on = Number(value) === 1 ? 1 : 0;
        await this.command(t, async () => {
          await t.client.set(NODES.POWER, on, { slow: true });
          if (on) {
            await this.unpause(t);
          }
        });
        await this.publishNow([state(FEATURE.POWER, on)]);
        if (!on) {
          // The player does not show the station until the next reading.
          const off = { online: true, power: false };
          await this.publishPlayer(t.radio, nowPlayingOf(off, { volumeMax: t.radio.volumeMax }));
        }
        return;
      }
      case FEATURE.VOLUME: {
        await this.setVolume(t, Math.round(Number(value) || 0));
        return;
      }
      case FEATURE.MUSIC_VOLUME: {
        await this.setVolume(t, fromPercent(value, t.radio.volumeMax));
        return;
      }
      case FEATURE.MUTE: {
        // Gladys renders VOLUME_MUTE as a button: each press toggles.
        await this.setMute(
          t,
          async () => !(t.state.reading?.mute ?? (await t.client.tryGet(NODES.MUTE)) === 1),
        );
        return;
      }
      case FEATURE.MUSIC_MUTE: {
        await this.setMute(t, async () => Number(value) === 1);
        return;
      }
      case FEATURE.MODE: {
        const mode = await this.switchMode(t, String(value));
        await this.publishNow([
          state(FEATURE.POWER, 1),
          { device_feature_external_id: ids.feature(id, FEATURE.MODE), text: mode.id },
        ]);
        return;
      }
      case FEATURE.PLAY:
        await this.setPlayback(t, MUSIC_PLAYBACK_STATE.PLAYING);
        return;
      case FEATURE.PAUSE:
        await this.setPlayback(t, MUSIC_PLAYBACK_STATE.PAUSED);
        return;
      case FEATURE.PLAYBACK_STATE:
        await this.setPlayback(t, Number(value));
        return;
      case FEATURE.NEXT:
      case FEATURE.PREVIOUS: {
        const [bit, control] =
          key === FEATURE.NEXT
            ? [PLAY_CAPS.NEXT, PLAY_CONTROL.NEXT]
            : [PLAY_CAPS.PREVIOUS, PLAY_CONTROL.PREVIOUS];
        await this.command(t, async () => {
          await this.requireCap(t, bit);
          await t.client.set(NODES.PLAY_CONTROL, control);
        });
        return;
      }
      case FEATURE.SHUFFLE: {
        const shuffle = Number(value) === 1 ? 1 : 0;
        await this.command(t, async () => {
          await this.requireCap(t, PLAY_CAPS.SHUFFLE);
          await t.client.set(NODES.SHUFFLE, shuffle);
        });
        await this.confirmPlayer(t.radio, 'shuffle', shuffle);
        return;
      }
      case FEATURE.REPEAT: {
        const repeat = await this.command(t, async () => {
          const caps = await this.requireCap(t, PLAY_CAPS.REPEAT);
          // The player goes round off, all, one: a source without "repeat
          // one" goes back to off, or its button would be stuck on an error.
          const one = Number(value) === MUSIC_REPEAT_MODE.ONE;
          const mode = one && !can(caps, PLAY_CAPS.REPEAT_ONE) ? MUSIC_REPEAT_MODE.OFF : value;
          await t.client.set(NODES.REPEAT, Number(mode));
          return Number(mode);
        });
        await this.confirmPlayer(t.radio, 'repeat', repeat);
        return;
      }
      case FEATURE.POSITION: {
        const position = Math.max(0, Math.round(Number(value) || 0));
        await this.command(t, async () => {
          await this.requireCap(t, PLAY_CAPS.SEEK);
          await t.client.set(NODES.POSITION, position * 1000);
        });
        await this.publishPlayer(t.radio, { position });
        return;
      }
      default:
        throw new Error(T.errors.readOnly(key));
    }
  }

  /** Play, pause or stop, and say what the radio really did. */
  async setPlayback(t, wanted) {
    const reached = await this.command(t, () =>
      wanted === MUSIC_PLAYBACK_STATE.PLAYING ? this.resume(t) : this.silence(t, wanted),
    );
    await this.confirmPlayer(t.radio, 'playback_state', reached);
    this.refreshWidget();
  }

  /** Set the volume, on the scale of the radio; both volume features follow. */
  async setVolume(t, wanted) {
    const volume = Math.max(0, Math.min(t.radio.volumeMax, wanted));
    await this.command(t, () => t.client.set(NODES.VOLUME, volume), { quiet: false });
    await this.publishNow([
      {
        device_feature_external_id: ids.feature(t.radio.externalId, FEATURE.VOLUME),
        state: volume,
      },
    ]);
    await this.confirmPlayer(t.radio, 'volume', toPercent(volume, t.radio.volumeMax));
  }

  /** Mute or unmute (`wanted` resolves which); both mute features follow. */
  async setMute(t, wanted) {
    const muted = await this.command(
      t,
      async () => {
        const mute = await wanted();
        await t.client.set(NODES.MUTE, mute ? 1 : 0);
        return mute;
      },
      { quiet: false },
    );
    // A mute asked for is a mute, not a pause.
    t.state.softPaused = false;
    await this.showMute(t, muted);
    await this.confirmPlayer(t.radio, 'mute', muted);
  }

  /** Turn the radio on, on a source ('' for the current one) -> its mode. */
  async reachMode({ state, client }, wanted) {
    const modes = await this.modesOf(state, client);
    await this.ensurePower(client);
    const mode = await this.currentMode(state, client);
    const target = wanted ? this.selectableMode(modes, wanted) : mode;
    if (target?.key !== mode?.key) {
      await client.set(NODES.MODE, target.key, { slow: true });
    }
    return target;
  }

  /** A mode the radio lets select (not "DMR", the remote playback), else an error. */
  selectableMode(modes, query) {
    const mode = findMode(modes, query);
    if (!mode?.selectable) {
      const names = modes.filter((m) => m.selectable).map((m) => m.label);
      throw new Error(T.errors.unknownMode(query, names));
    }
    return mode;
  }

  /** Power the radio on if needed and select a mode (id, label or family). */
  async switchMode(t, query) {
    return this.command(t, async () => {
      const modes = await this.modesOf(t.state, t.client);
      const mode = this.selectableMode(modes, query);
      await this.ensurePower(t.client);
      await t.client.set(NODES.MODE, mode.key, { slow: true });
      await this.unpause(t);
      return mode;
    });
  }

  // --- Scene actions ---------------------------------------------------------------

  async setMode(fields = {}) {
    const t = this.target(fields.radio);
    const query = String(fields.mode ?? '').trim();
    if (!query) {
      throw new Error(T.errors.noMode);
    }
    const mode = await this.switchMode(t, query);
    return { mode: mode.label, mode_id: mode.id, source: mode.source };
  }

  async playPreset(fields = {}) {
    const t = this.target(fields.radio);
    const query = String(fields.preset ?? '').trim();
    if (!query) {
      throw new Error(T.errors.noPreset);
    }
    const wanted = String(fields.mode ?? '').trim();
    return this.command(t, async () => {
      const mode = await this.reachMode(t, wanted);
      const presets = await this.presetsFor(t.state, t.client, mode?.id ?? '');
      const preset = findPreset(presets, query);
      if (!preset) {
        throw new Error(
          T.errors.unknownPreset(
            query,
            presets.map((p) => `${p.number}. ${p.name}`),
          ),
        );
      }
      await t.client.selectPreset(preset.key);
      await this.unpause(t);
      return { preset: preset.number, preset_name: preset.name, mode: mode?.label ?? '' };
    });
  }

  async getNowPlaying(fields = {}) {
    const t = this.target(fields.radio);
    // A recent reading is reused, unless a command was sent since.
    const recent =
      t.state.reading?.at &&
      this.now() - t.state.reading.at < PACING.FRESH &&
      t.state.readAfter === t.state.commands;
    if (!recent || t.state.offline) {
      await this.readRadio(t.device);
    }
    if (t.state.pinRefused) {
      throw new Error(T.errors.pin(t.radio.name));
    }
    const r = t.state.reading ?? { online: false, power: false, playing: false };
    const on = Boolean(r.online && r.power);
    return {
      online: Boolean(r.online),
      power: on,
      playing: on && Boolean(r.playing) && !t.state.softPaused,
      mode: on ? (r.mode?.label ?? '') : '',
      source: on ? (r.mode?.source ?? 'other') : '',
      name: on ? r.name : '',
      text: on ? r.text : '',
      artist: on ? r.artist : '',
      album: on ? r.album : '',
      summary: nowPlayingLine(r),
      volume: on && r.volume !== null ? r.volume : null,
      artwork_url: on ? r.graphic : '',
    };
  }

  // --- Music player: the catalog and the artwork -------------------------------------

  /** The result of `job`, or LATE when Gladys is about to give up; the job goes on. */
  async inTime(job) {
    let timer;
    const late = new Promise((resolve) => {
      timer = this.timers.setTimeout(() => resolve(LATE), PACING.MUSIC_BUDGET);
    });
    try {
      return await Promise.race([job, late]);
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  /**
   * The current source and its presets. The radios read them in standby too:
   * a scene can be written while the radio is off.
   */
  async currentPresets({ state, client }) {
    const mode = await this.currentMode(state, client);
    if (!mode) {
      return { mode, presets: [] };
    }
    try {
      return { mode, presets: await this.presetsFor(state, client, mode.id) };
    } catch (err) {
      if (err instanceof FsapiError && err.code === 'status') {
        return { mode, presets: state.presets.get(mode.id)?.list ?? [] };
      }
      throw err;
    }
  }

  /** What the catalog knows: only the presets of the current source can be read. */
  async catalog(t) {
    const { mode: current, presets } = await this.currentPresets(t);
    const known = new Map([...t.state.presets].map(([modeId, { list }]) => [modeId, list]));
    if (current) {
      known.set(current.id, presets);
    }
    const modes = t.state.modes ?? [];
    const itemsOf = (mode) => (mode ? presetItems(mode, known.get(mode.id) ?? []) : []);
    return { current, modes, itemsOf };
  }

  /** Run a catalog read; its errors are shown in the player. */
  async readCatalog(device, job) {
    const t = this.target(device?.external_id);
    try {
      return await job(await this.catalog(t), t);
    } catch (err) {
      throw this.commandError(t.radio, err);
    }
  }

  /**
   * The root: the presets of the current source, the menus of the internet
   * radio (its directory of stations), then the folder of the sources.
   */
  browseMusic(device, { parentId = null, offset, limit } = {}) {
    return this.readCatalog(device, ({ current, modes, itemsOf }, t) => {
      if (parentId === null) {
        const menus = modes.filter((m) => m.source === 'internet_radio' && m.selectable);
        return page([...itemsOf(current), ...menus.map(menuFolder), sourcesFolder()], {
          offset,
          limit,
        });
      }
      if (parentId === SOURCES_FOLDER) {
        return page(
          modeItems(modes, (mode) => itemsOf(mode).length > 0),
          { offset, limit },
        );
      }
      const parent = parseMediaId(parentId);
      const mode = parent?.kind !== 'preset' && modes.find((m) => m.id === parent?.modeId);
      if (!mode) {
        throw new Error(T.errors.unknownMedia);
      }
      if (parent.kind === 'menu') {
        if (mode.key !== current?.key) {
          throw new Error(T.errors.menuElsewhere(t.radio.name, mode.label));
        }
        return this.browseMenu(t, mode, parent.path, { offset, limit });
      }
      return page(itemsOf(mode), { offset, limit });
    });
  }

  /** The presets and the sources, then the directory of the internet radio. */
  searchMusic(device, request) {
    return this.readCatalog(device, async ({ current, modes, itemsOf }, t) => {
      const others = modes.filter((mode) => mode.id !== current?.id);
      const known = [current, ...others].flatMap(itemsOf);
      const items = searchItems([...known, ...modeItems(modes)], request);
      return { items: [...items, ...(await this.searchDirectory(t, current, request, items))] };
    });
  }

  /**
   * One walk in the menus of a radio at a time: they are a place the radio
   * stands in, two walks at once would lose each other.
   */
  inMenus(state, job) {
    const run = state.menuTail.then(() => job());
    state.menuTail = run.catch(() => {});
    return run;
  }

  /** A folder of the menus; only those of the current source can be read. */
  browseMenu({ radio, state, client }, mode, path, { offset = 0, limit = 50 }) {
    return this.inMenus(state, async () => {
      const menu = new RadioMenu(client, state.menuPlace);
      try {
        if (!(await menu.open(path))) {
          throw new Error(T.errors.unknownStation(path.at(-1).name ?? path.at(-1).query));
        }
        const entries = await menu.read(offset, limit);
        const items = menuItems(mode, path, entries);
        if (entries.length < limit) {
          // The end. Read whole, the texts and the search entries left out do not count.
          return { items, total: offset === 0 ? items.length : offset + entries.length };
        }
        return { items, total: (await menu.count()) ?? offset + entries.length };
      } catch (err) {
        const refused = err instanceof FsapiError && err.code === 'status';
        if (refused && (await client.tryGet(NODES.POWER)) !== 1) {
          throw new Error(T.errors.menuOff(radio.name), { cause: err });
        }
        throw err;
      }
    });
  }

  /** Search the directory of the radio; whatever fails, the presets found stay. */
  async searchDirectory({ radio, state, client }, mode, { query, type = null, limit = 20 }, found) {
    const room = limit - found.length;
    if (mode?.source !== 'internet_radio' || room <= 0 || fold(query).length < MENU.MIN_QUERY) {
      return [];
    }
    state.searches += 1;
    const turn = state.searches;
    const typedOver = () => turn !== state.searches;
    try {
      const walk = this.inMenus(state, async () => {
        if (typedOver()) {
          return []; // a newer search is waiting
        }
        const menu = new RadioMenu(client, state.menuPlace, typedOver);
        state.searchPath ??= await menu.findSearch();
        const path = state.searchPath && searchFor(state.searchPath, query);
        if (!path || !(await menu.open(path))) {
          state.searchPath = undefined;
          return [];
        }
        const entries = await menu.read(0, room);
        return menuItems(mode, path, entries).filter((item) => !type || item.type === type);
      });
      const items = await this.inTime(walk);
      if (items !== LATE) {
        return items;
      }
      if (found.length === 0) {
        throw new Error(T.errors.searchSlow(radio.name));
      }
      return [];
    } catch (err) {
      if (!(err instanceof FsapiError)) {
        throw err;
      }
      this.logger.debug?.(`Search on ${radio.name} failed: ${err.message}`);
      return [];
    }
  }

  /**
   * Play a station of the menus, where it was, else by its name in the search.
   * The walk can be long: it stops when the radio is asked for something else.
   */
  playStation(t, { modeId, path }) {
    const { state, client } = t;
    const station = path.at(-1);
    return this.command(t, async (overtaken) => {
      try {
        await this.reachMode(t, modeId);
        await this.inMenus(state, async () => {
          const menu = new RadioMenu(client, state.menuPlace, overtaken);
          let entry = (await menu.open(path.slice(0, -1))) ? await menu.find(station) : undefined;
          if (entry?.type !== MENU_TYPE.STATION) {
            state.searchPath ??= await menu.findSearch();
            entry = state.searchPath && (await menu.searchStation(state.searchPath, station.name));
          }
          if (overtaken()) {
            return;
          }
          if (!entry) {
            throw new Error(T.errors.unknownStation(station.name));
          }
          await client.set(NODES.SELECT_ITEM, entry.key, { slow: true });
        });
      } catch (err) {
        if (!overtaken()) {
          throw err;
        }
      }
      if (!overtaken()) {
        await this.unpause(t);
      }
    });
  }

  /**
   * Play an item of the catalog (the player, or the "play music" scene action).
   * A slow radio is not an error: the item is then said to be loading, and the
   * reading that follows the command tells what plays in the end.
   */
  async playMedia(device, media) {
    const { radio, state } = this.target(device?.external_id);
    const start = this.startMedia(device, media);
    const { turn } = state; // the one the start just took
    if ((await this.inTime(start)) !== LATE) {
      return;
    }
    start.catch((err) => this.logger.warn(`${radio.name}: slow start failed: ${err.message}`));
    if (turn === state.turn) {
      await this.publishPlayer(radio, { playback_state: MUSIC_PLAYBACK_STATE.BUFFERING });
    }
  }

  async startMedia(device, media) {
    const wanted = parseMediaId(media?.id);
    if (wanted?.kind === 'preset') {
      await this.playPreset({
        radio: device?.external_id,
        preset: String(wanted.number),
        mode: wanted.modeId,
      });
    } else if (wanted?.kind === 'mode') {
      await this.setMode({ radio: device?.external_id, mode: wanted.modeId });
    } else if (wanted?.kind === 'menu' && wanted.path.at(-1)?.name) {
      await this.playStation(this.target(device?.external_id), wanted);
    } else {
      throw new Error(T.errors.unknownMedia);
    }
  }

  /** The address of the artwork, null when there is none or it may not be read. */
  artworkUrlOf(radio, reading) {
    if (!reading?.graphic) {
      return null;
    }
    const origin = artworkOrigin(reading.graphic, [radio.host]);
    const allowed = origin === 'radio' || (origin === 'internet' && this.config.internetArtwork);
    return allowed ? reading.graphic : null;
  }

  /** The bytes behind an artwork key, in base64 (Gladys asks, then caches an hour). */
  async getArtwork(key) {
    const url = this.gladys.artworkUrls.get(key);
    const hosts = this.createdRadios().map((device) => radioOfDevice(device).host);
    const origin = url && artworkOrigin(url, hosts);
    let bytes;
    if (origin === 'radio') {
      // Through the queue of the radio: one request at a time, images too.
      const client = this.newClient(url, hostOf(new URL(url)));
      bytes = await client.exclusive(() => getImage(url, { internet: false }), 0);
    } else if (origin === 'internet' && this.config.internetArtwork) {
      bytes = await getImage(url);
    } else {
      throw new Error(T.errors.unknownArtwork);
    }
    return bytes.toString('base64');
  }

  // --- Widget ----------------------------------------------------------------------

  async getWidget(_key, { settings = {}, language } = {}) {
    const device = this.createdRadios().find((d) => d.external_id === settings.radio);
    if (!device) {
      return {
        ttl_seconds: 300,
        components: [{ type: 'text', text: T.widget.chooseRadio, variant: 'body' }],
      };
    }
    const state = this.stateOf(device);
    const reading = state.reading;
    if (reading?.power && !state.offline && !state.pinRefused) {
      const modeId = reading.mode?.id ?? '';
      try {
        const { client } = this.target(device.external_id);
        state.shownPresets = { modeId, list: await this.presetsFor(state, client, modeId) };
      } catch (err) {
        this.logger.debug?.(`Presets of ${device.name} unavailable: ${err.message}`);
      }
    }
    return radioWidget({
      deviceId: device.external_id,
      name: device.name,
      state: {
        reading,
        offline: state.offline,
        pinRefused: state.pinRefused,
        softPaused: state.softPaused,
        presets: state.shownPresets,
      },
      language: language === 'fr' ? 'fr' : 'en',
    });
  }

  async widgetAction(_key, actionKey, params = {}, { settings = {}, values } = {}) {
    const key = String(actionKey);
    if (key !== WIDGET_ACTIONS.PRESET_FORM && !key.startsWith(WIDGET_ACTIONS.PRESET)) {
      return T.widget.failed(`unknown action ${key.slice(0, 40)}`);
    }
    try {
      const played = await this.playPreset({
        radio: settings.radio,
        preset: values?.preset ?? params.preset,
        mode: params.mode,
      });
      return T.widget.playing(`${played.preset}. ${played.preset_name}`);
    } catch (err) {
      return T.widget.failed(err.message);
    } finally {
      this.refreshWidget();
    }
  }

  // --- Configuration screen buttons --------------------------------------------------

  async testConnection() {
    const lines = { en: [], fr: [] };
    const devices = this.createdRadios();
    for (const device of devices) {
      const state = this.stateOf(device);
      await this.readRadio(device);
      const { host } = radioOfDevice(device);
      const r = state.reading;
      if (state.pinRefused) {
        lines.en.push(`${device.name} (${host}): PIN refused.`);
        lines.fr.push(`${device.name} (${host}) : code PIN refusé.`);
      } else if (state.offline || !r?.online) {
        lines.en.push(`${device.name} (${host}): no answer (standby, unplugged or new address).`);
        lines.fr.push(
          `${device.name} (${host}) : pas de réponse (veille, débranchée ou nouvelle adresse).`,
        );
      } else if (!r.power) {
        lines.en.push(`${device.name} (${host}): answers, in standby.`);
        lines.fr.push(`${device.name} (${host}) : répond, en veille.`);
      } else {
        const detail = [r.mode?.label, r.volume === null ? '' : `volume ${r.volume}`]
          .filter(Boolean)
          .join(', ');
        lines.en.push(`${device.name} (${host}): on, ${detail}.`);
        lines.fr.push(`${device.name} (${host}) : allumée, ${detail}.`);
      }
    }
    const created = new Set(devices.map((d) => radioOfDevice(d).host));
    for (const { host, port } of this.config.hosts.filter((h) => !created.has(h.host))) {
      try {
        const radio = await this.probe({ host, port });
        lines.en.push(`${host}: ${radio.name} answers; add it from Discovery.`);
        lines.fr.push(`${host} : ${radio.name} répond ; ajoutez-la depuis Découverte.`);
      } catch (err) {
        const pin = err instanceof FsapiError && err.code === 'pin';
        lines.en.push(`${host}: ${pin ? 'PIN refused' : `no radio answers (${err.message})`}.`);
        lines.fr.push(`${host} : ${pin ? 'code PIN refusé' : `aucune radio (${err.message})`}.`);
      }
    }
    await this.updateStatus();
    if (lines.en.length === 0) {
      return T.test.none;
    }
    return { en: lines.en.join('\n'), fr: lines.fr.join('\n') };
  }

  async listPresets(fields = {}) {
    const t = this.target(fields.radio);
    try {
      const mode = await this.currentMode(t.state, t.client);
      const presets = await this.presetsFor(t.state, t.client, mode?.id ?? '', { fresh: true });
      if (presets.length === 0) {
        return T.presets.none(t.radio.name, mode?.label);
      }
      const list = presets.map((p) => `${p.number}. ${p.name}`).join('\n');
      return {
        en: `${t.radio.name}, ${mode?.label ?? 'current mode'}:\n${list}`,
        fr: `${t.radio.name}, ${mode?.label ?? 'mode actuel'} :\n${list}`,
      };
    } catch (err) {
      throw this.commandError(t.radio, err);
    }
  }
}

/** What the widget shows of a reading, to nudge it only when that changed. */
function shown(reading) {
  if (!reading) {
    return '';
  }
  return JSON.stringify([
    reading.online,
    reading.power,
    reading.mode?.id,
    reading.status,
    reading.name,
    reading.text,
    reading.artist,
    reading.album,
  ]);
}
