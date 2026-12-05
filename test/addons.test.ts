// Several addons side by side: plain-tag single-folder addons next to Spoken, each
// confined to its own folders, plus the settings carried over from spoken-updater.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeZip, serve, sha256, snapshot, tmpDir, toc, writeTree } from './helpers.ts';
import { update } from '../src/commands/update.ts';
import { makePlan } from '../src/engine/plan.ts';
import { saveConfig, loadConfig, DEFAULT_CONFIG } from '../src/config/config.ts';
import { loadState, stateKey } from '../src/config/state.ts';
import { migrateLegacy, appDirs } from '../src/config/paths.ts';
import { workDirFor, legacyWorkDirsFor } from '../src/disk/swap.ts';
import { legacyInstanceRunning } from '../src/disk/lock.ts';
import type { Config } from '../src/config/config.ts';
import type { Source } from '../src/sources/source.ts';

type Upstream = { version: string; tag: string; asset: string; files: Record<string, string> };

/** Fake upstream: plain-tag addons keyed by item id. */
async function world(table: Record<string, Upstream>, config: Partial<Config> = {}) {
  const home = tmpDir();
  const addons = path.join(home, 'wow', '_classic_beta_', 'Interface', 'AddOns');
  writeTree(addons, { 'Details/Details.toc': toc('1.0.0'), 'Details/Details.lua': 'keep me', 'Spoken/Spoken.toc': toc('3.1.0'), 'Spoken/Core.lua': 'mine' });
  const configDir = path.join(home, 'config');
  saveConfig(configDir, { ...DEFAULT_CONFIG, addons_path: addons, ...config });
  const files: Record<string, Buffer> = {};
  for (const [id, u] of Object.entries(table)) files[`/${id}.zip`] = makeZip(u.files);
  const srv = await serve(files);
  const source: Source = {
    name: 'Fake',
    async latest(item) {
      const u = table[item.id];
      if (!u) return null;
      const body = files[`/${item.id}.zip`];
      return { version: u.version, tag: u.tag, source: 'Fake', asset: { name: u.asset, url: `${srv.url}/${item.id}.zip`, size: body.length, sha256: sha256(body) } };
    },
  };
  const deps = { source, configDir, cacheDir: path.join(home, 'cache'), runningWow: () => [], tty: false };
  return { home, addons, configDir, srv, deps };
}

const NODESIGHT = { version: '1.4.1', tag: 'v1.4.1', asset: 'NodeSight-1.4.1.zip', files: { 'NodeSight/NodeSight.toc': toc('1.4.1'), 'NodeSight/NodeSight.lua': 'ns' } };
const DIALOGUE = {
  version: '1.0.5-f', tag: 'v1.0.5-f', asset: 'DialogueUI-1.0.5-f.zip',
  // Upstream's .toc says 1.0.5 for the -f rebuild.
  files: { 'DialogueUI/DialogueUI.toc': toc('1.0.5', '120100, 16001'), 'DialogueUI/Code.lua': 'dui', 'DialogueUI/.vscode/settings.json': '{}' },
};

test('plain-tag addons install next to Spoken without touching it, then settle', async () => {
  const w = await world({ nodesight: NODESIGHT, dialogueui: DIALOGUE }, { selected: ['nodesight', 'dialogueui'] });
  try {
    assert.equal(await update({ yes: true }, w.deps), 0);
    assert.deepEqual(fs.readdirSync(w.addons).sort(), ['Details', 'DialogueUI', 'NodeSight', 'Spoken']);
    assert.equal(fs.readFileSync(path.join(w.addons, 'Spoken/Core.lua'), 'utf8'), 'mine', 'Spoken is not selected, so it is left alone');
    assert.equal(fs.readFileSync(path.join(w.addons, 'Details/Details.lua'), 'utf8'), 'keep me');

    // .toc says 1.0.5 for tag v1.0.5-f: that must read as current, not outdated forever.
    const requests = w.srv.stats.requests;
    const before = snapshot(w.home);
    assert.equal(await update({ yes: true }, w.deps), 0);
    assert.equal(w.srv.stats.requests, requests, 'no downloads');
    assert.deepEqual(snapshot(w.home), before, 'nothing changed');
  } finally {
    await w.srv.close();
  }
});

