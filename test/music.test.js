// -----------------------------------------------------------------------------
// The music player (Gladys 5.3+): what it shows, its commands, its catalog
// and the artwork. The behaviours of the fake radio (what each source
// refuses, or accepts and ignores) are those of a real Pure Evoke C-F6.
// -----------------------------------------------------------------------------

import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { validateMediaItems } from '@gladysassistant/integration-sdk';
import { createFakeGladys } from '@gladysassistant/integration-sdk/testing';
import { FrontierApp } from '../src/app.js';
import { artworkOrigin, isPublicAddress } from '../src/artwork.js';
import { MENU, PACING } from '../src/constants.js';
import { buildRadioDevice } from '../src/devices.js';
import { getImage, setFetch, setLookup } from '../src/http.js';
import { fromPercent, menuId, nowPlayingOf, parseMediaId, toPercent } from '../src/music.js';
import {
  MODE_KEYS,
  createRadio,
  installRadios,
  menuTree,
  radioState,
} from './helpers/fakeRadio.js';
import { createFakeTimers } from './helpers/fakeTimers.js';

const HOST = '192.168.1.183';
const RADIO = 'ext:fs:radio:0022610a1b2c';
const LOGO = 'http://assets.example.com/assets/150x150/53/21/789204.png';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const f = (key) => `${RADIO}:${key}`;

// PAUSE 1, STOP 2, NEXT 4, PREVIOUS 8, SHUFFLE 64, REPEAT 128, SEEK 256
const CAPS = { IR: 2050, DAB: 2060, AUX: 0, SPOTIFY: 2253 };
const live = (state = {}) =>
  radioState({
    mode: MODE_KEYS.IR,
    caps: CAPS.IR,
    ignoresStop: true,
    name: 'RMC',
    text: 'Débats, informations',
    graphic: LOGO,
    ...state,
  });
const spotify = (state = {}) =>
  radioState({
    mode: MODE_KEYS.Spotify,
    caps: CAPS.SPOTIFY,
    name: 'Blue in Green',
    text: '',
    artist: 'Miles Davis',
    album: 'Kind of Blue',
    duration: 337_400,
    position: 12_600,
    ...state,
  });

let restore = [];
afterEach(() => {
  restore.forEach((undo) => undo());
  restore = [];
});

async function setup({ state = live(), config = {} } = {}) {
  const radio = createRadio({ state });
  const fake = installRadios([radio]);
  restore.push(() => fake.restore());
  const device = buildRadioDevice(createFakeGladys({ selector: 'fs' }), {
    radioId: '0022610a1b2c',
    host: HOST,
    baseUrl: `http://${HOST}/fsapi`,
    name: 'Keukenradio',
    volumeSteps: 33,
    modes: [],
  });
  const gladys = createFakeGladys({ selector: 'fs', config, devices: [device] });
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  const timers = createFakeTimers();
  const clock = { now: Date.parse('2026-12-23T18:00:00Z') };
  const app = new FrontierApp({
    gladys,
    logger: { debug: () => {}, info: () => {}, warn: log, error: log },
    now: () => clock.now,
    timers,
    sleep: async () => {},
  });
  gladys.onSetValue((d, feature, value) => app.setValue(d, feature, value));
  gladys.onMusicBrowse((d, request) => app.browseMusic(d, request));
  gladys.onMusicSearch((d, request) => app.searchMusic(d, request));
  gladys.onMusicPlay((d, media) => app.playMedia(d, media));
  gladys.onMusicGetArtwork((key) => app.getArtwork(key));
  await gladys.connect();
  await app.start(config);
  restore.push(() => app.stop());
  return {
    app,
    gladys,
    radio,
    fake,
    device,
    logs,
    last: (key) => gladys.fake.lastState(f(key)),
    count: (key) =>
      gladys.fake.states.filter((s) => s.device_feature_external_id === f(key)).length,
    set: (key, value) => gladys.fake.setValue(device, { external_id: f(key) }, value),
    advance: async (ms) => {
      clock.now += ms;
      await timers.runIntervals();
    },
  };
}

// --- What it shows -------------------------------------------------------------------

