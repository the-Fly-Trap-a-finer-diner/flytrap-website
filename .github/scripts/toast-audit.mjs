#!/usr/bin/env node
// Daily audit: does the live site show what Toast says, right now?
//
// Every other check in this repo trusts the sync. toast-sync and specials-sync
// pull Toast and decide whether anything changed; post-deploy verify proves the
// deployed commit is live; site health proves the page renders. None of them
// asks the end-to-end question a customer would: is the special on the website
// the special in Toast?
//
// That gap is real. On 2026-12-18 two specials' photos were attached to each
// other's items, downloaded, then corrected in Toast. The sync compared names,
// prices and descriptions, saw nothing, and every check stayed green while the
// site showed the congee photo on the bhurji for two days (#165). A check that
// reuses the sync's own idea of "changed" cannot catch the sync's blind spots,
// so this file deliberately shares no code with the sync scripts. It rebuilds
// what the site should show from the business rules written in
// docs/SPECIALS_SYNC.md and docs/TOAST_MENU_SYNC.md, and compares that with the
// files the live site actually serves, photos byte for byte.
//
// It also compares the live site with the checked-out commit (main), so the
// workflow knows where the fix is:
//   Toast != main  -> run the Toast sync (main is wrong)
//   live  != main  -> redeploy (main is right, the site is behind it)
//
// Read only. It never writes to the repo, and makes one Toast /menus call.
//
// Exit codes: 0 = live site matches Toast; 1 = differences found;
//             2 = could not audit (Toast or the site unreachable, creds absent).
//
// Offline (no network), for tests and local runs:
//   AUDIT_TOAST_FIXTURE=<menus.json>  AUDIT_LIVE_DIR=<dir with data.js etc.>
//   AUDIT_IMAGE_DIR=<dir>  (Toast image URL basename -> file in this dir)

import { readFile, appendFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve, join } from 'node:path'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..')

const HOST = process.env.TOAST_HOSTNAME || 'https://ws-api.toasttab.com'
const SITE_URL = (process.env.SITE_URL || 'https://theflytrapferndale.com').replace(/\/+$/, '')

// The restaurant's conventions, same env names and defaults as the sync so a
// rename in Toast is configured once.
export const DEFAULTS = {
  specialsGroup: process.env.TOAST_SPECIALS_GROUP || 'Weekly Specials',
  vegMarker: process.env.TOAST_VEG_MARKER || '(v)',
  soupItem: process.env.TOAST_SOUP_ITEM || "Soup O' The Day",
  cupItem: process.env.TOAST_SOUP_CUP_ITEM || 'Cup of Soup',
  bowlItem: process.env.TOAST_SOUP_BOWL_ITEM || 'Bowl of Soup',
  muffinItem: process.env.TOAST_MUFFIN_ITEM || 'Muffin',
  excludeGroups: (process.env.TOAST_EXCLUDE_GROUPS || 'Weekly Specials,SWAT! Sauce,WHAM! Jam,Fly Trap Swag')
    .split(',').map((s) => s.trim()).filter(Boolean),
}

// ------------------------------------------------------------------ helpers

