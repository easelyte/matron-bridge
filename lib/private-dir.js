// A directory only the bridge's own user may enter (the submitted-secrets
// directory). mkdir's mode applies only when it creates the directory, so an
// existing one made earlier with a looser mode (by hand, or an older bridge)
// is tightened to 0700 too. A symlink in its place is left alone and
// reported: chmod would follow it onto whatever it points at.
import nodeFs from 'node:fs';

export async function ensurePrivateDir(dir, { fs = nodeFs, platform = process.platform } = {}) {
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  if (platform === 'win32') return;
  const st = await fs.promises.lstat(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  if ((st.mode & 0o777) !== 0o700) await fs.promises.chmod(dir, 0o700);
}