test('a live station: the title is the station, no duration, no position', async () => {
  const { last, count, fake, advance, logs } = await setup();
  assert.equal(last('playback_state'), 1);
  assert.equal(last('title'), 'RMC');
  assert.equal(last('artist'), 'Débats, informations');
  assert.equal(last('album'), '');
  assert.equal(last('duration'), 0);
  assert.equal(count('position'), 0);
  assert.equal(last('music_volume'), 31, '10 of 32');
  assert.equal(last('music_mute'), 0);
  assert.ok(!fake.fsapi().some((c) => /duration|position|shuffle|repeat/.test(c)));
  const before = count('title');
  await advance(30_000);
  assert.equal(count('title'), before, 'only what changed is published');
  assert.deepEqual(logs, []);
});

test('a track: artist, album, duration and position in seconds; then standby clears all', async () => {
  const { last, count, radio, advance } = await setup({ state: spotify({ shuffle: 1 }) });
  assert.equal(last('title'), 'Blue in Green');
  assert.equal(last('artist'), 'Miles Davis');
  assert.equal(last('album'), 'Kind of Blue');
  assert.equal(last('duration'), 337);
  assert.equal(last('position'), 13);
  assert.equal(last('shuffle'), 1);
  assert.equal(last('repeat'), 0);
  assert.equal(count('position'), 1);
  radio.state.power = 0;
  await advance(30_000);
  assert.equal(last('playback_state'), 2, 'idle, no longer "paused"');
  assert.deepEqual(['title', 'artist', 'album', 'artwork'].map(last), ['', '', '', '']);
});

test('the snapshot: buffering, a source without a name, an unknown volume', () => {
  const reading = {
    online: true,
    power: true,
    status: 1,
    mode: { id: 'AUXIN', label: 'Entrée Aux' },
    name: '',
    text: '',
    artist: '',
    album: '',
    duration: null,
    position: null,
    volume: null,
    mute: null,
  };
  const snapshot = nowPlayingOf(reading, { volumeMax: 32 });
  assert.equal(snapshot.playback_state, 3);
  assert.equal(snapshot.title, 'Entrée Aux');
  assert.ok(!('volume' in snapshot) && !('mute' in snapshot) && !('position' in snapshot));
});

// --- Its commands --------------------------------------------------------------------

test('pause on a live source mutes it, play gives the sound back', async () => {
  for (const state of [live(), radioState({ caps: CAPS.DAB }), radioState({ caps: CAPS.AUX })]) {
    const { set, last, radio, advance } = await setup({ state });
    assert.equal((await set('playback_state', 0)).success, true);
    assert.equal(radio.state.mute, 1);
    assert.deepEqual([last('mute'), last('music_mute')], [1, 1]);
    assert.equal(last('playback_state'), 0);
    await advance(PACING.SETTLE);
    assert.equal(last('playback_state'), 0, 'the radio plays on, Gladys says paused');
    assert.equal((await set('playback_state', 1)).success, true);
    assert.equal(radio.state.mute, 0);
    assert.deepEqual([last('mute'), last('music_mute')], [0, 0], 'at once');
    assert.equal(last('playback_state'), 1);
  }
});

test('paused by a mute: unmuted on the radio, or by another station, it plays', async () => {
  const { set, last, radio, advance, gladys, device } = await setup();
  await set('pause', 1);
  radio.state.mute = 0; // the knob of the radio
  await advance(PACING.SETTLE);
  assert.equal(last('playback_state'), 1);
  await set('pause', 1);
  assert.equal(radio.state.mute, 1);
  const played = await gladys.fake.musicPlay(device, { id: 'preset:IR:2', type: 'radio' });
  assert.equal(played.success, true, played.error);
  assert.equal(radio.state.mute, 0, 'a preset is never played in silence');
  // A mute the user asked for is a mute, not a pause.
  await set('music_mute', 1);
  await advance(PACING.SETTLE);
  assert.equal(last('playback_state'), 1);
  assert.equal(last('mute'), 1);
  assert.equal(last('music_mute'), 1);
});