// Compare text the way a reader would: whitespace runs and invisible control
// characters do not count, everything else does.
export function norm(v) {
  return String(v == null ? '' : v)
    .replace(/\s+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .trim()
}

// Prices as cents, so 13.95, "13.95" and "$13.95" are the same and "" is null.
export function cents(v) {
  if (v == null || v === '') return null
  const n = Number(String(v).replace(/^\$+/, '').trim())
  return Number.isFinite(n) ? Math.round(n * 100) : null
}

const money = (c) => (c == null ? '(none)' : `$${(c / 100).toFixed(2)}`)
const lc = (s) => String(s || '').toLowerCase()

// Every item in the menu tree, in the order a depth-first reader meets them:
// each group's own items, then its subgroups.
function eachItem(payload, fn) {
  const walk = (g) => {
    if (!g) return
    for (const it of g.menuItems || []) fn(it, g)
    for (const sub of g.menuGroups || []) walk(sub)
  }
  for (const m of payload.menus || []) for (const g of m.menuGroups || []) walk(g)
}

function firstItemNamed(payload, needle) {
  const want = lc(needle)
  let hit = null
  eachItem(payload, (it) => { if (!hit && lc(it.name).includes(want)) hit = it })
  return hit
}

function groupNamed(payload, name) {
  let hit = null
  const walk = (g) => {
    if (!g || hit) return
    if (g.name === name) { hit = g; return }
    for (const sub of g.menuGroups || []) walk(sub)
  }
  for (const m of payload.menus || []) for (const g of m.menuGroups || []) walk(g)
  return hit
}

// A soup size option ("Cup", "Bowl") on an item, inline or by reference.
function sizeUpcharge(payload, item, needle) {
  const want = lc(needle)
  const groups = []
  const ref = (map, k) => (map && k != null ? map[k] ?? map[String(k)] : null)
  for (const g of item.modifierGroups || item.modifiers || []) if (g && typeof g === 'object') groups.push(g)
  for (const k of item.modifierGroupReferences || []) {
    const g = ref(payload.modifierGroupReferences, k)
    if (g) groups.push(g)
  }
  for (const g of groups) {
    const opts = []
    for (const o of g.modifierOptions || g.options || g.items || g.modifiers || []) if (o && typeof o === 'object') opts.push(o)
    for (const k of g.modifierOptionReferences || []) {
      const o = ref(payload.modifierOptionReferences, k)
      if (o) opts.push(o)
    }
    const o = opts.find((x) => lc(x.name).includes(want) && x.price != null)
    if (o) return Number(o.price)
  }
  return null
}

// ----------------------------------------------------- what Toast says is true

// What the site should show, built from a Toast /menus payload.
//
// Rules (docs/SPECIALS_SYNC.md): a special is any named item in the specials
// group that is not the soup or the muffin and has a price above $0. Its veg
// marker is dropped from the description. A Toast photo is optional. The soup
// and muffin are the first items anywhere in the menu whose names contain the
// configured words; an absent one is left alone on the site. The standing menu
// (docs/TOAST_MENU_SYNC.md) is every group with items, except the excluded ones.
export function expectedFromToast(payload, opts = DEFAULTS) {
  const o = { ...DEFAULTS, ...opts }
  const notes = []

  const group = groupNamed(payload, o.specialsGroup)
  if (!group) throw new Error(`Toast has no "${o.specialsGroup}" group, so the specials cannot be audited.`)
  const soupWords = [o.soupItem, o.cupItem, o.bowlItem].map(lc)
  const specials = []
  for (const it of group.menuItems || []) {
    const name = norm(it.name)
    if (!name) continue
    if (soupWords.some((w) => w && lc(name).includes(w))) continue
    if (o.muffinItem && lc(name).includes(lc(o.muffinItem))) continue
    const price = cents(it.price)
    if (!price || price <= 0) continue
    specials.push({
      name,
      desc: norm(String(it.description || '').split(o.vegMarker).join('')),
      price,
      image: it.image || null,
    })
  }

  let soup = null
  const soupItem = firstItemNamed(payload, o.soupItem)
  if (soupItem) {
    const available = soupItem.outOfStock !== true
    const flavor = norm(soupItem.description)
    soup = { available, flavor: flavor || null }
    if (!available) {
      soup.cup = null
      soup.bowl = null
    } else {
      const base = soupItem.price == null ? null : Number(soupItem.price)
      const cup = sizeUpcharge(payload, soupItem, 'cup')
      const bowl = sizeUpcharge(payload, soupItem, 'bowl')
      soup.cup = base == null ? null : cents(base + (cup || 0))
      if (bowl != null && base != null) soup.bowl = cents(base + bowl)
      else {
        const bowlItem = firstItemNamed(payload, o.bowlItem)
        soup.bowl = bowlItem ? cents(bowlItem.price) : null
      }
    }
  } else if (firstItemNamed(payload, o.cupItem) || firstItemNamed(payload, o.bowlItem)) {
    notes.push('Toast uses the old separate Cup/Bowl soup items; the soup card was not audited.')
  }

  let muffin = null
  const muffinItem = firstItemNamed(payload, o.muffinItem)
  if (muffinItem) {
    const flavor = norm(muffinItem.description)
    const price = cents(muffinItem.price)
    if (flavor || price != null) muffin = { flavor: flavor || null, price }
  }

  const menu = []
  const walk = (g) => {
    if (!g || o.excludeGroups.includes(g.name)) return
    for (const it of g.menuItems || []) {
      menu.push({
        cat: g.name,
        name: norm(it.name),
        desc: norm(String(it.description || '').split(o.vegMarker).join('')),
        price: cents(it.price),
        img: it.image || null,
      })
    }
    for (const sub of g.menuGroups || []) walk(sub)
  }
  for (const m of payload.menus || []) for (const g of m.menuGroups || []) walk(g)

  return { specials, soup, muffin, menu, notes }
}

// ------------------------------------------------- what the site actually serves

// A double-quoted field out of an object-literal snippet, decoded. The served
// data.js is never executed: it is a file off the public internet.
function field(objText, key) {
  const m = new RegExp(`\\b${key}:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(objText)
  if (!m) return null
  try { return JSON.parse(`"${m[1]}"`) } catch { return m[1] }
}
function bool(objText, key) {
  const m = new RegExp(`\\b${key}:\\s*(true|false)\\b`).exec(objText)
  return m ? m[1] === 'true' : null
}

// The specials, soup and muffin a data.js carries.
export function parseDataJs(text) {
  const start = text.indexOf('/* SPECIALS:START */')
  const end = text.indexOf('/* SPECIALS:END */')
  if (start < 0 || end < 0) throw new Error('data.js has no SPECIALS markers')
  const block = text.slice(start, end)
  const specials = []
  for (const m of block.matchAll(/\{\s*id:\s*"special-\d+"[^\n]*\}/g)) {
    specials.push({
      name: norm(field(m[0], 'name')),
      desc: norm(field(m[0], 'desc')),
      price: cents(field(m[0], 'price')),
      photo: field(m[0], 'photo') || '',
    })
  }
  const obj = (key) => {
    const m = new RegExp(`\\b${key}:\\s*\\{[^}]*\\}`).exec(text)
    return m ? m[0] : null
  }
  const s = obj('soupSpecial')
  const f = obj('muffinSpecial')
  return {
    specials,
    soup: s ? { available: bool(s, 'available') !== false, flavor: norm(field(s, 'flavor')) || null, cup: cents(field(s, 'cup')), bowl: cents(field(s, 'bowl')) } : null,
    muffin: f ? { flavor: norm(field(f, 'flavor')) || null, price: cents(field(f, 'price')) } : null,
  }
}

// The standing menu a menu.json carries, with category ids mapped back to titles.
export function parseMenuJson(text) {
  const j = JSON.parse(text)
  const titles = new Map((j.categories || []).map((c) => [c.id, c.title]))
  return (j.items || []).map((it) => ({
    cat: titles.get(it.cat) || it.cat,
    name: norm(it.nm),
    desc: norm(it.desc),
    price: cents(it.price),
    img: it.img || null,
  }))
}

// --------------------------------------------------------------- comparison

// Differences between what Toast says and one copy of the site (live or main).
// `site` = { data: parseDataJs(...), menu: parseMenuJson(...) }.
// `photoMatches(special, sitePhotoPath)` resolves to true / false / null
// (null = could not compare, which is reported but not counted as drift).
export async function compare(expected, site, photoMatches) {
  const diffs = []
  const add = (area, what) => diffs.push({ area, what })

  // Specials, matched by name. Order on the page is not audited.
  const live = new Map()
  for (const s of site.data.specials) live.set(s.name, s)
  const want = new Map(expected.specials.map((s) => [s.name, s]))
  for (const s of expected.specials) {
    const l = live.get(s.name)
    if (!l) { add('specials', `"${s.name}" is in Toast but not on the site`); continue }
    if (l.price !== s.price) add('specials', `"${s.name}" price: site ${money(l.price)}, Toast ${money(s.price)}`)
    if (l.desc !== s.desc) add('specials', `"${s.name}" description differs from Toast`)
    if (s.image && !l.photo) add('photos', `"${s.name}" has a photo in Toast but none on the site`)
    else if (!s.image && l.photo) add('photos', `"${s.name}" shows a photo the Toast item no longer has`)
    else if (s.image && l.photo) {
      const same = await photoMatches(s, l.photo)
      if (same === false) add('photos', `"${s.name}" photo on the site is not the photo in Toast`)
      else if (same === null) add('note', `"${s.name}" photo could not be compared`)
    }
  }
  if (expected.specials.length) {
    for (const l of site.data.specials) if (!want.has(l.name)) add('specials', `"${l.name}" is on the site but no longer in Toast`)
  } else if (site.data.specials.length) {
    // The sync never blanks the specials (by design), so an empty Toast group
    // leaves last week's cards up. Worth knowing; not something a re-sync fixes.
    add('note', `Toast's specials group has no publishable specials, so the site keeps showing ${site.data.specials.length} older one(s) by design`)
  }

  // Soup and muffin. Absent in Toast = left alone on the site, so not audited.
  const es = expected.soup, ls = site.data.soup
  if (es && ls) {
    if (es.available !== ls.available) add('soup', `soup: site says ${ls.available ? 'available' : 'out'}, Toast says ${es.available ? 'available' : 'out'}`)
    if (es.flavor && es.flavor !== ls.flavor) add('soup', `soup flavor: site "${ls.flavor || ''}", Toast "${es.flavor}"`)
    if (es.cup !== ls.cup) add('soup', `soup cup price: site ${money(ls.cup)}, Toast ${money(es.cup)}`)
    if (es.bowl !== ls.bowl) add('soup', `soup bowl price: site ${money(ls.bowl)}, Toast ${money(es.bowl)}`)
  }
  const em = expected.muffin, lm = site.data.muffin
  if (em && lm) {
    if (em.flavor && em.flavor !== lm.flavor) add('muffin', `muffin flavor: site "${lm.flavor || ''}", Toast "${em.flavor}"`)
    if (em.price != null && em.price !== lm.price) add('muffin', `muffin price: site ${money(lm.price)}, Toast ${money(em.price)}`)
  }

  // Standing menu, matched by category + name.
  if (site.menu) {
    const key = (i) => `${i.cat} / ${i.name}`
    const lmap = new Map(site.menu.map((i) => [key(i), i]))
    const emap = new Map(expected.menu.map((i) => [key(i), i]))
    for (const [k, e] of emap) {
      const l = lmap.get(k)
      if (!l) { add('menu', `${k} is in Toast but not on the site`); continue }
      if (l.price !== e.price) add('menu', `${k} price: site ${money(l.price)}, Toast ${money(e.price)}`)
      if (l.desc !== e.desc) add('menu', `${k} description differs from Toast`)
      if (l.img !== e.img) add('menu', `${k} photo differs from Toast`)
    }
    for (const k of lmap.keys()) if (!emap.has(k)) add('menu', `${k} is on the site but no longer in Toast`)
  }

  return diffs
}

