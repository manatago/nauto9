import { describe, it, expect } from 'vitest'
import { slug, safeArcName, generationKey } from '../src/main/services/naming'
import { buildParams, inpaintModelFor, sumTrainingSteps } from '../src/main/services/novelai'
import { ASPECT_LABELS, ASPECT_SIZES, isNaiModel, isV5Model } from '@shared/types'

describe('NovelAI model switching', () => {
  it('builds V5 params (params_version 4, 23 steps, scale 7) and keeps V4.5 as before', () => {
    const v5 = buildParams(true, 832, 1216, 'scene', '', 'char', 1)
    expect(v5).toMatchObject({ params_version: 4, steps: 23, scale: 7, noise_schedule: 'karras' })
    const v45 = buildParams(false, 832, 1216, 'scene', '', 'char', 1)
    expect(v45).toMatchObject({ params_version: 3, steps: 28, scale: 6 })
  })
  it('routes inpainting (V5 Curated falls back to V4.5 Curated)', () => {
    expect(inpaintModelFor('nai-diffusion-5-full')).toBe('nai-diffusion-5-full-inpainting')
    expect(inpaintModelFor('nai-diffusion-5-curated')).toBe('nai-diffusion-4-5-curated-inpainting')
    expect(inpaintModelFor('nai-diffusion-4-5-full')).toBe('nai-diffusion-4-5-full-inpainting')
  })
  it('validates the stored setting value', () => {
    expect(isNaiModel('nai-diffusion-5-full')).toBe(true)
    expect(isNaiModel('nai-diffusion-3')).toBe(false)
    expect(isNaiModel(null)).toBe(false)
    expect(isV5Model('nai-diffusion-5-curated')).toBe(true)
    expect(isV5Model('nai-diffusion-4-5-full')).toBe(false)
  })
})

describe('slug', () => {
  it('keeps Japanese/alnum, collapses the rest to _', () => {
    expect(slug('御坂美琴 (トップレス)!')).toBe('御坂美琴_トップレス_')
  })
  it('caps length and falls back for empties', () => {
    expect(slug('', 10)).toBe('res')
    expect(slug('a'.repeat(60), 8)).toBe('aaaaaaaa')
  })
})

describe('safeArcName', () => {
  it('takes the last segment and replaces illegal chars', () => {
    expect(safeArcName('a/b/c:d?e.png')).toBe('c_d_e.png')
  })
})

describe('generationKey', () => {
  it('builds generations/{slug}/{seq3}-{slug}-{rand7}.png', () => {
    const k = generationKey('夏のプール', 4, 'xxxはプールサイド')
    expect(k).toMatch(/^generations\/夏のプール\/004-xxxはプールサイド-[a-z0-9]{7}\.png$/)
  })
})

describe('sumTrainingSteps', () => {
  it('sums all numeric values (fixed + purchased, varied names)', () => {
    expect(
      sumTrainingSteps({ fixedTrainingStepsLeft: 7046, purchasedTrainingSteps: 6655 })
    ).toBe(13701)
  })
  it('handles missing / non-numeric', () => {
    expect(sumTrainingSteps(undefined)).toBe(0)
    expect(sumTrainingSteps({ a: 'x', b: 5 })).toBe(5)
  })
})

describe('ASPECT_SIZES', () => {
  const entries = Object.entries(ASPECT_SIZES)

  it('keeps every side a multiple of 64 (NovelAI requirement)', () => {
    for (const [key, { width, height }] of entries) {
      expect(width % 64, key).toBe(0)
      expect(height % 64, key).toBe(0)
    }
  })

  it('stays within the 1024² free-generation budget (no Anlas)', () => {
    for (const [key, { width, height }] of entries) {
      expect(width * height, key).toBeLessThanOrEqual(1024 * 1024)
    }
  })

  it('has a label for every size', () => {
    expect(Object.keys(ASPECT_LABELS).sort()).toEqual(Object.keys(ASPECT_SIZES).sort())
  })
})