test('stop: checked, since a live source accepts it and plays on', async () => {
  const ignored = await setup();
  await ignored.set('playback_state', 2);
  assert.ok(ignored.fake.fsapi().includes('SET netRemote.play.control=0'));
  assert.equal(ignored.radio.state.mute, 1);
  assert.equal(ignored.last('playback_state'), 0);
  const real = await setup({ state: live({ ignoresStop: false }) });
  await real.set('playback_state', 2);
  assert.equal(real.radio.state.status, 6);
  assert.equal(real.radio.state.mute, 0);
  assert.equal(real.last('playback_state'), 2);
  await real.set('playback_state', 2); // stopped: a second stop would restart it
  assert.equal(real.radio.state.status, 6);
});

test('a track pauses for real; in standby, play turns the radio on', async () => {
  const { set, last, radio } = await setup({ state: spotify() });
  await set('playback_state', 0);
  assert.equal(radio.state.status, 3);
  assert.equal(radio.state.mute, 0);
  assert.equal(last('playback_state'), 0);
  await set('playback_state', 1);
  assert.equal(radio.state.status, 2);
  radio.state.power = 0;
  await set('playback_state', 1);
  assert.equal(radio.state.power, 1);
  assert.equal(last('playback_state'), 3, 'starting');
});

test('turned off from Gladys: the player is cleared at once', async () => {
  const { set, last } = await setup();
  await set('power', 0);
  assert.equal(last('playback_state'), 2);
  assert.deepEqual([last('title'), last('artist')], ['', '']);
});

test('an older firmware without play.caps: pause is tried, then mutes', async () => {
  const missing = ['netRemote.play.caps'];
  const { set, last, radio } = await setup({ state: live({ missing, caps: 0 }) });
  await set('playback_state', 0);
  assert.equal(radio.state.mute, 1);
  assert.equal(last('playback_state'), 0);
});

test('the volume in percent: converted, and confirmed even when it does not move', async () => {
  const { set, last, count, radio } = await setup();
  await set('music_volume', 50);
  assert.equal(radio.state.volume, 16);
  assert.equal(last('volume'), 16, 'the volume of the device list follows');
  assert.equal(last('music_volume'), 50);
  const before = count('music_volume');
  await set('music_volume', 51);
  assert.equal(count('music_volume'), before + 1, 'or the player says "no response"');
  assert.equal(last('music_volume'), 50);
  assert.deepEqual(
    [0, 1, 18.75, 100].map((p) => fromPercent(p, 32)),
    [0, 1, 6, 32],
  );
  assert.deepEqual(
    [0, 6, 32, 40].map((v) => toPercent(v, 32)),
    [0, 19, 100, 100],
  );
});

test('shuffle, repeat, seek, next: only where the source has them', async () => {
  const station = await setup();
  for (const [key, value] of [
    ['shuffle', 1],
    ['repeat', 1],
    ['position', 60],
    ['next', 1],
  ]) {
    const result = await station.set(key, value);
    assert.equal(result.success, false, key);
    assert.match(result.error, /Keukenradio cannot do this in Internetradio/);
  }
  const { set, last, radio } = await setup({ state: spotify({ caps: CAPS.SPOTIFY | 256 }) });
  await set('shuffle', 1);
  await set('repeat', 1);
  assert.deepEqual([radio.state.shuffle, radio.state.repeat], [1, 1]);
  // No "repeat one" on Spotify: the button goes back to off.
  await set('repeat', 2);
  assert.equal(radio.state.repeat, 0);
  assert.equal(last('repeat'), 0);
  await set('position', 60);
  assert.equal(radio.state.position, 60_000);
  assert.equal(last('position'), 60);
  assert.equal((await set('next', 1)).success, true);
});

// --- Its catalog ---------------------------------------------------------------------