test('unselected addons are not planned, and --only can still name them', async () => {
  const w = await world({ nodesight: NODESIGHT, dialogueui: DIALOGUE }, { selected: ['nodesight'] });
  try {
    assert.deepEqual((await makePlan({}, w.deps)).plans.map((p) => p.item.id), ['nodesight']);
    assert.deepEqual((await makePlan({ only: ['dialogueui'] }, w.deps)).plans.map((p) => p.item.id), ['dialogueui']);
    assert.equal(await update({ yes: true, only: ['dialogueui'] }, w.deps), 0);
    assert.ok(fs.existsSync(path.join(w.addons, 'DialogueUI/DialogueUI.toc')));
    assert.ok(!fs.existsSync(path.join(w.addons, 'NodeSight')), 'only what was named');
  } finally {
    await w.srv.close();
  }
});

test('a hand-installed copy is adopted when current, updated when not', async () => {
  const w = await world({ nodesight: NODESIGHT }, { selected: ['nodesight'] });
  try {
    writeTree(w.addons, { 'nodesight/NodeSight.toc': toc('1.4.1'), 'nodesight/NodeSight.lua': 'ns' }); // folder case differs
    assert.deepEqual((await makePlan({}, w.deps)).plans.map((p) => p.status), ['current']);
    writeTree(w.addons, { 'nodesight/NodeSight.toc': toc('1.3.0') });
    assert.deepEqual((await makePlan({}, w.deps)).plans.map((p) => p.status), ['outdated']);
  } finally {
    await w.srv.close();
  }
});

test('an addon only installs folders it owns', async () => {
  const sneaky = { ...NODESIGHT, files: { ...NODESIGHT.files, 'Details/Details.toc': toc('9.9.9'), 'Details/Details.lua': 'overwritten', 'Other/Other.toc': toc('1.0.0') } };
  const w = await world({ nodesight: sneaky }, { selected: ['nodesight'] });
  try {
    assert.equal(await update({ yes: true }, w.deps), 0);
    assert.deepEqual(fs.readdirSync(w.addons).sort(), ['Details', 'NodeSight', 'Spoken']);
    assert.equal(fs.readFileSync(path.join(w.addons, 'Details/Details.lua'), 'utf8'), 'keep me');
    assert.deepEqual(Object.keys(loadState(w.configDir).installs[stateKey(w.addons)].nodesight.folders), ['NodeSight']);
  } finally {
    await w.srv.close();
  }
});

for (const [i, oldName] of [[0, '.wow-forever-essentals-updater'], [1, '.spoken-updater']] as const) {
  test(`an install interrupted under the old tool name ${oldName} is recovered`, async () => {
    const w = await world({ nodesight: NODESIGHT }, { selected: ['nodesight'] });
    try {
      const legacy = legacyWorkDirsFor(w.addons)[i];
      assert.equal(path.basename(legacy), oldName);
      assert.notEqual(legacy, workDirFor(w.addons));
      const bak = path.join(legacy, 'bak-1');
      writeTree(legacy, { 'bak-1/Old/Old.toc': toc('1.0.0') });
      fs.writeFileSync(path.join(legacy, 'journal.json'), JSON.stringify({ bakDir: bak, moves: [], committed: true }));
      assert.equal(await update({ yes: true }, w.deps), 0);
      assert.ok(!fs.existsSync(legacy), 'old work dir cleaned up');
      assert.ok(fs.existsSync(path.join(w.addons, 'NodeSight')));
    } finally {
      await w.srv.close();
    }
  });
}