export const isDrift = (diffs) => diffs.some((d) => d.area !== 'note')

// ------------------------------------------------------------------ fetching

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function toastFetch(url, opts) {
  for (let attempt = 1; ; attempt++) {
    const r = await fetch(url, opts)
    if ((r.status !== 429 && r.status < 500) || attempt >= 4) return r
    await sleep(Math.min(15000, 1000 * 2 ** attempt))
  }
}

async function pullToast() {
  if (process.env.AUDIT_TOAST_FIXTURE) return JSON.parse(await readFile(process.env.AUDIT_TOAST_FIXTURE, 'utf8'))
  const { TOAST_CLIENT_ID: id, TOAST_CLIENT_SECRET: secret, TOAST_RESTAURANT_GUID: guid } = process.env
  if (!id || !secret || !guid) throw new Error('Toast credentials are not configured.')
  const auth = await toastFetch(`${HOST}/authentication/v1/authentication/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: id, clientSecret: secret, userAccessType: 'TOAST_MACHINE_CLIENT' }),
  })
  if (!auth.ok) throw new Error(`Toast auth failed (${auth.status})`)
  const j = await auth.json()
  const token = j?.token?.accessToken || j?.accessToken
  if (!token) throw new Error('Toast auth returned no token')
  const r = await toastFetch(`${HOST}/menus/v2/menus`, {
    headers: { Authorization: `Bearer ${token}`, 'Toast-Restaurant-External-ID': guid },
  })
  if (!r.ok) throw new Error(`Toast /menus failed (${r.status})`)
  return r.json()
}

// Live files, with a cache-buster so a just-finished deploy is not hidden
// behind the CDN's copy of the previous one.
const BUST = `audit=${Date.now()}`
async function getLive(path, { binary = false } = {}) {
  if (process.env.AUDIT_LIVE_DIR) {
    try { return await readFile(join(process.env.AUDIT_LIVE_DIR, path), binary ? undefined : 'utf8') } catch { return null }
  }
  const r = await fetch(`${SITE_URL}/${path}?${BUST}`, { redirect: 'follow' })
  if (!r.ok) return null
  return binary ? Buffer.from(await r.arrayBuffer()) : r.text()
}

async function getRepo(path, { binary = false } = {}) {
  try { return await readFile(resolve(REPO_ROOT, path), binary ? undefined : 'utf8') } catch { return null }
}

const toastImages = new Map()
async function getToastImage(url) {
  if (toastImages.has(url)) return toastImages.get(url)
  let bytes = null
  if (process.env.AUDIT_IMAGE_DIR) {
    try { bytes = await readFile(join(process.env.AUDIT_IMAGE_DIR, url.split('/').pop())) } catch { bytes = null }
  } else {
    try {
      const r = await fetch(url)
      if (r.ok) bytes = Buffer.from(await r.arrayBuffer())
    } catch { bytes = null }
  }
  toastImages.set(url, bytes)
  return bytes
}

const photoCheck = (getter) => async (special, path) => {
  const [want, have] = [await getToastImage(special.image), await getter(path, { binary: true })]
  if (!want) return null
  if (!have) return false
  return Buffer.from(want).equals(Buffer.from(have))
}

// ---------------------------------------------------------------------- main

async function main() {
  const lines = [`## Daily Toast audit: ${SITE_URL}`, '']
  const out = { status: 'error', needs_sync: 'false', needs_deploy: 'false' }
  let code = 2
  try {
    const expected = expectedFromToast(await pullToast())

    const liveData = await getLive('data.js')
    const liveMenu = await getLive('assets/menu.json')
    if (liveData == null) throw new Error('could not fetch the live data.js')
    const live = { data: parseDataJs(liveData), menu: liveMenu == null ? null : parseMenuJson(liveMenu) }
    const repoData = await getRepo('data.js')
    const repoMenu = await getRepo('assets/menu.json')
    const repo = { data: parseDataJs(repoData), menu: repoMenu == null ? null : parseMenuJson(repoMenu) }

    const liveDiffs = await compare(expected, live, photoCheck(getLive))
    const repoDiffs = await compare(expected, repo, photoCheck(getRepo))

    // Is the live site serving main? Same files, byte for byte.
    const behind = []
    if (liveData !== repoData) behind.push('data.js')
    if (liveMenu != null && repoMenu != null && liveMenu !== repoMenu) behind.push('assets/menu.json')
    for (const s of repo.data.specials) {
      if (!s.photo) continue
      const [a, b] = [await getLive(s.photo, { binary: true }), await getRepo(s.photo, { binary: true })]
      if (!a || !b || !Buffer.from(a).equals(Buffer.from(b))) behind.push(s.photo)
    }

    const drift = isDrift(liveDiffs) || behind.length > 0
    out.status = drift ? 'drift' : 'ok'
    out.needs_sync = String(isDrift(repoDiffs))
    out.needs_deploy = String(behind.length > 0)
    code = drift ? 1 : 0

    lines.push(drift ? '**The live site does not match Toast.**' : '**The live site matches Toast.**', '')
    lines.push(
      `- Specials checked: ${expected.specials.length}, soup: ${expected.soup ? 'yes' : 'no'}, muffin: ${expected.muffin ? 'yes' : 'no'}, menu items: ${expected.menu.length}`,
      `- Main matches Toast: ${out.needs_sync === 'true' ? 'no, the Toast sync needs to run' : 'yes'}`,
      `- Live site serves main: ${behind.length ? `no, behind on ${behind.join(', ')}` : 'yes'}`,
      ''
    )
    const shown = [...liveDiffs, ...expected.notes.map((n) => ({ area: 'note', what: n }))]
    if (shown.length) {
      lines.push('| Area | Difference (live site vs Toast) |', '| --- | --- |')
      for (const d of shown.slice(0, 40)) lines.push(`| ${d.area} | ${d.what.replace(/\|/g, '\\|')} |`)
      if (shown.length > 40) lines.push(`| | ...and ${shown.length - 40} more |`)
    }
  } catch (err) {
    lines.push(`**Could not audit:** ${String(err.message || err).slice(0, 300)}`)
  }

  const report = lines.join('\n')
  console.log(report)
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, report + '\n')
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT,
      Object.entries(out).map(([k, v]) => `${k}=${v}\n`).join('') +
      `summary<<AUDIT_EOF\n${report}\nAUDIT_EOF\n`)
  }
  process.exitCode = code
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((e) => { console.error(String(e?.stack || e)); process.exit(2) })
}