test('the catalog: the presets of the source, then the sources; it works in standby', async () => {
  const { gladys, device, radio } = await setup({ state: live({ power: 0 }) });
  const browse = async (options) => {
    const { success, data, error } = await gladys.fake.musicBrowse(device, options);
    assert.equal(success, true, error);
    assert.deepEqual(validateMediaItems(data.items), []);
    return data;
  };
  const root = await browse();
  assert.equal(root.total, 7);
  assert.deepEqual(root.items[0], {
    id: 'preset:IR:1',
    type: 'radio',
    title: 'France Inter',
    subtitle: 'Internetradio · 1',
    browsable: false,
    playable: true,
  });
  assert.deepEqual(
    root.items.slice(5).map((i) => [i.id, i.title, i.browsable]),
    [
      ['menu:IR:', 'Internetradio', true],
      ['sources', 'Sources', true],
    ],
  );
  assert.equal(radio.state.power, 0, 'reading turns nothing on');
  const second = await browse({ offset: 4, limit: 1 });
  assert.deepEqual([second.items.map((i) => i.title), second.total], [['BBC Radio 3'], 7]);
  const sources = await browse({ parentId: 'sources' });
  assert.deepEqual(
    sources.items.map((i) => [i.id, i.browsable]),
    [
      ['mode:IR', true],
      ['mode:Spotify', false],
      ['mode:MP', false],
      ['mode:DAB', false],
      ['mode:FM', false],
      ['mode:Bluetooth', false],
      ['mode:AUXIN', false],
    ],
  );
  assert.equal((await browse({ parentId: 'mode:IR' })).total, 5);
  const unknown = await gladys.fake.musicBrowse(device, { parentId: 'nope' });
  assert.match(unknown.error, /Unknown media/);
});

test('search and play: a preset, a source, from standby', async () => {
  const { gladys, device, radio } = await setup({ state: live({ power: 0 }) });
  const search = async (query, type) =>
    (await gladys.fake.musicSearch(device, { query, type })).data.items.map((i) => i.id);
  assert.deepEqual(await search('radio'), ['preset:IR:3', 'preset:IR:5', 'mode:IR']);
  assert.deepEqual(await search('fip', 'album'), []);
  const play = (id) => gladys.fake.musicPlay(device, { id, type: 'radio' });
  assert.equal((await play('preset:IR:2')).success, true);
  assert.deepEqual([radio.state.power, radio.state.name], [1, 'FIP']);
  assert.equal((await play('preset:DAB:3')).success, true);
  assert.deepEqual([radio.state.mode, radio.state.name], [MODE_KEYS.DAB, 'VRT StuBru']);
  assert.equal((await play('mode:FM')).success, true);
  assert.equal(radio.state.mode, MODE_KEYS.FM);
  // DAB was read when its preset was played: it can be searched from FM now.
  assert.deepEqual(await search('klara'), ['preset:DAB:1']);
  assert.match((await play('preset:DAB:9')).error, /No preset "9"/);
  assert.match((await play('spotify:track:1')).error, /Unknown media/);
  assert.deepEqual(parseMediaId('preset:A:B:12'), { kind: 'preset', modeId: 'A:B', number: 12 });
});

// --- The menus of internet radio ------------------------------------------------------

async function setupMenus(state = {}) {
  const context = await setup({ state: live({ menu: menuTree(), ...state }) });
  const { gladys, device } = context;
  const browse = (parentId, options) =>
    gladys.fake.musicBrowse(device, { parentId, offset: 0, limit: 50, ...options });
  return {
    ...context,
    browse,
    open: async (parentId, options) => {
      const { success, data, error } = await browse(parentId, options);
      assert.equal(success, true, error);
      assert.deepEqual(validateMediaItems(data.items), []);
      return data;
    },
    search: async (query, options) =>
      (await gladys.fake.musicSearch(device, { query, ...options })).data.items,
    play: (id) => gladys.fake.musicPlay(device, { id, type: 'radio' }),
  };
}

const titles = (data) => data.items.map((i) => i.title);

