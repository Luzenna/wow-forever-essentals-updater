// One wow-forever-essentials-updater at a time: a second copy (e.g. a Steam shortcut launched
// twice) must not roll back the first one's swap or append to the same download.
import fs from 'node:fs';
import path from 'node:path';
import { appDirs, LEGACY_APPS } from '../config/paths.ts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Whether a copy of this tool under an old name (the misspelled one, or spoken-updater) is
 * running right now. Its lock lives in its own config dir, so ours doesn't exclude it.
 */
export function legacyInstanceRunning(env: NodeJS.ProcessEnv = process.env): boolean {
  return LEGACY_APPS.some((app) => {
    try {
      const pid = Number(fs.readFileSync(path.join(appDirs(env, app).config, `${app}.lock`), 'utf8').trim());
      return !!pid && pid !== process.pid && alive(pid);
    } catch {
      return false;
    }
  });
}

/**
 * Take the lock or throw. Returns a release function. A lock left behind by a
 * process that no longer exists is taken over.
 */
export function acquireLock(dir: string): () => void {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'wow-forever-essentials-updater.lock');
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(file, 'utf8').trim());
      if (pid && pid !== process.pid && alive(pid)) {
        throw Object.assign(new Error(`another wow-forever-essentials-updater is already running (pid ${pid}). Wait for it to finish.`), { usage: true });
      }
      fs.rmSync(file, { force: true }); // stale
    }
  }
  throw new Error(`could not take the lock ${file}`);
}