test('settings are carried over from the misspelled essentals folder, which wins over spoken-updater', () => {
  const home = tmpDir();
  const env: NodeJS.ProcessEnv = process.platform === 'win32' ? { APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local') } : { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_CACHE_HOME: path.join(home, 'cache') };
  const misspelled = appDirs(env, 'wow-forever-essentals-updater').config;
  const spoken = appDirs(env, 'spoken-updater').config;
  const newDir = appDirs(env).config;
  assert.equal(path.basename(newDir), 'wow-forever-essentials-updater');
  assert.notEqual(misspelled, newDir);
  writeTree(spoken, { 'config.json': JSON.stringify({ language: 'frFR' }) });
  writeTree(misspelled, { 'config.json': JSON.stringify({ language: 'deDE' }), 'state.json': '{"schema":1,"installs":{}}' });

  assert.equal(migrateLegacy(newDir, env), true);
  assert.equal(loadConfig(newDir).language, 'deDE', 'the newest old name wins');
  assert.ok(fs.existsSync(path.join(newDir, 'state.json')));
  assert.ok(fs.existsSync(path.join(misspelled, 'config.json')), 'copied, not moved: the old exe keeps working');
  assert.equal(migrateLegacy(newDir, env), false, 'only once');
});

test('a copy running under the misspelled name blocks the legacy recovery, one that is gone does not', () => {
  const home = tmpDir();
  const env: NodeJS.ProcessEnv = process.platform === 'win32' ? { APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local') } : { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_CACHE_HOME: path.join(home, 'cache') };
  const dir = appDirs(env, 'wow-forever-essentals-updater').config;
  assert.equal(legacyInstanceRunning(env), false);
  writeTree(dir, { 'wow-forever-essentals-updater.lock': String(process.ppid) });
  assert.equal(legacyInstanceRunning(env), true);
  writeTree(dir, { 'wow-forever-essentals-updater.lock': '999999' });
  assert.equal(legacyInstanceRunning(env), false);
});

test('settings are carried over from spoken-updater once, and never overwritten', () => {
  const home = tmpDir();
  const env: NodeJS.ProcessEnv = process.platform === 'win32' ? { APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local') } : { XDG_CONFIG_HOME: path.join(home, 'cfg'), XDG_CACHE_HOME: path.join(home, 'cache') };
  const oldDir = appDirs(env, 'spoken-updater').config;
  const newDir = appDirs(env).config;
  assert.notEqual(oldDir, newDir);
  writeTree(oldDir, { 'config.json': JSON.stringify({ language: 'frFR', addons_path: 'X' }), 'state.json': '{"schema":1,"installs":{}}' });

  assert.equal(migrateLegacy(newDir, env), true);
  assert.equal(loadConfig(newDir).language, 'frFR');
  assert.deepEqual(loadConfig(newDir).selected, DEFAULT_CONFIG.selected, 'old configs gain every addon');
  assert.ok(fs.existsSync(path.join(oldDir, 'config.json')), 'copied, not moved');

  saveConfig(newDir, { ...loadConfig(newDir), language: 'deDE' });
  assert.equal(migrateLegacy(newDir, env), false);
  assert.equal(loadConfig(newDir).language, 'deDE');
  assert.equal(migrateLegacy(path.join(home, 'elsewhere'), { ...env, WFE_UPDATER_HOME: path.join(home, 'elsewhere') }), false, 'an explicit home is not legacy');
});

test('config selection keeps ids it does not know and never shares the default array', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ selected: ['nodesight', 'gone'] }));
  assert.deepEqual(loadConfig(dir).selected, ['nodesight', 'gone'], 'ids are kept: custom addons come from addons.json');
  const a = loadConfig(tmpDir());
  a.selected.pop();
  assert.equal(loadConfig(tmpDir()).selected.length, DEFAULT_CONFIG.selected.length);
});