test('the menus: folders, stations, a long list page by page; what plays goes on', async () => {
  const { open, radio, fake } = await setupMenus({ menuBusy: 3 });
  const root = await open('menu:IR:');
  assert.deepEqual(titles(root), ['Préférés', 'Locales France', 'Stations', 'Podcasts', 'Aide']);
  assert.deepEqual(root.items[1], {
    id: 'menu:IR:1~Locales France',
    type: 'folder',
    title: 'Locales France',
    subtitle: 'Internetradio',
    browsable: true,
    playable: false,
  });
  assert.deepEqual(await open(root.items[0].id), { items: [], total: 0 });
  assert.deepEqual(await open(root.items[4].id), { items: [], total: 0 }, 'texts are left out');
  assert.deepEqual(titles(await open(root.items[2].id)), ['Par pays'], 'the search entry too');

  const france = await open(root.items[1].id);
  const first = await open(france.items[0].id);
  assert.deepEqual([first.items.length, first.total], [50, 120], 'two answers of the radio');
  assert.deepEqual([first.items[49].title, first.items[49].playable], ['Station 49', true]);
  const last = await open(france.items[0].id, { offset: 100 });
  assert.deepEqual([last.items.length, last.items[0].title], [20, 'Station 100']);
  assert.deepEqual((await open(france.items[0].id, { offset: 120 })).items, []);
  assert.equal(radio.state.name, 'RMC');
  assert.ok(!fake.fsapi().some((c) => /SET .*(selectItem|sys\.|play\.)/.test(c)));
});

test('the menus: another source, standby, a folder that is gone say so', async () => {
  const { browse, radio } = await setupMenus();
  radio.state.mode = MODE_KEYS.DAB;
  assert.match((await browse('menu:IR:')).error, /Switch Keukenradio to Internetradio first/);
  assert.equal(radio.state.mode, MODE_KEYS.DAB, 'browsing never changes the source');
  radio.state.mode = MODE_KEYS.IR;
  radio.state.power = 0;
  assert.match((await browse('menu:IR:')).error, /Turn Keukenradio on first/);
  assert.equal(radio.state.power, 0);
  radio.state.power = 1;
  assert.match((await browse('menu:IR:1~Gone')).error, /Gone is no longer in the directory/);
  assert.match((await browse('menu:IR:x')).error, /Unknown media/);
  assert.match((await browse('menu:Nope:')).error, /Unknown media/);
});

test('search: the presets, then the directory; a result can be played or opened', async () => {
  const { search, open, play, radio, fake } = await setupMenus();
  const found = await search('fip');
  assert.deepEqual(
    found.map((i) => [i.id, i.type]),
    [
      ['preset:IR:2', 'radio'],
      ['menu:IR:2~Stations/1?fip/0~FIP', 'folder'],
      ['menu:IR:2~Stations/1?fip/1~FIP Jazz', 'radio'],
      ['menu:IR:2~Stations/1?fip/2~FIP Rock', 'radio'],
    ],
  );
  assert.equal((await search('fip', { type: 'radio' })).length, 3);
  assert.equal((await search('fip', { limit: 2 })).length, 2);
  assert.deepEqual(titles(await open(found[1].id)), ['FIP', 'Podcasts']);
  assert.equal((await play(found[3].id)).success, true);
  assert.equal(radio.state.name, 'FIP Rock');
  fake.reset();
  assert.deepEqual(await search('f'), await search('F'), 'one letter: the presets only');
  assert.ok(!fake.fsapi().some((c) => c.includes('navigate')));
});

test('the menus: a walk goes on from where the last one stopped', async () => {
  const { open, radio, fake, advance } = await setupMenus();
  const steps = () => fake.fsapi().filter((c) => c.includes('navigate')).length;
  const all = 'menu:IR:1~Locales France/0~Toutes les stations';
  await open(all);
  assert.equal(steps(), 2);
  fake.reset();
  await open(all, { offset: 50 });
  assert.equal(steps(), 0, 'the next page: already there');
  await open('menu:IR:1~Locales France');
  assert.equal(steps(), 1, 'one up');
  // Moved from elsewhere (UNDOK, the knob): seen by the depth, or too old to be believed.
  radio.state.navPath = [];
  radio.state.navDepth = 0;
  assert.equal((await open(all)).total, 120);
  await advance(MENU.PLACE_TTL);
  fake.reset();
  await open(all);
  assert.equal(steps(), 4, 'back to the root, then down');
  // Never above the root, even when a change of source left the count behind.
  radio.state.navPath = [];
  radio.state.navState = 0;
  await open('menu:IR:');
  assert.equal(radio.state.navDepth, 0);
});

