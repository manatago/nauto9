// Turn an (edited) article into a WordPress draft: build the post HTML, upload
// the webp images, pick a category + tags + featured image, create the draft.
import type { ArticlePostInput, ArticlePostResult } from '@shared/types'
import * as repo from '../db/repo'
import * as batches from '../db/batches'
import { generateText } from './llm'
import { decodeDataUrl } from './images'
import { buildArticleHtml } from './article-format'
import {
  createDraft,
  findOrCreateTag,
  listCategories,
  uploadMedia,
  wpConfigFrom,
  type WpConfig
} from './wordpress'
import { writeFileSync, mkdirSync, existsSync } from 'fs'
import { join } from 'path'
import { exec } from 'child_process'
import * as os from 'os'
import { slug as makeSlug } from './naming'

// Upload each (webp) image to WordPress media, then create a draft post whose
// body uses the uploaded URLs. Tags / publish date are left for the user.
export async function postArticleToWordpress(
  input: ArticlePostInput
): Promise<ArticlePostResult> {
  const cfg = wpConfigFrom(
    repo.getSetting('WP_SITE_URL'),
    repo.getSetting('WP_USERNAME'),
    repo.getSetting('WP_APP_PASSWORD')
  )

  // image name (= h3/alt) per generation, used as the media title/caption/alt.
  const nameByGen = new Map<number, string>()
  for (const b of input.blocks)
    if (b.kind === 'image' && b.generation_id != null) nameByGen.set(b.generation_id, b.text)

  const uploaded = new Map<number, { url: string; mediaId: number }>()
  for (const img of input.images) {
    const { buf } = decodeDataUrl(img.data_url)
    const safeName = (img.filename || `image-${img.generation_id}.webp`)
      .replace(/[^\w.-]/g, '_')
      .replace(/_+/g, '_')
    const name = safeName.endsWith('.webp') ? safeName : `${safeName}.webp`
    const title = (nameByGen.get(img.generation_id) ?? '').trim()
    const media = await uploadMedia(
      cfg,
      name,
      'image/webp',
      buf,
      title ? { title, caption: title, altText: title } : undefined
    )
    uploaded.set(img.generation_id, { url: media.source_url, mediaId: media.id })
  }

  const html = buildArticleHtml(input, (b) =>
    b.generation_id != null ? (uploaded.get(b.generation_id) ?? null) : null
  )

  // Best-effort: let the LLM pick the most fitting existing category and suggest
  // ~3 tags from the article. If anything fails, post without them.
  const extra: { categories?: number[]; tags?: number[]; featured_media?: number } =
    await autoCategorizeAndTag(cfg, input).catch(() => ({}))
  // Featured image: a random one of the uploaded images.
  const mediaIds = [...uploaded.values()].map((u) => u.mediaId)
  if (mediaIds.length) extra.featured_media = mediaIds[Math.floor(Math.random() * mediaIds.length)]

  return createDraft(cfg, input.title.trim() || '無題', html, extra)
}

function articleExcerpt(input: ArticlePostInput): string {
  const texts = input.blocks
    .filter((b) => b.kind === 'h2' || b.kind === 'chapterDesc' || b.kind === 'dialogue')
    .map((b) => b.text.trim())
    .filter(Boolean)
  return `タイトル: ${input.title}\n導入: ${input.intro}\n内容: ${texts.join(' / ').slice(0, 1500)}`
}

