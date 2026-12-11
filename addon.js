const fs = require('fs')
const path = require('path')
const express = require('express')
const { addonBuilder, getRouter } = require('stremio-addon-sdk')

const DATA_FILE = path.join(__dirname, 'data.json')
const PORT = process.env.PORT || 7001
const PASSWORD = process.env.ADMIN_PASSWORD || '' // opcional: protege a página /admin quando estiver online

function load() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')) } catch (e) { return [] }
}
function save(items) {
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
  version: '2.0.0',
  name: 'Ariflix',
  description: 'Fontes de streaming do Ariflix',
  resources: ['stream'],
  types: ['movie'],
  idPrefixes: ['tt'],
  catalogs: []
}

const builder = new addonBuilder(manifest)

builder.defineStreamHandler(({ type, id }) => {
  const streams = load()
    .filter(item => item.imdbId === id)
    .map(item => ({
      name: 'Ariflix',
      title: item.label || '1080p',
      infoHash: item.infoHash,
      sources: [...item.trackers.map(t => 'tracker:' + t), 'dht:' + item.infoHash]
    }))
  return Promise.resolve({ streams })
})

// ---------- Painel para cadastrar ----------
const app = express()
app.use(express.json())

function auth(req, res, next) {
  if (!PASSWORD || req.get('x-password') === PASSWORD) return next()
  res.status(401).json({ error: 'Senha incorreta' })
}

app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'admin.html')))

// Busca o título no catálogo público do Stremio (Cinemeta) para achar o IMDb ID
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
  const { magnet, imdbId, name, label } = req.body || {}
  if (!magnet || !magnet.startsWith('magnet:')) return res.status(400).json({ error: 'Magnet link inválido' })
  if (!/^tt\d+$/.test(imdbId || '')) return res.status(400).json({ error: 'IMDb ID inválido (ex.: tt1234567)' })
  const { infoHash, trackers } = parseMagnet(magnet)
  if (!infoHash) return res.status(400).json({ error: 'Não achei o hash no magnet link' })
  const items = load()
  items.push({ imdbId, name: name || imdbId, label: label || '1080p', infoHash, trackers })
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
  console.log(`Ariflix rodando!\nPainel para cadastrar: http://127.0.0.1:${PORT}/admin`)
})