test('search: too slow for Gladys, the presets found are shown, else it says so', async () => {
  const { gladys, device, radio, app } = await setupMenus();
  slowDown(app);
  const search = (query) => gladys.fake.musicSearch(device, { query });
  assert.deepEqual(
    (await search('fip')).data.items.map((i) => i.id),
    ['preset:IR:2'],
  );
  assert.match((await search('mouv')).error, /slow to search its directory/);
  await walksDone({ app, device });
  assert.equal(radio.state.searchTerm, 'mouv');
});

test('search: a query typed over is dropped, and one walk at a time', async () => {
  const { search, radio } = await setupMenus();
  const [a, b, c] = await Promise.all([search('jazz'), search('mou'), search('rock')]);
  assert.deepEqual(
    [a, b, c].map((r) => r.map((i) => i.title)),
    [['TSF Jazz'], [], ['FIP Rock']],
  );
  assert.equal(radio.state.searchTerm, 'rock');
});

test('search: a radio without a directory, or on another source, still finds the presets', async () => {
  const none = await setupMenus({ menu: null });
  assert.deepEqual(
    (await none.search('fip')).map((i) => i.id),
    ['preset:IR:2'],
  );
  assert.deepEqual(none.logs, []);
  const { search, radio, fake } = await setupMenus();
  await search('fip');
  radio.state.mode = MODE_KEYS.DAB;
  fake.reset();
  assert.deepEqual(
    (await search('fip')).map((i) => i.id),
    ['preset:IR:2'],
  );
  assert.ok(!fake.fsapi().some((c) => c.includes('navigate')));
});

test('a station kept in a scene: from standby, when it moved, when it is gone', async () => {
  const { play, radio } = await setupMenus({ power: 0, mode: MODE_KEYS.DAB });
  const id = (name) => `menu:IR:1~Locales France/0~Toutes les stations/7~${name}`;
  assert.equal((await play(id('Station 7'))).success, true);
  assert.deepEqual(
    [radio.state.power, radio.state.mode, radio.state.name],
    [1, MODE_KEYS.IR, 'Station 7'],
  );
  // Moved a little: found nearby. Moved far, or its folder is gone: searched.
  const all = radio.state.menu[1].items[0].items;
  all.unshift({ name: 'New', type: 1 }, { name: 'Newer', type: 1 });
  radio.state.name = '';
  assert.equal((await play(id('Station 7'))).success, true);
  assert.equal(radio.state.name, 'Station 7');
  radio.state.menu[1].name = 'Renamed';
  radio.state.name = '';
  assert.equal((await play(id('Station 7'))).success, true);
  assert.equal(radio.state.name, 'Station 7');
  assert.equal((await play(id('FIP'))).success, true, 'in the folder of its name');
  assert.equal(radio.state.name, 'FIP');
  assert.match((await play(id('Nowhere'))).error, /Nowhere is no longer in the directory/);
  assert.match((await play('menu:IR:')).error, /Unknown media/);
});

/** From now on, every command of the player takes longer than Gladys waits. */
function slowDown(app) {
  app.timers = { ...app.timers, setTimeout: (job) => (job(), 1), clearTimeout: () => {} };
}
/** The walks left running end by themselves. */
const walksDone = async ({ app, device }) => {
  await app.inMenus(app.stateOf(device), async () => {});
  await new Promise((resolve) => setImmediate(resolve));
};
const deep = (name) => `menu:IR:1~Locales France/0~Toutes les stations/7~${name}`;

test('a station slow to start: no error, it is loading, then it plays', async () => {
  const context = await setupMenus({ power: 0, mute: 1 });
  const { play, radio, last, advance, app, logs } = context;
  slowDown(app);
  assert.equal((await play(deep('Station 7'))).success, true);
  assert.equal(last('playback_state'), 3);
  assert.notEqual(radio.state.name, 'Station 7', 'answered before it plays');
  await walksDone(context);
  assert.equal(radio.state.name, 'Station 7');
  await advance(PACING.SETTLE);
  assert.deepEqual([last('playback_state'), last('title')], [1, 'Station 7']);
  assert.deepEqual(logs, []);
});

