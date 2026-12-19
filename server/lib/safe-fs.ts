/**
 * Files in the sandbox's folders, read and written by the server without ever following a link out of them.
 *
 * The code sandbox writes into folders the server also reads and writes: a chat's /home/libera and outputs, an
 * agent's own folder. A program running there can leave a symbolic link behind — `leak -> /proc/self/cwd/.env` —
 * and a plain readFile/writeFile on the server follows it: the server would read its own secrets into the
 * conversation, or overwrite a file of its own (its code) with what the sandbox chose. A check of the path as
 * text cannot see a link. Every server-side read and write of those folders goes through here.
 *
 *  - Read: the file is opened first, then the system is asked which file was really opened (/proc/self/fd/N
 *    names that very file, whatever happened to the path in between). Outside the folder it was meant to be in,
 *    it is closed unread. A link that stays inside the folder still works. Only a regular file is read: a pipe
 *    or a device left there could otherwise hold the server up.
 *  - Write: the folder is opened and checked the same way. The bytes go into a new file with a random name made
 *    inside that very folder (through /proc/self/fd/N, so no path component is looked up again, and with
 *    O_EXCL|O_NOFOLLOW, so nothing that already exists is opened). That file is then renamed over the name: a
 *    rename replaces a link with the file, it never writes through it.
 *
 * Where /proc/self/fd is missing (not Linux), the same checks are made on the real path around the open — with
 * a short window between check and use that Linux does not have.
 */
import { constants, existsSync } from 'node:fs'
import { open, readlink, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { basename, dirname, join, sep } from 'node:path'

const PROC_FD = existsSync('/proc/self/fd')
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW, O_DIRECTORY, O_NONBLOCK, O_NOCTTY } = constants

export class OutsideError extends Error {
  constructor(what: string) {
    super(`${what} leads outside the workspace — refused`)
  }
}

const within = (p: string, base: string) => p === base || p.startsWith(base.endsWith(sep) ? base : base + sep)

/** Where an open file really is. */
async function whereIs(fh: FileHandle, path: string): Promise<string> {
  if (PROC_FD) return readlink(`/proc/self/fd/${fh.fd}`)
  const real = await realpath(path)
  const [a, b] = await Promise.all([fh.stat(), stat(real)])
  if (a.ino !== b.ino || a.dev !== b.dev) throw new OutsideError('the path')
  return real
}

/** Open a regular file for reading, only if it really is inside `base`. The caller closes it. */
export async function openInside(path: string, base: string): Promise<FileHandle> {
  const realBase = await realpath(base)
  const fh = await open(path, O_RDONLY | O_NONBLOCK | O_NOCTTY)
  try {
    if (!within(await whereIs(fh, path), realBase)) throw new OutsideError(basename(path))
    if (!(await fh.stat()).isFile()) throw new Error(`${basename(path)} is not a file`)
    return fh
  } catch (e) {
    await fh.close().catch(() => {})
    throw e
  }
}

export async function readInside(path: string, base: string): Promise<Buffer>
export async function readInside(path: string, base: string, encoding: BufferEncoding): Promise<string>
/** Read a file that must really be inside `base`. */
export async function readInside(path: string, base: string, encoding?: BufferEncoding): Promise<Buffer | string> {
  const fh = await openInside(path, base)
  try {
    return encoding ? await fh.readFile({ encoding }) : await fh.readFile()
  } finally {
    await fh.close().catch(() => {})
  }
}

/**
 * Make `path` — directly in a folder that really is inside `base` (or is `base`) — from what `fill` writes into
 * a fresh file. Whatever stood at that name before, a file or a link planted there, is replaced, never written
 * through.
 */
async function placeInside(path: string, base: string, mode: number, fill: (fh: FileHandle) => Promise<void>): Promise<void> {
  const name = basename(path)
  if (!name || name === '.' || name === '..') throw new Error('no file name')
  const realBase = await realpath(base)
  const dir = dirname(path)
  const dh = await open(dir, O_RDONLY | O_DIRECTORY)
  try {
    const at = PROC_FD ? await readlink(`/proc/self/fd/${dh.fd}`) : await realpath(dir)
    if (!within(at, realBase)) throw new OutsideError(dir)
    const via = PROC_FD ? `/proc/self/fd/${dh.fd}` : at
    const tmp = join(via, `.lb-${randomBytes(9).toString('hex')}`)
    const fh = await open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, mode)
    try {
      await fill(fh)
      await fh.chmod(mode) // not left to the umask: the sandbox must be able to read what the server put there
    } catch (e) {
      await fh.close().catch(() => {})
      await unlink(tmp).catch(() => {})
      throw e
    }
    await fh.close()
    try {
      await rename(tmp, join(via, name))
    } catch (e) {
      await unlink(tmp).catch(() => {})
      throw e
    }
  } finally {
    await dh.close().catch(() => {})
  }
}

/** Write `data` as `path`, directly in a folder that really is inside `base`. */
export async function writeInside(path: string, base: string, data: string | Uint8Array, mode = 0o644): Promise<void> {
  await placeInside(path, base, mode, (fh) => fh.writeFile(data))
}

/** Copy a file that must really be inside `fromBase` to `to`, directly in a folder really inside `toBase`, a piece at a time. */
export async function copyInside(from: string, fromBase: string, to: string, toBase: string, mode = 0o644): Promise<number> {
  const src = await openInside(from, fromBase)
  try {
    let pos = 0
    await placeInside(to, toBase, mode, async (fh) => {
      const buf = Buffer.allocUnsafe(1 << 20)
      for (;;) {
        const { bytesRead } = await src.read(buf, 0, buf.length, pos)
        if (!bytesRead) break
        for (let off = 0; off < bytesRead; ) off += (await fh.write(buf, off, bytesRead - off)).bytesWritten
        pos += bytesRead
      }
    })
    return pos
  } finally {
    await src.close().catch(() => {})
  }
}
