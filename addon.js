const fs = require('fs')
const path = require('path')
const express = require('express')
const { addonBuilder, getRouter } = require('stremio-addon-sdk')

const DATA_DIR = process.env.DATA_DIR || __dirname
const DATA_FILE = path.join(DATA_DIR, 'data.json')
const PORT = process.env.PORT || 7001
const PASSWORD = process.env.ADMIN_PASSWORD || ''

// Armazenamento privado (Cloudflare R2, Backblaze B2 ou qualquer S3). Opcional.
const S3_READY = !!(process.env.S3_ENDPOINT && process.env.S3_BUCKET && process.env.S3_KEY_ID && process.env.S3_SECRET)
const LINK_HOURS = Number(process.env.SIGNED_URL_HOURS || 12)
let s3, GetObjectCommand, getSignedUrl
if (S3_READY) {
  const { S3Client, GetObjectCommand: Cmd } = require('@aws-sdk/client-s3')
  getSignedUrl = require('@aws-sdk/s3-request-presigner').getSignedUrl
  GetObjectCommand = Cmd
  s3 = new S3Client({
    region: process.env.S3_REGION || 'auto',
    endpoint: process.env.S3_ENDPOINT,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: process.env.S3_KEY_ID, secretAccessKey: process.env.S3_SECRET }
  })
}
// Gera um link temporário para um arquivo privado
function signedLink(key) {
  return getSignedUrl(s3, new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: key }), { expiresIn: LINK_HOURS * 3600 })
}

function load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) } catch (e) { return [] }
}
function save(items) {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(DATA_FILE, JSON.stringify(items, null, 2))
}
function parseMagnet(magnet) {
  const url = new URL(magnet)
  const xt = url.searchParams.get('xt') || ''
  return {
    infoHash: xt.replace('urn:btih:', '').toLowerCase(),
    trackers: url.searchParams.getAll('tr')
  }
}

// ---------- Add-on do Stremio ----------
const manifest = {
  id: 'com.ariflix.addon',
  version: '3.0.0',
  name: 'Ariflix',
  description: 'Documentários e filmes do Ariflix',
  resources: ['catalog', 'stream'],
  types: ['movie'],
  idPrefixes: ['tt'],
  catalogs: [{ type: 'movie', id: 'ariflix', name: 'Ariflix' }]
}

const builder = new addonBuilder(manifest)

// Lista de filmes cadastrados na tela inicial / Descobrir
builder.defineCatalogHandler(({ type, id }) => {
  if (type !== 'movie' || id !== 'ariflix') return Promise.resolve({ metas: [] })
  const seen = new Set()
  const metas = []
  for (const item of load()) {
    if (seen.has(item.imdbId)) continue
    seen.add(item.imdbId)
    metas.push({
      id: item.imdbId,
      type: 'movie',
      name: item.name,
      poster: item.poster || `https://images.metahub.space/poster/small/${item.imdbId}/img`
    })
  }
  return Promise.resolve({ metas: metas.reverse() }) // mais recentes primeiro
})

// Fontes de vídeo na página do filme
builder.defineStreamHandler(async ({ type, id }) => {
  const streams = []
  for (const item of load().filter(i => i.imdbId === id)) {
    if (item.file && S3_READY) {
      try {
        streams.push({ name: 'Ariflix', title: (item.label || '1080p') + ' · direto', url: await signedLink(item.file) })
      } catch (e) { console.error('Erro ao gerar link:', e.message) }
    }
    if (item.url) {
      streams.push({ name: 'Ariflix', title: (item.label || '1080p') + ' · direto', url: item.url })
    }
    if (item.infoHash) {
      streams.push({
        name: 'Ariflix',
        title: (item.label || '1080p') + ' · torrent',
        infoHash: item.infoHash,
        sources: [...(item.trackers || []).map(t => 'tracker:' + t), 'dht:' + item.infoHash]
      })
    }
  }
  return { streams }
})

// ---------- Painel para cadastrar ----------
const app = express()
app.use(express.json())

function auth(req, res, next) {
  if (!PASSWORD || req.get('x-password') === PASSWORD) return next()
  res.status(401).json({ error: 'Senha incorreta' })
}

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')))

app.get('/api/search', auth, async (req, res) => {
  const q = String(req.query.q || '').trim()
  if (!q) return res.json([])
  try {
    const r = await fetch(`https://v3-cinemeta.strem.io/catalog/movie/top/search=${encodeURIComponent(q)}.json`)
    const data = await r.json()
    res.json((data.metas || []).slice(0, 8).map(m => ({
      imdbId: m.imdb_id || m.id,
      name: m.name,
      year: m.releaseInfo || m.year || '',
      poster: m.poster || ''
    })))
  } catch (e) {
    res.status(502).json({ error: 'Não consegui buscar agora. Use o campo de IMDb ID.' })
  }
})

app.get('/api/items', auth, (req, res) => res.json(load()))

app.post('/api/items', auth, (req, res) => {
  const { magnet, url, file, imdbId, name, label, poster } = req.body || {}
  if (!/^tt\d+$/.test(imdbId || '')) return res.status(400).json({ error: 'IMDb ID inválido (ex.: tt1234567)' })
  if (!magnet && !url && !file) return res.status(400).json({ error: 'Coloque o nome do arquivo, o link direto ou o magnet link' })

  const item = { imdbId, name: name || imdbId, label: label || '1080p', poster: poster || '' }

  if (file) {
    if (!S3_READY) return res.status(400).json({ error: 'O armazenamento privado ainda não está configurado no servidor' })
    item.file = file.trim()
  }
  if (url) {
    if (!/^https?:\/\//.test(url)) return res.status(400).json({ error: 'O link do vídeo precisa começar com https://' })
    item.url = url
  }
  if (magnet) {
    if (!magnet.startsWith('magnet:')) return res.status(400).json({ error: 'Magnet link inválido' })
    const { infoHash, trackers } = parseMagnet(magnet)
    if (!infoHash) return res.status(400).json({ error: 'Não achei o hash no magnet link' })
    item.infoHash = infoHash
    item.trackers = trackers
  }

  const items = load()
  items.push(item)
  save(items)
  res.json({ ok: true })
})

app.delete('/api/items/:i', auth, (req, res) => {
  const items = load()
  items.splice(Number(req.params.i), 1)
  save(items)
  res.json({ ok: true })
})

app.use('/', getRouter(builder.getInterface()))

app.listen(PORT, () => {
  console.log(`Ariflix rodando! Painel: http://127.0.0.1:${PORT}/admin`)
})
