import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

type Storage = Pick<Electron.SafeStorage, 'isAsyncEncryptionAvailable' | 'encryptStringAsync' | 'decryptStringAsync' | 'getSelectedStorageBackend'>

// One opaque, encrypted document per profile and composer. Neither the file
// name nor an IPC error may include the question, a title or a file path.
export function paperDrafts(profile: string, storage: Storage) {
  const directory = join(profile,'drafts')
  const pending = new Map<string,Promise<string | null>>()
  async function access(file: string, value?: string | null) {
    if (value === null) {await rm(file,{force:true}); return null}
    let data: Buffer | undefined
    if (value === undefined) {
      try {data = await readFile(file)} catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {return null}
        throw error
      }
    }
    if (!await storage.isAsyncEncryptionAvailable() || (process.platform === 'linux' &&
        ['unknown','basic_text'].includes(storage.getSelectedStorageBackend()))) {
      throw new Error('Protected storage is unavailable.')
    }
    if (data) {
      const { result, shouldReEncrypt } = await storage.decryptStringAsync(data)
      if (!shouldReEncrypt) {return result}
      value = result
    }
    if (value === undefined) {return null}
    const encrypted = await storage.encryptStringAsync(value)
    await mkdir(directory,{recursive:true,mode:0o700})
    const temporary = join(directory, randomUUID())
    try {
      await writeFile(temporary, encrypted, {mode:0o600,flag:'wx'})
      await rename(temporary, file)
    } finally {await rm(temporary, {force:true})}
    return data ? value : null
  }
  return async (key: unknown, value?: unknown) => {
    if (typeof key !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.:@-]{0,191}$/u.test(key) ||
        (value !== undefined && value !== null && (typeof value !== 'string' || Buffer.byteLength(value) > 4_194_304))) {
      throw new Error('Invalid draft request.')
    }
    const file = join(directory,createHash('sha256').update(key).digest('hex'))
    const job = (pending.get(key) ?? Promise.resolve()).catch(() => null).then(() => access(file,value))
    pending.set(key,job)
    try {return await job} finally {if (pending.get(key) === job) {pending.delete(key)}}
  }
}
