// -----------------------------------------------------------------------------
// The radio as a Gladys music player (Gladys 5.3+): what it plays, for
// `publishNowPlaying`, and its catalog - the presets and the sources. Pure.
//
// The ids of the catalog are stored in user scenes ("play music on a
// speaker"), so they are forever:
//   preset:<mode id>:<number>   a preset, by the number the radio shows
//   mode:<mode id>              a source
// -----------------------------------------------------------------------------

import {
  MUSIC_MEDIA_TYPES,
  MUSIC_PLAYBACK_STATE,
  MUSIC_REPEAT_MODE,
} from '@gladysassistant/integration-sdk';
import { fold } from './fsapi/model.js';
import { PLAY_STATUS } from './fsapi/nodes.js';

/** The folder holding the sources of a radio. */
export const SOURCES_FOLDER = 'sources';

// --- What the radio plays -----------------------------------------------------------

/** The volume of the radio (0-32...) -> the 0-100 scale of the music player. */
export const toPercent = (volume, max) =>
  Math.max(0, Math.min(100, Math.round((volume / max) * 100)));

/** 0-100 -> the scale of the radio; only 0 is silent. */
export function fromPercent(percent, max) {
  const wanted = Math.max(0, Math.min(100, Number(percent) || 0));
  return wanted === 0 ? 0 : Math.max(1, Math.round((wanted / 100) * max));
}

/**
 * The MUSIC_PLAYBACK_STATE of a reading. `softPaused`: a live source has no
 * pause, Gladys muted it instead (see FrontierApp.silence).
 */
export function playbackState(reading, softPaused = false) {
  if (!reading?.online || !reading.power) {
    return MUSIC_PLAYBACK_STATE.IDLE;
  }
  if (softPaused) {
    return MUSIC_PLAYBACK_STATE.PAUSED;
  }
  switch (reading.status) {
    case PLAY_STATUS.PLAYING:
      return MUSIC_PLAYBACK_STATE.PLAYING;
    case PLAY_STATUS.PAUSED:
      return MUSIC_PLAYBACK_STATE.PAUSED;
    case PLAY_STATUS.BUFFERING:
    case PLAY_STATUS.REBUFFERING:
      return MUSIC_PLAYBACK_STATE.BUFFERING;
    default:
      return MUSIC_PLAYBACK_STATE.IDLE;
  }
}

/**
 * A reading -> the snapshot `publishNowPlaying` takes. On a station the title
 * is the station and the second line what it broadcasts; a live source has no
 * duration, and Gladys shows it as "live". `artworkUrl` is null when there is
 * no image the configuration lets us show.
 */
export function nowPlayingOf(reading, { volumeMax, softPaused = false, artworkUrl = null }) {
  const playback_state = playbackState(reading, softPaused);
  if (!reading?.online || !reading.power) {
    // Cleared explicitly: an absent key means "unchanged".
    return {
      playback_state,
      title: '',
      artist: '',
      album: '',
      artwork_url: null,
      duration: 0,
      position: 0,
    };
  }
  const duration = reading.duration ?? 0;
  const snapshot = {
    playback_state,
    title: reading.name || reading.mode?.label || '',
    artist: reading.artist || reading.text,
    album: reading.album,
    artwork_url: artworkUrl,
    duration,
    shuffle: Boolean(reading.shuffle),
    repeat: reading.repeat ?? MUSIC_REPEAT_MODE.OFF,
  };
  if (duration > 0 && reading.position !== null) {
    snapshot.position = Math.min(reading.position, duration);
  }
  if (reading.volume !== null) {
    snapshot.volume = toPercent(reading.volume, volumeMax);
  }
  if (reading.mute !== null) {
    snapshot.mute = reading.mute;
  }
  return snapshot;
}

// --- The catalog --------------------------------------------------------------------

export const presetId = (modeId, number) => `preset:${modeId}:${number}`;
export const modeItemId = (modeId) => `mode:${modeId}`;

/** An id of the catalog -> { kind: 'preset', modeId, number } | { kind: 'mode', modeId } | undefined. */
export function parseMediaId(id) {
  const text = String(id ?? '');
  const preset = /^preset:(.+):(\d{1,3})$/.exec(text);
  if (preset) {
    return { kind: 'preset', modeId: preset[1], number: Number(preset[2]) };
  }
  const mode = /^mode:(.+)$/.exec(text);
  return mode ? { kind: 'mode', modeId: mode[1] } : undefined;
}

/** The presets of a mode as MediaItems. */
export const presetItems = (mode, presets) =>
  presets.map((preset) => ({
    id: presetId(mode.id, preset.number),
    type: MUSIC_MEDIA_TYPES.RADIO,
    title: preset.name,
    subtitle: `${mode.label} · ${preset.number}`,
    browsable: false,
    playable: true,
  }));

/** The sources as MediaItems; one whose presets are known opens on them. */
export const modeItems = (modes, hasPresets = () => false) =>
  modes
    .filter((mode) => mode.selectable)
    .map((mode) => ({
      id: modeItemId(mode.id),
      type: MUSIC_MEDIA_TYPES.RADIO,
      title: mode.label,
      browsable: hasPresets(mode),
      playable: true,
    }));

/** The folder of the sources ("Sources" in English and in French). */
export const sourcesFolder = () => ({
  id: SOURCES_FOLDER,
  type: MUSIC_MEDIA_TYPES.FOLDER,
  title: 'Sources',
  browsable: true,
  playable: false,
});

/** A page of a list, with the size of the whole list. */
export const page = (items, { offset = 0, limit = 50 } = {}) => ({
  items: items.slice(offset, offset + limit),
  total: items.length,
});

/** The items whose title holds the query (no case, no accent), the best first. */
export function searchItems(items, { query, type = null, limit = 20 }) {
  const wanted = fold(query);
  if (!wanted) {
    return [];
  }
  const rank = (item) => {
    const title = fold(item.title);
    return title.startsWith(wanted) ? 0 : title.includes(wanted) ? 1 : 2;
  };
  return items
    .filter((item) => (type === null || item.type === type) && rank(item) < 2)
    .sort((a, b) => rank(a) - rank(b))
    .slice(0, limit);
}
