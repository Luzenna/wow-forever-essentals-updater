import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { selfUpdate, selfAssetName, swapExecutable, trySelfUpdate, newerSelfVersion, menuSelfUpdate, RELAUNCHED, SELF_REPO } from '../src/selfupdate.ts';
import type { spawnSync } from 'node:child_process';

type Seams = NonNullable<Parameters<typeof trySelfUpdate>[2]>;

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'selfupd-'));

/** Fake GitHub: the releases/latest JSON plus the asset download. */
function fakeFetch(tag: string, body: Buffer, { digest = true, extra = {} }: { digest?: boolean; extra?: object } = {}) {
  const sha = crypto.createHash('sha256').update(body).digest('hex');
  const name = selfAssetName('linux', 'x64') as string;
  return (async (url) => {
    if (String(url).endsWith('/releases/latest')) {
      return Response.json({
        tag_name: tag, draft: false, prerelease: false, ...extra,
        assets: [{ name, size: body.length, browser_download_url: 'https://example/asset', digest: digest ? `sha256:${sha}` : null }],
      });
    }
    return new Response(body as unknown as BodyInit);
  }) as typeof fetch;
}

test('asset names per platform', () => {
  assert.equal(selfAssetName('win32', 'x64'), 'wow-forever-essentials-updater.exe');
  assert.equal(selfAssetName('linux', 'x64'), 'wow-forever-essentials-updater-linux-x64');
  assert.equal(selfAssetName('darwin', 'arm64'), null);
  assert.equal(selfAssetName('linux', 'arm64'), null);
});

test('newer release replaces the executable and keeps the old one aside', async () => {
  const dir = tmp();
  const exe = path.join(dir, 'spoken-updater');
  fs.writeFileSync(exe, 'old');
  const r = await selfUpdate({ version: '0.1.0', exe, cacheDir: path.join(dir, 'cache'), platform: 'linux', arch: 'x64',
    fetchImpl: fakeFetch('v0.2.0', Buffer.from('new binary')), verify: () => {} });
  assert.equal(r, 'updated');
  assert.equal(fs.readFileSync(exe, 'utf8'), 'new binary');
  assert.equal(fs.readFileSync(exe + '.old', 'utf8'), 'old');
});

test('newerSelfVersion only looks: it names the newer version and downloads nothing', async () => {
  const seen: string[] = [];
  const f = fakeFetch('v0.3.0', Buffer.from('n'));
  const spy = (async (u: Parameters<typeof fetch>[0], i?: RequestInit) => { seen.push(String(u)); return f(u, i); }) as typeof fetch;
  assert.equal(await newerSelfVersion({ version: '0.2.0', platform: 'linux', arch: 'x64', fetchImpl: spy }), '0.3.0');
  assert.equal(await newerSelfVersion({ version: '0.3.0', platform: 'linux', arch: 'x64', fetchImpl: spy }), null);
  assert.equal(await newerSelfVersion({ version: '0.1.0', platform: 'darwin', arch: 'arm64', fetchImpl: spy }), null, 'no build for this platform');
  assert.ok(seen.every((u) => u.endsWith('/releases/latest')), 'only the release lookup, never the asset');
});

test('menuSelfUpdate exists only in the packaged build', () => {
  assert.equal(menuSelfUpdate('dev', tmp(), true), undefined);
  assert.equal(menuSelfUpdate('1.0.0', tmp(), false), undefined);
  assert.ok(menuSelfUpdate('1.0.0', tmp(), true));
});

test('same or older release does nothing', async () => {
  const dir = tmp();
  const exe = path.join(dir, 'x');
  fs.writeFileSync(exe, 'old');
  for (const tag of ['v0.2.0', 'v0.1.0']) {
    const r = await selfUpdate({ version: '0.2.0', exe, cacheDir: dir, platform: 'linux', arch: 'x64', fetchImpl: fakeFetch(tag, Buffer.from('n')) });
    assert.equal(r, 'current');
  }
  assert.equal(fs.readFileSync(exe, 'utf8'), 'old');
});

test('a release without a digest is refused and the executable is untouched', async () => {
  const dir = tmp();
  const exe = path.join(dir, 'x');
  fs.writeFileSync(exe, 'old');
  await assert.rejects(
    selfUpdate({ version: '0.1.0', exe, cacheDir: dir, platform: 'linux', arch: 'x64', fetchImpl: fakeFetch('v0.2.0', Buffer.from('n'), { digest: false }) }),
    /no verifiable/,
  );
  assert.equal(fs.readFileSync(exe, 'utf8'), 'old');
});