test('a slow start that fails: logged, and the player says what really plays', async () => {
  const context = await setupMenus();
  const { play, last, advance, app, logs } = context;
  slowDown(app);
  assert.equal((await play(deep('Nowhere'))).success, true);
  assert.equal(last('playback_state'), 3);
  await walksDone(context);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /Keukenradio: slow start failed: Nowhere is no longer in the directory/);
  await advance(PACING.SETTLE);
  assert.deepEqual([last('playback_state'), last('title')], [1, 'RMC']);
});

test('a slow start gives way to what is asked next, but not to the volume', async () => {
  for (const [next, expected] of [
    [({ play }) => play('preset:IR:2'), { name: 'FIP', power: 1, mute: 0 }],
    [({ set }) => set('power', 0), { name: 'RMC', power: 0, mute: 0 }],
    [({ set }) => set('playback_state', 0), { name: 'RMC', power: 1, mute: 1 }],
    [({ set }) => set('music_volume', 50), { name: 'Station 7', power: 1, mute: 0 }],
  ]) {
    const context = await setupMenus();
    const { play, radio, app, fake, logs } = context;
    slowDown(app);
    await play(deep('Station 7'));
    assert.equal(radio.state.name, 'RMC', 'still walking');
    assert.equal((await next(context)).success, true);
    await walksDone(context);
    const { name, power, mute } = radio.state;
    assert.deepEqual({ name, power, mute }, expected);
    const selected = fake.fsapi().some((c) => c.startsWith('SET netRemote.nav.action.selectItem'));
    assert.equal(selected, expected.name === 'Station 7');
    assert.deepEqual(logs, []);
  }
});

test('the ids of the menus: the separators in a name survive', async () => {
  const path = [
    { key: 1, name: 'A/B: 100%' },
    { key: 2, query: 'où ~ ?' },
    { key: 3, name: '~ Hit A Jam ~' },
  ];
  assert.deepEqual(parseMediaId(menuId('IR', path)), { kind: 'menu', modeId: 'IR', path });
  assert.deepEqual(parseMediaId('menu:IR:'), { kind: 'menu', modeId: 'IR', path: [] });
  assert.equal(parseMediaId('menu:IR:1~%'), undefined);
  const { open, play, radio } = await setupMenus();
  const { items } = await open('menu:IR:1~Locales France');
  assert.equal((await play(items[1].id)).success, true);
  assert.equal(radio.state.name, 'Radio 100% / Hits: ~live?');
});

// --- The artwork ---------------------------------------------------------------------

/**
 * Serve images outside the radios ({ location } for a redirect); everything else
 * goes to the fake radio. `local`: the names that resolve to the local network.
 */
function serveImages(images, { local = [] } = {}) {
  const asked = [];
  const radios = setFetch(async (url, init) => {
    if (!(url in images)) {
      return radios(url, init);
    }
    asked.push(url);
    const { location } = images[url];
    return location
      ? new Response(null, { status: 302, headers: { location } })
      : new Response(images[url], { status: 200 });
  });
  const previous = setLookup(async (host) => [
    { address: local.includes(host) ? '192.168.1.1' : '93.184.215.14' },
  ]);
  restore.unshift(() => {
    setLookup(previous);
    setFetch(radios);
  });
  return asked;
}

test('artwork: nothing from the internet unless the user said so', async () => {
  const { last, gladys } = await setup();
  const asked = serveImages({ [LOGO]: PNG });
  assert.equal(last('artwork'), '');
  const refused = await gladys.fake.musicGetArtwork(gladys.artworkKey(LOGO));
  assert.equal(refused.success, false);
  assert.deepEqual(asked, []);
});

test('artwork: with the option, the logo is read once asked for', async () => {
  const { last, gladys } = await setup({ config: { internet_artwork: true } });
  const asked = serveImages({ [LOGO]: PNG });
  assert.equal(last('artwork'), gladys.artworkKey(LOGO));
  assert.deepEqual(asked, [], 'only when Gladys asks');
  const image = await gladys.fake.musicGetArtwork(last('artwork'));
  assert.equal(image.data.image, PNG.toString('base64'));
  assert.deepEqual(asked, [LOGO]);
});

test('artwork: an image the radio serves needs no option', async () => {
  const own = `http://${HOST}:8080/cover.png`;
  const { last, gladys } = await setup({ state: live({ graphic: own }) });
  serveImages({ [own]: PNG });
  assert.equal((await gladys.fake.musicGetArtwork(last('artwork'))).success, true);
});

