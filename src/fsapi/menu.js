// -----------------------------------------------------------------------------
// The menus of a radio (its directory of stations), read through FSAPI.
//
// A menu is not an address but a place the radio stands in: to read a folder,
// walk to it. So a place is a path from the root, a list of steps: { key, name }
// enters a folder, { key, query } runs a search. The keys move when the
// directory changes, hence the names: an entry that moved a little is still
// found.
//
// Measured on a Pure Evoke C-F6:
//   - a request takes 20 ms, or stalls now and then: the walk goes on from
//     where it stopped rather than from the root, to send as few as possible;
//   - after a step the radio still shows the old menu for a while, "ready"
//     included: the depth tells when it moved (a search takes 0.5 s or more);
//   - "up" at the root is accepted and breaks the count (depth 255);
//   - an answer holds 35 entries at most, "all the stations" of France 3835.
// -----------------------------------------------------------------------------

import { MENU } from '../constants.js';
import { FsapiError } from './client.js';
import { fold, menuEntriesOf } from './model.js';
import { MENU_TYPE, NAV_PARENT, NODES, STATUS } from './nodes.js';

const sameStep = (a, b) => a?.key === b.key && a.name === b.name && a.query === b.query;

export class RadioMenu {
  /**
   * `place` remembers between two walks where the radio was left: { path, at }.
   * `abandoned` says that nobody waits for this walk any more.
   */
  constructor(client, place = {}, abandoned = () => false) {
    this.client = client;
    this.place = place;
    this.abandoned = abandoned;
  }

  /** Wait for the menu to be ready (nav.status is 0 meanwhile), at a depth if given. */
  async settle(depth) {
    for (let tries = 0; tries < MENU.TRIES; tries += 1) {
      const here = depth === undefined ? null : await this.client.tryGet(NODES.NAV_DEPTH);
      if ((here === null || here === depth) && (await this.client.tryGet(NODES.NAV_STATUS)) !== 0) {
        return;
      }
      await this.client.sleep(MENU.POLL);
    }
    throw new FsapiError('status', 'menu: still loading', STATUS.TIMEOUT);
  }

  /** One level down (into `step`) or up (NAV_PARENT). */
  async enter(key, step) {
    if (this.abandoned()) {
      throw new FsapiError('status', 'menu: walk abandoned', STATUS.TIMEOUT);
    }
    const { path } = this.place;
    const next = key === NAV_PARENT ? path.slice(0, -1) : [...path, step];
    this.place.path = undefined; // lost, until the radio is there
    await this.client.set(NODES.NAVIGATE, key, { checked: true });
    await this.settle(next.length);
    this.place.path = next;
    this.place.at = this.client.now();
  }

  /** Where the radio stands: where it was left, else only how deep it is. */
  async locate() {
    const wasOff = await this.client.enableNavigation();
    await this.settle();
    const depth = (await this.client.tryGet(NODES.NAV_DEPTH)) ?? 0;
    const { path, at } = this.place;
    const recent = this.client.now() - at < MENU.PLACE_TTL;
    if (wasOff || !recent || path?.length !== depth) {
      // UNDOK or the knob moved it. Above the root there is nothing to go up from.
      this.place.path = depth <= MENU.MAX_DEPTH ? Array(depth).fill(null) : [];
    }
  }

  /** Entries of the folder the radio stands in, from `offset`. */
  async read(offset = 0, count = MENU.PAGE) {
    for (let tries = 1; ; tries += 1) {
      let entries;
      try {
        entries = menuEntriesOf(
          await this.client.list(NODES.NAV_LIST, { start: offset - 1, count }),
        );
      } catch (err) {
        if (err.status === STATUS.FAIL) {
          return []; // an empty folder, or past the end
        }
        if (err.status !== STATUS.NODE_BLOCKED || tries >= MENU.BLOCKED_TRIES) {
          throw err;
        }
      }
      if (entries && !entries.some((entry) => entry.type === MENU_TYPE.LOADING)) {
        return entries;
      }
      if (tries >= MENU.TRIES) {
        throw new FsapiError('status', 'menu: still loading', STATUS.TIMEOUT);
      }
      await this.client.sleep(MENU.POLL);
    }
  }

  /** The size of the folder the radio stands in, null when unknown. */
  count() {
    return this.client.tryGet(NODES.NAV_COUNT);
  }

  /** The entry of a step in the current folder, by its key, else by its name nearby. */
  async find(step) {
    const entries = await this.read(Math.max(0, step.key - MENU.PAGE / 2));
    const same =
      step.query === undefined
        ? entries.filter((entry) => entry.name === step.name)
        : entries.filter((entry) => entry.type === MENU_TYPE.SEARCH);
    const distance = (entry) => Math.abs(entry.key - step.key);
    return same.sort((a, b) => distance(a) - distance(b))[0];
  }

  /** Walk to a folder -> false when it is no longer there. */
  async open(path) {
    await this.locate();
    const here = this.place.path;
    let common = 0;
    while (common < path.length && sameStep(here[common], path[common])) {
      common += 1;
    }
    for (let up = here.length - common; up > 0; up -= 1) {
      await this.enter(NAV_PARENT);
    }
    for (const step of path.slice(common)) {
      const entry = await this.find(step);
      if (!entry) {
        return false;
      }
      if (step.query !== undefined) {
        await this.client.set(NODES.SEARCH_TERM, step.query);
      }
      await this.enter(entry.key, step);
    }
    return true;
  }

  /**
   * Where the search of the radio is: a path whose last step has an empty
   * query, or null. The names depend on the language of the radio, so the first
   * search entry is taken, at the root or one level down ("Stations", before
   * "Podcasts").
   */
  async findSearch() {
    await this.open([]);
    const isSearch = (entry) => entry.type === MENU_TYPE.SEARCH;
    const entries = await this.read();
    const here = entries.find(isSearch);
    if (here) {
      return [{ key: here.key, query: '' }];
    }
    for (const folder of entries.filter((entry) => entry.type === MENU_TYPE.FOLDER)) {
      const step = { key: folder.key, name: folder.name };
      await this.enter(folder.key, step);
      const search = (await this.read()).find(isSearch);
      if (search) {
        return [step, { key: search.key, query: '' }];
      }
      await this.enter(NAV_PARENT);
    }
    return null;
  }

  /** A station by its exact name, through the search; it may be in a folder of its name. */
  async searchStation(searchPath, name) {
    if (!(await this.open(searchFor(searchPath, name)))) {
      return undefined;
    }
    const named = (type) => (entry) => entry.type === type && fold(entry.name) === fold(name);
    const entries = await this.read();
    const station = entries.find(named(MENU_TYPE.STATION));
    const folder = entries.find(named(MENU_TYPE.FOLDER));
    if (station || !folder) {
      return station;
    }
    await this.enter(folder.key, { key: folder.key, name: folder.name });
    return (await this.read()).find(named(MENU_TYPE.STATION));
  }
}

/** The path of a search -> the path of its results for a query. */
export const searchFor = (searchPath, query) => [
  ...searchPath.slice(0, -1),
  { key: searchPath.at(-1).key, query },
];
