import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return fallback
  }
}

/** Writes through a temp file and a rename so a crash never leaves half a file. */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`
  const payload = JSON.stringify(data, null, 2)
  try {
    await writeFile(temp, payload, 'utf8')
    let lastErr: unknown
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await rename(temp, file)
        return
      } catch (err) {
        lastErr = err
        const code = (err as { code?: string })?.code
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 4) {
          await new Promise((r) => setTimeout(r, 20 * (attempt + 1)))
          continue
        }
        throw err
      }
    }
    throw lastErr
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/** Runs async jobs one after another; used to keep file appends in order. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve()

  run(job: () => Promise<void>): Promise<void> {
    const next = this.tail.then(job, job)
    this.tail = next.catch(() => {})
    return next
  }

  idle(): Promise<void> {
    return this.tail
  }
}