test('a build that fails verification is not installed', async () => {
  const dir = tmp();
  const exe = path.join(dir, 'x');
  fs.writeFileSync(exe, 'old');
  await assert.rejects(
    selfUpdate({ version: '0.1.0', exe, cacheDir: dir, platform: 'linux', arch: 'x64', fetchImpl: fakeFetch('v0.2.0', Buffer.from('n')),
      verify: () => { throw new Error('boom'); } }),
    /boom/,
  );
  assert.equal(fs.readFileSync(exe, 'utf8'), 'old');
});

test('swapExecutable leaves no .new behind', () => {
  const dir = tmp();
  const exe = path.join(dir, 'x'), next = path.join(dir, 'n');
  fs.writeFileSync(exe, 'a');
  fs.writeFileSync(next, 'b');
  swapExecutable(exe, next);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['n', 'x', 'x.old']);
});

/** Seams for trySelfUpdate that record what happened instead of replacing and restarting anything. */
function seams(o: { result?: 'updated' | 'current'; fail?: boolean; spawnResult?: unknown; env?: NodeJS.ProcessEnv } = {}) {
  const calls = { update: 0, spawn: [] as { exe: string; args: string[]; opts: { stdio: string; env: Record<string, string> } }[], exit: [] as number[] };
  return {
    calls,
    seams: {
      isSea: true, exe: '/app/updater', args: ['--yes', 'update'], env: o.env ?? {},
      update: (async () => {
        calls.update++;
        if (o.fail) throw new Error('offline');
        return o.result ?? 'updated';
      }) as unknown as typeof selfUpdate,
      spawn: ((exe: string, args: string[], opts: { stdio: string; env: Record<string, string> }) => {
        calls.spawn.push({ exe, args, opts });
        return o.spawnResult ?? { status: 0 };
      }) as unknown as typeof spawnSync,
      exit: (code: number) => void calls.exit.push(code),
    } as Seams,
  };
}

test('after an update the new executable is started with the same arguments, and its exit code is ours', async () => {
  const t = seams({ spawnResult: { status: 3 } });
  await trySelfUpdate('1.0.0', '/cache', t.seams);
  assert.equal(t.calls.spawn.length, 1);
  assert.equal(t.calls.spawn[0].exe, '/app/updater');
  assert.deepEqual(t.calls.spawn[0].args, ['--yes', 'update']);
  assert.equal(t.calls.spawn[0].opts.stdio, 'inherit', 'same terminal');
  assert.equal(t.calls.spawn[0].opts.env[RELAUNCHED], '1', 'the new copy is told not to update again');
  assert.deepEqual(t.calls.exit, [3]);
});

test('no restart when there was nothing to update, or the check failed, or this is a dev run', async () => {
  for (const o of [{ result: 'current' as const }, { fail: true }]) {
    const t = seams(o);
    await trySelfUpdate('1.0.0', '/cache', t.seams);
    assert.equal(t.calls.update, 1);
    assert.deepEqual([t.calls.spawn.length, t.calls.exit.length], [0, 0]);
  }
  const dev = seams();
  await trySelfUpdate('dev', '/cache', dev.seams);
  await trySelfUpdate('1.0.0', '/cache', { ...dev.seams, isSea: false });
  assert.equal(dev.calls.update, 0);
});

test('the restarted copy does not check for an update, so it cannot restart forever', async () => {
  const t = seams({ env: { [RELAUNCHED]: '1' } });
  await trySelfUpdate('1.0.0', '/cache', t.seams);
  assert.deepEqual([t.calls.update, t.calls.spawn.length, t.calls.exit.length], [0, 0, 0]);
});

test('if the new copy cannot be started, this one carries on instead of exiting', async () => {
  const t = seams({ spawnResult: { error: new Error('EACCES') } });
  await trySelfUpdate('1.0.0', '/cache', t.seams);
  assert.equal(t.calls.spawn.length, 1);
  assert.deepEqual(t.calls.exit, []);
});

test('a real child process: its exit code comes back and it sees the do-not-update flag', async () => {
  const t = seams();
  const real = { ...t.seams, exe: process.execPath, args: ['-e', `process.exit(process.env.${RELAUNCHED} === '1' ? 7 : 1)`], spawn: undefined };
  await trySelfUpdate('1.0.0', '/cache', real as Seams);
  assert.deepEqual(t.calls.exit, [7]);
});

