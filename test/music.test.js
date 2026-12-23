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
import { PACING } from '../src/constants.js';
import { buildRadioDevice } from '../src/devices.js';
import { getImage, setFetch, setLookup } from '../src/http.js';
import { fromPercent, nowPlayingOf, parseMediaId, toPercent } from '../src/music.js';
import { MODE_KEYS, createRadio, installRadios, radioState } from './helpers/fakeRadio.js';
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
  assert.equal(root.total, 6);
  assert.deepEqual(root.items[0], {
    id: 'preset:IR:1',
    type: 'radio',
    title: 'France Inter',
    subtitle: 'Internetradio · 1',
    browsable: false,
    playable: true,
  });
  assert.deepEqual([root.items[5].id, root.items[5].browsable], ['sources', true]);
  assert.equal(radio.state.power, 0, 'reading turns nothing on');
  const second = await browse({ offset: 4, limit: 1 });
  assert.deepEqual([second.items.map((i) => i.title), second.total], [['BBC Radio 3'], 6]);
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

// --- The artwork ---------------------------------------------------------------------

/** Serve images outside the radios; everything else goes to the fake radio. */
function serveImages(images, addresses = [{ address: '93.184.215.14' }]) {
  const asked = [];
  const radios = setFetch(async (url, init) => {
    if (!(url in images)) {
      return radios(url, init);
    }
    asked.push(url);
    return new Response(images[url], { status: 200 });
  });
  const previous = setLookup(async () => addresses);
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
  serveImages({ [LOGO]: PNG }, [{ address: '192.168.1.1' }]);
  await assert.rejects(getImage(LOGO), /local address refused/);
  restore.shift()();
  serveImages({ [LOGO]: '<html></html>' });
  await assert.rejects(getImage(LOGO), /not a PNG, JPEG or WebP/);
  restore.shift()();
  serveImages({ [LOGO]: Buffer.concat([PNG, Buffer.alloc(301 * 1024)]) });
  await assert.rejects(getImage(LOGO), /over 300 KB/);
});
