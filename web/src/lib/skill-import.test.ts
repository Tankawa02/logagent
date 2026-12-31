import { unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { packSkill } from './skill-import'

const file = (path: string, text = 'x') => ({ path, file: new File([text], path.split('/').pop()!) })

describe('packSkill', () => {
  it('uploads a single archive as is', async () => {
    const picked = file('sls.skill')
    expect(await packSkill([picked])).toBe(picked.file)
  })

  it('keeps folder structure and empty files when packing a folder', async () => {
    const archive = await packSkill([file('sls/SKILL.md', '手册'), file('sls/scripts/lib/__init__.py', '')])
    const entries = unzipSync(new Uint8Array(await archive.arrayBuffer()))
    expect(Object.keys(entries).sort()).toEqual(['sls/SKILL.md', 'sls/scripts/lib/__init__.py'])
    expect(new TextDecoder().decode(entries['sls/SKILL.md'])).toBe('手册')
  })

  it('rejects a folder without SKILL.md before uploading', async () => {
    await expect(packSkill([file('sls/readme.md')])).rejects.toThrow('SKILL.md')
  })
})