// ---- the rename from "essentals" to "essentials" must not strand existing installs ----

const root = path.resolve(import.meta.dirname, '..');
/** What every build before the spelling fix looks for in the latest release (its selfAssetName). */
const OLD_ASSETS = ['wow-forever-essentals-updater.exe', 'wow-forever-essentals-updater-linux-x64'];

test('the self-update repo and asset names match what the build and release publish', () => {
  const build = fs.readFileSync(path.join(root, 'scripts', 'build.mjs'), 'utf8');
  for (const [platform, ext] of [['win32', 'wow-forever-essentials-updater.exe'], ['linux', 'wow-forever-essentials-updater-linux-x64']] as const) {
    const name = selfAssetName(platform, 'x64')!;
    assert.equal(name, ext);
    assert.ok(build.includes(`out: '${name}'`), `scripts/build.mjs produces ${name}`);
  }
  assert.equal(SELF_REPO, 'Luzenna/wow-forever-essentials-updater');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name, 'wow-forever-essentials-updater');
});

test('releases keep shipping the misspelled asset names so old installs can find the update', () => {
  const rel = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  for (const name of [...OLD_ASSETS, ...['wow-forever-essentials-updater.exe', 'wow-forever-essentials-updater-linux-x64']]) {
    assert.ok(rel.includes(`dist/${name}\n`), `release.yml attaches ${name}`);
  }
  assert.ok(rel.includes('cp dist/wow-forever-essentials-updater.exe dist/wow-forever-essentals-updater.exe'));
  assert.ok(rel.includes('cp dist/wow-forever-essentials-updater-linux-x64 dist/wow-forever-essentals-updater-linux-x64'));
});

test('a release carrying both the new and the misspelled assets updates a current client with the right file', async () => {
  const dir = tmp();
  const exe = path.join(dir, 'wow-forever-essentals-updater'); // an old install keeps its file name on disk
  fs.writeFileSync(exe, 'old');
  const body = Buffer.from('the new binary');
  const wrong = Buffer.from('decoy');
  const urls: string[] = [];
  const fetchImpl = (async (url: Parameters<typeof fetch>[0]) => {
    urls.push(String(url));
    if (String(url).includes('/releases/latest')) {
      const asset = (name: string, b: Buffer, href: string) => ({ name, size: b.length, browser_download_url: href, digest: `sha256:${crypto.createHash('sha256').update(b).digest('hex')}` });
      return Response.json({ tag_name: 'v3.0.0', draft: false, prerelease: false, assets: [
        asset('SHA256SUMS.txt', wrong, 'https://example/sums'),
        asset('wow-forever-essentals-updater-linux-x64', wrong, 'https://example/old'),
        asset('wow-forever-essentials-updater-linux-x64', body, 'https://example/new'),
      ] });
    }
    return new Response((String(url) === 'https://example/new' ? body : wrong) as unknown as BodyInit);
  }) as typeof fetch;
  const r = await selfUpdate({ version: '2.0.0', exe, cacheDir: path.join(dir, 'cache'), platform: 'linux', arch: 'x64', fetchImpl, verify: () => {} });
  assert.equal(r, 'updated');
  assert.equal(fs.readFileSync(exe, 'utf8'), 'the new binary', 'the correctly spelled asset was used');
  assert.ok(urls[0].startsWith(`https://api.github.com/repos/${SELF_REPO}/releases/latest`));
  assert.ok(urls.includes('https://example/new') && !urls.includes('https://example/old'));
});

test('the restarted new copy is told the version it replaced, so an old install can say it was updated', async () => {
  const calls: { env?: NodeJS.ProcessEnv }[] = [];
  let code = -1;
  await trySelfUpdate('2.0.0', tmp(), {
    isSea: true, exe: path.join(tmp(), 'wow-forever-essentals-updater'), args: ['--yes'], env: {},
    update: async () => 'updated',
    spawn: ((_exe: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => { calls.push(opts); return { status: 0 }; }) as unknown as typeof import('node:child_process').spawnSync,
    exit: (c) => { code = c; },
  });
  assert.equal(code, 0);
  assert.equal(calls[0].env?.WFE_RELAUNCHED, '1');
  assert.equal(calls[0].env?.WFE_UPDATED_FROM, '2.0.0');
});