test('artwork: never another device of the network, never anything but an image', async () => {
  const origin = (url) => artworkOrigin(url, [HOST]);
  assert.equal(origin(`http://${HOST}/logo.png`), 'radio');
  assert.equal(origin(LOGO), 'internet');
  for (const url of [
    'http://192.168.1.1/reboot',
    'http://127.0.0.1/x.png',
    'http://[::1]/x.png',
    'http://[::ffff:192.168.1.1]/x.png',
    'http://2130706433/x.png', // 127.0.0.1
    'http://nas/x.png',
    'http://box.lan/x.png',
    'http://user:pass@example.com/x.png',
    'file:///etc/passwd',
    'not a url',
  ]) {
    assert.equal(origin(url), undefined, url);
  }
  assert.deepEqual(
    ['8.8.8.8', '10.1.2.3', '172.20.0.1', '169.254.1.1', '2606:4700::1111', 'fd00::1', 'x'].map(
      isPublicAddress,
    ),
    [true, false, false, false, true, false, false],
  );
  // A public name pointing to the local network.
  serveImages({ [LOGO]: PNG }, { local: ['assets.example.com'] });
  await assert.rejects(getImage(LOGO), /local address refused/);
  restore.shift()();
  serveImages({ [LOGO]: '<html></html>' });
  await assert.rejects(getImage(LOGO), /not a PNG, JPEG or WebP/);
  restore.shift()();
  serveImages({ [LOGO]: Buffer.concat([PNG, Buffer.alloc(301 * 1024)]) });
  await assert.rejects(getImage(LOGO), /over 300 KB/);
});

test('artwork: a logo that moved is followed, three times at most', async () => {
  const secure = LOGO.replace('http:', 'https:');
  const cdn = 'https://cdn.example.net/789204.png';
  const moved = {
    [LOGO]: { location: secure },
    [secure]: { location: '/logos/789204.png' },
    'https://assets.example.com/logos/789204.png': { location: cdn },
    [cdn]: PNG,
  };
  const { last, gladys } = await setup({ config: { internet_artwork: true } });
  const asked = serveImages(moved);
  const image = await gladys.fake.musicGetArtwork(last('artwork'));
  assert.equal(image.data?.image, PNG.toString('base64'), image.error);
  assert.deepEqual(asked, Object.keys(moved));
  restore.shift()();
  const last4 = 'https://cdn.example.net/new.png';
  const tooFar = serveImages({ ...moved, [cdn]: { location: last4 }, [last4]: PNG });
  await assert.rejects(getImage(LOGO), /redirect refused/);
  assert.ok(!tooFar.includes(last4));
});

test('artwork: a redirect never leads to the local network, nor an error to an address', async () => {
  const inside = 'http://intranet.example.com/x.png'; // a public name of a local address
  for (const location of [
    'http://192.168.1.1/reboot',
    `http://${HOST}/fsapi/SET/netRemote.sys.power?pin=1234&value=0`,
    'http://[::1]/x.png',
    'http://nas/x.png',
    'http://user:pass@example.com/x.png',
    'file:///etc/passwd',
    'http://[/x.png',
    inside,
  ]) {
    const asked = serveImages(
      { [LOGO]: { location }, [location]: PNG },
      { local: ['intranet.example.com'] },
    );
    await assert.rejects(getImage(LOGO), (err) => {
      assert.match(err.message, /^(local address refused|redirect to an invalid address)$/);
      return true;
    });
    assert.deepEqual(asked, [LOGO], location);
    restore.shift()();
  }
  // The radio serves its images itself: it has no reason to send Gladys elsewhere.
  const own = `http://${HOST}:8080/cover.png`;
  const { last, gladys } = await setup({ state: live({ graphic: own }) });
  const asked = serveImages({ [own]: { location: LOGO }, [LOGO]: PNG });
  const { success, error } = await gladys.fake.musicGetArtwork(last('artwork'));
  assert.deepEqual([success, error], [false, 'HTTP 302 redirect refused']);
  assert.deepEqual(asked, [own]);
});
