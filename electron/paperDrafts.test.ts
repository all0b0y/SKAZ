import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { paperDrafts } from './paperDrafts'

it('CH-17 persists encrypted drafts per profile and key, orders writes, deletes on receipt and refuses plaintext', async () => {
  const root = await mkdtemp(join(tmpdir(),'paper-draft-'))
  try {
    const cipher = {
      isAsyncEncryptionAvailable: vi.fn(async () => true),
      getSelectedStorageBackend: () => 'gnome_libsecret' as const,
      encryptStringAsync: vi.fn(async (s:string) => Buffer.from(s).reverse()),
      decryptStringAsync: vi.fn(async (b:Buffer) => ({result:b.reverse().toString(),shouldReEncrypt:false})),
    }
    const request = paperDrafts(root,cipher)
    expect(await request('new')).toBeNull()
    await Promise.all([request('new','one'),request('new','Secret phrase')])
    expect(await paperDrafts(root,cipher)('new')).toBe('Secret phrase')
    const [file] = await readdir(join(root,'drafts'))
    expect((await readFile(join(root,'drafts',file!))).toString()).not.toContain('Secret phrase')
    expect(await paperDrafts(join(root,'other'),cipher)('new')).toBeNull()
    await expect(request('../test','no')).rejects.toThrow()
    await request('new',null)
    expect(await request('new')).toBeNull()
    cipher.isAsyncEncryptionAvailable.mockResolvedValue(false)
    await expect(request('new','Secret phrase')).rejects.toThrow()
    expect(await readdir(join(root,'drafts'))).toEqual([])
  } finally {await rm(root,{recursive:true,force:true})}
})