async function autoCategorizeAndTag(
  cfg: WpConfig,
  input: ArticlePostInput
): Promise<{ categories?: number[]; tags?: number[] }> {
  const excerpt = articleExcerpt(input)
  const out: { categories?: number[]; tags?: number[] } = {}

  // Category: pick the best of the existing categories by number.
  const cats = await listCategories(cfg).catch(() => [])
  if (cats.length) {
    const list = cats.map((c, i) => `${i + 1}. ${c.name}`).join('\n')
    const ans = await generateText(
      '次の記事に最も適したカテゴリを一覧から1つ選び、その番号だけを返してください。',
      `${excerpt}\n\nカテゴリ一覧:\n${list}`,
      16
    ).catch(() => '')
    const n = parseInt((ans.match(/\d+/) ?? [])[0] ?? '', 10)
    if (n >= 1 && n <= cats.length) out.categories = [cats[n - 1].id]
  }

  // Tags: 3 short Japanese tags from the article flow.
  const tagLine = await generateText(
    '記事内容に合うタグを3つ提案します。日本語の短い単語で、カンマ区切りのみ返してください（記号や番号は不要）。',
    excerpt,
    40
  ).catch(() => '')
  const names = tagLine
    .split(/[,、\n]/)
    .map((t) => t.replace(/^[\s#・-]+|[\s]+$/g, '').trim())
    .filter(Boolean)
    .slice(0, 3)
  if (names.length) {
    const ids: number[] = []
    for (const name of names) {
      try {
        ids.push(await findOrCreateTag(cfg, name))
      } catch {
        /* skip a tag that fails */
      }
    }
    if (ids.length) out.tags = ids
  }

  return out
}

// ---------------------------------------------------------------- smagi static site export (nauto9 → smagi/content )

function resolveSmagiRoot(): string {
  const home = os.homedir()
  // このPC専用運用。ホーム直下のsmagiを最優先で探す
  const candidates = [
    join(home, 'smagi'),
    join(process.cwd(), '..', 'smagi'),
    join(process.cwd(), '..', '..', 'smagi'),
    // packaged app から見た相対（asar内だと厳しいので後回し）
    join(__dirname, '..', '..', '..', '..', '..', 'smagi'),
    join(__dirname, '..', '..', '..', '..', 'smagi'),
  ]
  for (const c of candidates) {
    if (existsSync(join(c, 'build', 'build.py'))) {
      console.log('[smagi export] found smagi at', c)
      return c
    }
  }
  // 見つからなければホーム直下をデフォルトに
  const fallback = join(home, 'smagi')
  console.warn('[smagi export] could not find smagi with build.py, using fallback', fallback)
  return fallback
}

  /**
   * nauto9 の Article を smagi の静的サイト用にエクスポート。
   * 画像 + meta.json + body.html を content/<slug>/ に書き出す。
   * その後自動で build + rsync アップロードまで実行（このPC専用）。
   */
export async function exportArticleToSmagi(
  input: ArticlePostInput
): Promise<{ ok: boolean; dir: string; link?: string; built?: boolean; uploaded?: boolean }> {
  const title = (input.title || '無題').trim()
  const slug = makeSlug(title) || `article-${Date.now()}`

  const smagiRoot = resolveSmagiRoot()
  const buildPy = join(smagiRoot, 'build', 'build.py')
  if (!existsSync(buildPy)) {
    throw new Error(`smagi の build/build.py が見つかりません (${buildPy})。smagiフォルダのパスを確認してください。`)
  }

  const contentDir = join(smagiRoot, 'content', slug)
  const imagesDir = join(contentDir, 'images')

  mkdirSync(imagesDir, { recursive: true })

  // generation_id → 書き出したファイル名
  const fileByGen = new Map<number, string>()
  let idx = 1
  for (const img of input.images) {
    const { buf } = decodeDataUrl(img.data_url)
    const base = (img.filename || `img-${img.generation_id}`).replace(/[^\w.-]/g, '_')
    const fname = base.endsWith('.webp') ? base : `${base}.webp`
    const safe = fname.replace(/[^a-zA-Z0-9._-]/g, '')
    const finalName = `${String(idx).padStart(2, '0')}-${safe}`
    writeFileSync(join(imagesDir, finalName), buf)
    fileByGen.set(img.generation_id, finalName)
    idx++
  }

  // body.html 用 imageFor （相対 images/ ）
  const imageForStatic = (b: any) => {
    if (b.generation_id != null && fileByGen.has(b.generation_id)) {
      return { url: `images/${fileByGen.get(b.generation_id)}` }
    }
    return null
  }

  const html = buildArticleHtml(
    { intro: input.intro || '', blocks: input.blocks, h3_mode: input.h3_mode },
    imageForStatic
  )

  // meta（categories は後で整理するので一旦空）
  // published は生成日時（generation の created_at）を優先。export 時刻にすると全部「今日」になる問題を避ける
  let pubDate = new Date().toISOString()
  for (const img of input.images || []) {
    if (img.generation_id != null) {
      try {
        const g = batches.getGeneration(img.generation_id)
        if (g?.created_at) {
          pubDate = g.created_at
          break
        }
      } catch {
        /* ignore, fall back to now */
      }
    }
  }
  // 古い Python の fromisoformat が Z を扱えない問題を避ける
  if (pubDate.endsWith('Z')) {
    pubDate = pubDate.slice(0, -1) + '+00:00'
  }
  const meta = {
    title,
    description: (input as any).description || input.intro?.slice(0, 160) || '',
    slug,
    published: pubDate,
    categories: [],
    tags: [],
    featured: fileByGen.size ? Array.from(fileByGen.values())[0] : null,
  }

  writeFileSync(join(contentDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
  writeFileSync(join(contentDir, 'body.html'), html, 'utf8')

  const siteUrl = `https://situation-magic.com/ja/${slug}/`

  // 1クリックでビルドまで回す（このPC専用運用）
  // 必要なパッケージを確実にインストールしてからビルド（python環境の違い対策）
  const buildCmd = `cd "${smagiRoot}" && (python3 -m pip install -q --user -r requirements.txt || true) && python3 build/build.py`

  return new Promise((resolve, reject) => {
    exec(buildCmd, { maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        console.error('[smagi export] build failed:', stderr || err)
        reject(new Error('smagiのビルドに失敗しました。\n' + (stderr || err.message || err)))
      } else {
        console.log('[smagi export] build completed')
        if (stdout) console.log(stdout.slice(-500))

        // 自動 rsync アップロード（このPC専用）
        const siteDir = join(smagiRoot, 'site')
        const keyPath = join(os.homedir(), '.ssh', 'colofulbox.pem')
        const rsyncCmd = `rsync -avzL --delete -e "ssh -i ${keyPath} -o RemoteCommand=none -o RequestTTY=no" ${siteDir}/ dnxyzjsh@183.90.182.166:www/`

        exec(rsyncCmd, { maxBuffer: 10 * 1024 * 1024 }, (rsyncErr, rsyncStdout, rsyncStderr) => {
          if (rsyncErr) {
            console.error('[smagi export] rsync failed:', rsyncStderr || rsyncErr)
            resolve({ ok: true, dir: contentDir, link: siteUrl, built: true, uploaded: false })
          } else {
            console.log('[smagi export] rsync completed')
            if (rsyncStdout) console.log(rsyncStdout.slice(-300))
            resolve({ ok: true, dir: contentDir, link: siteUrl, built: true, uploaded: true })
          }
        })
      }
    })
  })
}
