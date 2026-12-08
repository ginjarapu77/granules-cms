import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { config } from './config.js'
import { httpError } from './errors.js'
import { buildNavigation, findByPrefix } from './catalog.js'
import {
  isPeriod,
  kindFromName,
  safeFilename,
  slugify,
  titleFromFilename,
  typeFromName,
  validateFile,
} from './files.js'
import { deleteKey, getJson, listAllObjects, moveObject, putBuffer, putJson, signedUrl } from './s3.js'

const INDEX_KEY = 'cms/index.json'
const NAV_KEY = 'cms/navigation.json'
const PAGES_KEY = 'cms/pages.json'
const USERS_KEY = 'cms/users.json'

export const PERMISSION_MODULES = [
  { key: 'investors/', label: 'Investors' },
  { key: 'media/', label: 'Media, News & Press' },
  { key: 'sustainability/', label: 'Sustainability & EHS' },
  { key: 'csr/', label: 'CSR' },
  { key: 'policies/', label: 'Corporate Policies' },
  { key: 'products/', label: 'Products' },
  { key: 'pages', label: 'Website Pages' },
]

const VALID_STATUSES = new Set(['draft', 'test', 'pending_prod', 'published'])

let records = new Map()
let categories = []
let pages = []
let users = []
let s3Available = false
const localFiles = new Map()
let hydrated = false
let ready = false
let chain = Promise.resolve()

function locked(work) {
  const run = chain.then(work, work)
  chain = run.then(() => {}, () => {})
  return run
}

function snapshot() {
  return [...records.values()].sort((a, b) => a.id.localeCompare(b.id))
}

async function safePutJson(key, value) {
  if (!s3Available) return
  await putJson(key, value)
}

async function persistRecords() {
  await safePutJson(INDEX_KEY, {
    version: 1,
    updatedAt: new Date().toISOString(),
    records: snapshot(),
  })
}

async function persistUsers() {
  await safePutJson(USERS_KEY, {
    version: 1,
    updatedAt: new Date().toISOString(),
    users,
  })
}

function skipObject(key) {
  if (key.startsWith('cms/') && !key.startsWith('cms/drafts/') && !key.startsWith('cms/test/')) return true
  return false
}

function parsePublicPath(relativeKey) {
  const parts = relativeKey.split('/')
  const filename = parts.pop()
  let year = null
  const folders = []
  for (const part of parts) {
    if (isPeriod(part)) year = /^FY/i.test(part) ? part.toUpperCase() : part
    else folders.push(part)
  }
  return {
    filename,
    year,
    folderPrefix: folders.length ? `${folders.join('/')}/` : '',
  }
}

function describe(key) {
  if (key.startsWith('cms/drafts/')) {
    return {
      filename: key.split('/').pop(),
      folderPrefix: '',
      year: null,
      status: 'draft',
    }
  }
  if (key.startsWith('cms/test/')) {
    const parsed = parsePublicPath(key.slice('cms/test/'.length))
    return { ...parsed, status: 'test' }
  }
  const parsed = parsePublicPath(key)
  return { ...parsed, status: 'published' }
}

function reconcile(existing, objects) {
  const byKey = new Map(existing.map((record) => [record.key, record]))
  const next = new Map()
  for (const object of objects) {
    if (skipObject(object.key)) continue
    const previous = byKey.get(object.key)
    if (previous) {
      const newer = !previous.fileUpdatedAt || new Date(object.lastModified) > new Date(previous.fileUpdatedAt)
      next.set(previous.id, {
        ...previous,
        size: object.size,
        contentType: previous.contentType || typeFromName(previous.filename),
        kind: kindFromName(previous.filename),
        fileUpdatedAt: object.lastModified,
        updatedAt: newer ? object.lastModified : previous.updatedAt,
      })
      continue
    }
    const described = describe(object.key)
    const id = crypto.createHash('sha256').update(object.key).digest('hex').slice(0, 16)
    next.set(id, {
      id,
      key: object.key,
      folderPrefix: described.folderPrefix,
      year: described.year,
      title: titleFromFilename(described.filename),
      description: '',
      filename: described.filename,
      contentType: typeFromName(described.filename),
      kind: kindFromName(described.filename),
      size: object.size,
      publicationDate: (object.lastModified || '').slice(0, 10),
      status: described.status,
      createdAt: object.lastModified,
      updatedAt: object.lastModified,
      fileUpdatedAt: object.lastModified,
    })
  }
  return next
}

async function reindex() {
  const objects = await listAllObjects()
  s3Available = true
  let existing = []
  if (!hydrated) {
    const index = await getJson(INDEX_KEY)
    existing = Array.isArray(index?.records) ? index.records : []
    const navigation = await getJson(NAV_KEY)
    categories = Array.isArray(navigation?.categories) ? navigation.categories : []
    const pageFile = await getJson(PAGES_KEY)
    pages = Array.isArray(pageFile?.pages) ? pageFile.pages : []
    const userFile = await getJson(USERS_KEY)
    users = Array.isArray(userFile?.users) ? userFile.users : []
    hydrated = true
  } else {
    existing = snapshot()
  }
  const next = reconcile(existing, objects)
  const previous = JSON.stringify([...existing].sort((a, b) => a.id.localeCompare(b.id)))
  const current = JSON.stringify(snapshotFrom(next))
  records = next
  if (previous !== current) {
    try {
      await persistRecords()
    } catch (error) {
      console.error(`Content index was not written to the bucket (${error.name || 'Error'}).`)
    }
  }
  return records.size
}

function snapshotFrom(map) {
  return [...map.values()].sort((a, b) => a.id.localeCompare(b.id))
}

export function isReady() {
  return ready
}

export async function init() {
  try {
    const count = await locked(() => reindex())
    ready = true
    console.log(`Indexed ${count} documents from s3://${config.bucket}`)
  } catch (error) {
    s3Available = false
    console.warn(`[Warning] S3 bucket sync skipped (${error.message}). Running with local in-memory store.`)
    ready = true
  }
}

export function refresh() {
  return locked(async () => {
    if (!s3Available) {
      try {
        const count = await reindex()
        return { documents: count, mode: 's3' }
      } catch {
        return { documents: records.size, mode: 'local' }
      }
    }
    const count = await reindex()
    return { documents: count, mode: 's3' }
  })
}

function isUserAdmin(user) {
  return !user || user.role === 'admin' || user.permissions?.includes('*')
}

function hasPrefixAccess(user, folderPrefix) {
  if (isUserAdmin(user)) return true
  if (!folderPrefix) return false
  return (user.permissions || []).some((perm) => perm !== 'pages' && folderPrefix.startsWith(perm))
}

function hasPageAccess(user) {
  if (isUserAdmin(user)) return true
  return (user.permissions || []).includes('pages')
}

function filterNavForUser(nodes, user) {
  if (isUserAdmin(user)) return nodes
  const perms = user.permissions || []
  const out = []
  for (const node of nodes) {
    if (node.route === '/pages') {
      if (hasPageAccess(user)) out.push(node)
      continue
    }
    const filteredChildren = filterNavForUser(node.children || [], user)
    if (node.prefix) {
      const allowed = perms.some((p) => p !== 'pages' && (node.prefix.startsWith(p) || p.startsWith(node.prefix)))
      if (allowed || filteredChildren.length > 0) {
        out.push({ ...node, children: filteredChildren })
      }
    } else if (filteredChildren.length > 0) {
      out.push({ ...node, children: filteredChildren })
    }
  }
  return out
}

function navigation(user) {
  const full = buildNavigation(snapshot(), categories, pages.length)
  return user ? filterNavForUser(full, user) : full
}

export function getNavigation(user) {
  return navigation(user)
}

function requireText(value, label, max) {
  const text = String(value || '').trim()
  if (!text) throw httpError(400, `Enter a ${label}.`)
  if (text.length > max) throw httpError(400, `${label} must be ${max} characters or fewer.`)
  return text
}

function optionalText(value, max) {
  const text = String(value || '').trim()
  if (text.length > max) throw httpError(400, `Keep this field to ${max} characters or fewer.`)
  return text
}

function normalizePrefix(prefix) {
  const value = String(prefix || '').trim()
  if (!/^([a-z0-9]+(?:-[a-z0-9]+)*)(\/[a-z0-9]+(?:-[a-z0-9]+)*)*\/$/.test(value)) {
    throw httpError(400, 'Choose a category for this document.')
  }
  if (value.startsWith('cms/')) throw httpError(400, 'Documents cannot be stored in the system folder.')
  return value
}

function normalizeYear(value) {
  const year = String(value || '').trim()
  if (!year) return null
  if (/^(19|20)\d{2}$/.test(year)) return year
  if (/^FY\d{2}-\d{2}$/i.test(year)) return year.toUpperCase()
  if (year.toLowerCase() === 'undated') return 'undated'
  throw httpError(400, 'Use a year such as 2026 or FY25-26.')
}

function normalizeDate(value) {
  const date = String(value || '').trim()
  if (!date) return ''
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpError(400, 'Use a publication date in YYYY-MM-DD format.')
  return date
}

function normalizeStatus(value, fallback, user) {
  let target = VALID_STATUSES.has(value) ? value : (fallback || 'draft')
  if (user && !isUserAdmin(user) && target === 'published') {
    throw httpError(403, 'Only Administrators can deploy directly to PROD. Deploy to Test or request PROD approval.')
  }
  return target
}

function assertSafeKey(key) {
  if (!key || key.startsWith('/') || key.includes('..') || key.includes('\\') || key.includes('\0')) {
    throw httpError(400, 'The document path is not valid.')
  }
}

function yearValue(year) {
  if (!year || year.toLowerCase() === 'undated') return -1
  const financial = /^FY(\d{2})/i.exec(year)
  if (financial) return 2000 + Number(financial[1])
  const numeric = Number(year)
  return Number.isFinite(numeric) ? numeric : 0
}

function keyTaken(key, exceptId) {
  for (const record of records.values()) {
    if (record.key === key && record.id !== exceptId) return true
  }
  return false
}

function publicKey(folderPrefix, year, filename) {
  return `${folderPrefix}${year ? `${year}/` : ''}${filename}`
}

function keyForStatus(status, id, folderPrefix, year, filename) {
  if (status === 'draft') return `cms/drafts/${id}/${filename}`
  if (status === 'test' || status === 'pending_prod') return `cms/test/${publicKey(folderPrefix, year, filename)}`
  return publicKey(folderPrefix, year, filename)
}

export function listContent(query, user) {
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20))
  const page = Math.max(1, Number(query.page) || 1)
  let rows = snapshot()
  if (user && !isUserAdmin(user)) {
    rows = rows.filter((record) => hasPrefixAccess(user, record.folderPrefix))
  }
  if (query.prefix) rows = rows.filter((record) => record.folderPrefix?.startsWith(query.prefix))
  if (query.q) {
    const needle = String(query.q).trim().toLowerCase()
    rows = rows.filter((record) => `${record.title} ${record.filename} ${record.description}`.toLowerCase().includes(needle))
  }
  const years = [...new Set(rows.map((record) => record.year).filter(Boolean))].sort((a, b) => yearValue(b) - yearValue(a) || String(a).localeCompare(String(b)))
  const types = [...new Set(rows.map((record) => record.kind))].sort()
  if (query.year) rows = rows.filter((record) => record.year === query.year)
  if (query.status) rows = rows.filter((record) => record.status === query.status)
  if (query.type) rows = rows.filter((record) => record.kind === query.type)
  rows.sort((a, b) => (b.publicationDate || '').localeCompare(a.publicationDate || '') || a.title.localeCompare(b.title))
  const total = rows.length
  const start = (page - 1) * pageSize
  return {
    items: rows.slice(start, start + pageSize),
    total,
    page,
    pageSize,
    facets: { years, types },
  }
}

export function listPublicContent(query) {
  const env = String(query.env || 'prod').toLowerCase()
  const allowedStatuses = env === 'test' ? new Set(['test', 'pending_prod', 'published']) : new Set(['published'])
  const pageSize = Math.min(1000, Math.max(1, Number(query.pageSize) || 20))
  const page = Math.max(1, Number(query.page) || 1)
  let rows = snapshot().filter((record) => allowedStatuses.has(record.status))
  if (query.prefix) rows = rows.filter((record) => record.folderPrefix?.startsWith(query.prefix))
  if (query.q) {
    const needle = String(query.q).trim().toLowerCase()
    rows = rows.filter((record) => `${record.title} ${record.filename} ${record.description}`.toLowerCase().includes(needle))
  }
  const years = [...new Set(rows.map((record) => record.year).filter(Boolean))].sort((a, b) => yearValue(b) - yearValue(a) || String(a).localeCompare(String(b)))
  const types = [...new Set(rows.map((record) => record.kind))].sort()
  if (query.year) rows = rows.filter((record) => record.year === query.year)
  if (query.type) rows = rows.filter((record) => record.kind === query.type)
  rows.sort((a, b) => (b.publicationDate || '').localeCompare(a.publicationDate || '') || a.title.localeCompare(b.title))
  const total = rows.length
  const start = (page - 1) * pageSize
  return {
    items: rows.slice(start, start + pageSize),
    total,
    page,
    pageSize,
    env,
    facets: { years, types },
  }
}

export function getContent(id, user) {
  const record = records.get(id)
  if (!record) throw httpError(404, 'That document was not found.')
  if (user && !hasPrefixAccess(user, record.folderPrefix)) {
    throw httpError(403, 'You do not have permission to access this category.')
  }
  return record
}

export function dashboard(user) {
  let all = snapshot()
  if (user && !isUserAdmin(user)) {
    all = all.filter((record) => hasPrefixAccess(user, record.folderPrefix))
  }
  const recent = [...all].sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || '')).slice(0, 8)
  const pendingRequests = all
    .filter((record) => record.status === 'pending_prod')
    .sort((a, b) => (b.prodRequestedAt || b.updatedAt || '').localeCompare(a.prodRequestedAt || a.updatedAt || ''))
  return {
    documents: all.length,
    published: all.filter((record) => record.status === 'published').length,
    test: all.filter((record) => record.status === 'test').length,
    pendingProd: pendingRequests.length,
    drafts: all.filter((record) => record.status === 'draft').length,
    pages: hasPageAccess(user) ? pages.length : 0,
    bucket: config.bucket,
    region: config.region,
    storageMode: s3Available ? 's3' : 'local',
    recent,
    pendingRequests,
  }
}

async function commitFile({ from, to, file, contentType, published }) {
  if (!s3Available) {
    if (file) {
      localFiles.set(to, { buffer: file.buffer, contentType })
      if (from && from !== to) localFiles.delete(from)
      return
    }
    if (from && from !== to) {
      const existing = localFiles.get(from)
      if (existing) {
        localFiles.set(to, existing)
        localFiles.delete(from)
      }
    }
    return
  }
  if (file && from === to) {
    await putBuffer(to, file.buffer, contentType, published)
    return
  }
  if (file) {
    await putBuffer(to, file.buffer, contentType, published)
    if (from) {
      try {
        await deleteKey(from)
      } catch (error) {
        await deleteKey(to).catch(() => {})
        throw error
      }
    }
    return
  }
  if (from && from !== to) await moveObject(from, to, contentType, published)
}

async function removeStorageKey(key) {
  if (!s3Available) {
    localFiles.delete(key)
    return
  }
  await deleteKey(key)
}

export function createContent(input, file, user) {
  return locked(async () => {
    validateFile(file)
    const title = requireText(input.title, 'title', 200)
    const folderPrefix = normalizePrefix(input.folderPrefix)
    if (user && !hasPrefixAccess(user, folderPrefix)) {
      throw httpError(403, 'You do not have permission to upload to this category.')
    }
    const year = normalizeYear(input.year)
    const status = normalizeStatus(input.status, 'draft', user)
    const publicationDate = normalizeDate(input.publicationDate) || new Date().toISOString().slice(0, 10)
    const description = optionalText(input.description, 5000)
    const filename = safeFilename(file.originalname)
    const id = crypto.randomBytes(8).toString('hex')
    const key = keyForStatus(status, id, folderPrefix, year, filename)
    if (keyTaken(key)) throw httpError(409, 'A file with this name already exists in the selected folder.')
    assertSafeKey(key)
    try {
      await commitFile({ from: '', to: key, file, contentType: typeFromName(filename), published: status === 'published' })
    } catch (error) {
      console.error(error)
      throw httpError(502, 'The document could not be saved to storage.')
    }
    const now = new Date().toISOString()
    const actor = user ? { email: user.email, name: user.name } : null
    const record = {
      id,
      key,
      folderPrefix,
      year,
      title,
      description,
      filename,
      contentType: typeFromName(filename),
      kind: kindFromName(filename),
      size: file.size,
      publicationDate,
      status,
      createdBy: actor,
      ...(status === 'test' ? { testDeployedAt: now, testDeployedBy: actor } : {}),
      ...(status === 'pending_prod' ? { prodRequestedAt: now, prodRequestedBy: actor } : {}),
      ...(status === 'published' ? { approvedAt: now, approvedBy: actor } : {}),
      createdAt: now,
      updatedAt: now,
      fileUpdatedAt: now,
    }
    const next = new Map(records)
    next.set(id, record)
    records = next
    await persistRecords()
    return record
  })
}

export function updateContent(id, input, file, user) {
  return locked(async () => {
    const current = records.get(id)
    if (!current) throw httpError(404, 'That document was not found.')
    if (user && !hasPrefixAccess(user, current.folderPrefix)) {
      throw httpError(403, 'You do not have permission to modify this document.')
    }
    if (file) validateFile(file)
    const title = input.title !== undefined ? requireText(input.title, 'title', 200) : current.title
    const description = input.description !== undefined ? optionalText(input.description, 5000) : current.description
    const publicationDate = input.publicationDate !== undefined
      ? (normalizeDate(input.publicationDate) || current.publicationDate)
      : current.publicationDate
    const status = normalizeStatus(input.status, current.status, user)
    const folderPrefix = input.folderPrefix !== undefined && input.folderPrefix !== ''
      ? normalizePrefix(input.folderPrefix)
      : current.folderPrefix
    if (!folderPrefix) throw httpError(400, 'Choose a category for this document.')
    if (user && !hasPrefixAccess(user, folderPrefix)) {
      throw httpError(403, 'You do not have permission to move documents to that category.')
    }
    const year = input.year !== undefined ? normalizeYear(input.year) : current.year
    const filename = file ? safeFilename(file.originalname) : current.filename
    const key = keyForStatus(status, id, folderPrefix, year, filename)
    if (keyTaken(key, id)) throw httpError(409, 'A file with this name already exists in the selected folder.')
    assertSafeKey(key)
    const contentType = file ? typeFromName(filename) : current.contentType
    try {
      await commitFile({
        from: current.key,
        to: key,
        file,
        contentType,
        published: status === 'published',
      })
    } catch (error) {
      console.error(error)
      throw httpError(502, 'The document could not be saved to storage.')
    }
    const now = new Date().toISOString()
    const actor = user ? { email: user.email, name: user.name } : null
    const record = {
      ...current,
      key,
      folderPrefix,
      year,
      title,
      description,
      filename,
      contentType,
      kind: kindFromName(filename),
      size: file ? file.size : current.size,
      publicationDate,
      status,
      ...(status === 'test' && current.status !== 'test' ? { testDeployedAt: now, testDeployedBy: actor } : {}),
      ...(status === 'pending_prod' && current.status !== 'pending_prod' ? { prodRequestedAt: now, prodRequestedBy: actor } : {}),
      ...(status === 'published' && current.status !== 'published' ? { approvedAt: now, approvedBy: actor } : {}),
      updatedAt: now,
      fileUpdatedAt: file || key !== current.key ? now : current.fileUpdatedAt,
    }
    const next = new Map(records)
    next.set(id, record)
    records = next
    await persistRecords()
    return record
  })
}

async function transitionRecords(ids, targetStatus, user, extra = {}) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw httpError(400, 'Select at least one document.')
  }
  const now = new Date().toISOString()
  const actor = user ? { email: user.email, name: user.name } : null
  const updated = []
  const next = new Map(records)

  for (const id of ids) {
    const current = next.get(id)
    if (!current) throw httpError(404, `Document ${id} was not found.`)
    if (user && !hasPrefixAccess(user, current.folderPrefix)) {
      throw httpError(403, `You do not have permission for "${current.title}".`)
    }
    if (!current.folderPrefix) {
      throw httpError(400, `Assign a category to "${current.title}" before deploying.`)
    }
    const key = keyForStatus(targetStatus, current.id, current.folderPrefix, current.year, current.filename)
    if (keyTaken(key, current.id)) {
      throw httpError(409, `A file named "${current.filename}" already exists in the target environment.`)
    }
    assertSafeKey(key)
    try {
      await commitFile({
        from: current.key,
        to: key,
        file: null,
        contentType: current.contentType,
        published: targetStatus === 'published',
      })
    } catch (error) {
      console.error(error)
      throw httpError(502, `Could not move "${current.title}" in storage.`)
    }
    const patch = {
      ...current,
      key,
      status: targetStatus,
      updatedAt: now,
      fileUpdatedAt: key !== current.key ? now : current.fileUpdatedAt,
    }
    if (targetStatus === 'test') {
      if (extra.reason !== undefined) {
        patch.prodRejectedAt = now
        patch.prodRejectedBy = actor
        patch.prodRejectedReason = optionalText(extra.reason, 400)
      } else {
        patch.testDeployedAt = now
        patch.testDeployedBy = actor
      }
    } else if (targetStatus === 'pending_prod') {
      patch.prodRequestedAt = now
      patch.prodRequestedBy = actor
      patch.prodRequestNote = optionalText(extra.note, 400)
      delete patch.prodRejectedReason
    } else if (targetStatus === 'published') {
      patch.approvedAt = now
      patch.approvedBy = actor
      delete patch.prodRejectedReason
    }
    next.set(current.id, patch)
    updated.push(patch)
  }

  records = next
  await persistRecords()
  return updated
}

export function deployToTest(ids, user) {
  return locked(() => transitionRecords(ids, 'test', user))
}

export function requestProdDeploy(ids, user, note) {
  return locked(() => transitionRecords(ids, 'pending_prod', user, { note }))
}

export function deployToProd(ids, user) {
  if (!isUserAdmin(user)) throw httpError(403, 'Only Administrators can deploy to PROD.')
  return locked(() => transitionRecords(ids, 'published', user))
}

export function rejectProdDeploy(ids, user, reason) {
  if (!isUserAdmin(user)) throw httpError(403, 'Only Administrators can review PROD requests.')
  return locked(() => transitionRecords(ids, 'test', user, { reason: reason || 'Returned to Test by Administrator' }))
}

export function removeContent(id, user) {
  return locked(async () => {
    const current = records.get(id)
    if (!current) throw httpError(404, 'That document was not found.')
    if (user && !hasPrefixAccess(user, current.folderPrefix)) {
      throw httpError(403, 'You do not have permission to delete this document.')
    }
    try {
      await removeStorageKey(current.key)
    } catch (error) {
      console.error(error)
      throw httpError(502, 'The document could not be deleted from storage.')
    }
    const next = new Map(records)
    next.delete(id)
    records = next
    await persistRecords()
  })
}

export async function contentUrl(id, download, user) {
  const record = getContent(id, user)
  if (!s3Available) {
    const token = jwt.sign({ id: record.id, purpose: 'file' }, config.jwtSecret, { expiresIn: '10m' })
    const url = `/api/content/${record.id}/raw?token=${encodeURIComponent(token)}${download ? '&disposition=attachment' : ''}`
    return { url, filename: record.filename, kind: record.kind, contentType: record.contentType }
  }
  try {
    const url = await signedUrl(record.key, {
      download,
      filename: record.filename,
      contentType: record.contentType,
    })
    return { url, filename: record.filename, kind: record.kind, contentType: record.contentType }
  } catch (error) {
    console.error(error)
    throw httpError(502, 'A preview link could not be created.')
  }
}

export function getLocalFileBuffer(id) {
  const record = records.get(id)
  if (!record) return null
  const file = localFiles.get(record.key)
  if (!file) return null
  return { ...file, filename: record.filename }
}

export function addCategory({ parentPrefix, name }, user) {
  return locked(async () => {
    const label = requireText(name, 'category name', 80)
    const slug = slugify(label)
    if (!slug || isPeriod(slug)) throw httpError(400, 'Choose a category name that is not a year.')
    const parent = parentPrefix ? normalizePrefix(parentPrefix) : ''
    if (user && !isUserAdmin(user)) {
      if (!parent || !hasPrefixAccess(user, parent)) {
        throw httpError(403, 'You do not have permission to add categories here.')
      }
    }
    const prefix = `${parent}${slug}/`
    const tree = navigation()
    if (findByPrefix(tree, prefix)) throw httpError(409, 'That category already exists.')
    if (parent && !findByPrefix(tree, parent)) throw httpError(400, 'The parent category was not found.')
    categories = [...categories, { name: label, slug, prefix, parentPrefix: parent }]
    await safePutJson(NAV_KEY, { categories })
    return { name: label, slug, prefix, parentPrefix: parent }
  })
}

export function listPages() {
  return [...pages].sort((a, b) => a.title.localeCompare(b.title))
}

export function getPage(slug) {
  const page = pages.find((item) => item.slug === slug)
  if (!page) throw httpError(404, 'That page was not found.')
  return page
}

export function savePage(input, user) {
  return locked(async () => {
    const title = requireText(input.title, 'title', 160)
    const slug = slugify(input.slug || title)
    if (!slug) throw httpError(400, 'Enter a page title.')
    const section = requireText(input.section || title, 'section', 80)
    const excerpt = optionalText(input.excerpt, 400)
    const body = String(input.body || '')
    if (body.length > 100000) throw httpError(400, 'Page content is too long.')
    const status = normalizeStatus(input.status, 'draft', user)
    const now = new Date().toISOString()
    const previous = pages.find((item) => item.slug === slug)
    const page = {
      slug,
      title,
      section,
      excerpt,
      body,
      status,
      createdAt: previous?.createdAt || now,
      updatedAt: now,
    }
    pages = [...pages.filter((item) => item.slug !== slug), page]
    await safePutJson(PAGES_KEY, { pages })
    return page
  })
}

export function removePage(slug) {
  return locked(async () => {
    if (!pages.some((item) => item.slug === slug)) throw httpError(404, 'That page was not found.')
    pages = pages.filter((item) => item.slug !== slug)
    await safePutJson(PAGES_KEY, { pages })
  })
}

// --- User & Permission Management ---

const VALID_PERMISSIONS = new Set(PERMISSION_MODULES.map((m) => m.key))

function sanitizeUser(user) {
  const { passwordHash, ...safe } = user
  return safe
}

function normalizePermissions(perms) {
  if (!Array.isArray(perms)) return []
  return [...new Set(perms.map((p) => String(p).trim()).filter((p) => VALID_PERMISSIONS.has(p)))]
}

export function listUsers() {
  return users.map(sanitizeUser).sort((a, b) => a.name.localeCompare(b.name))
}

export function findUserByEmail(email) {
  const target = String(email || '').trim().toLowerCase()
  return users.find((u) => u.email === target) || null
}

export function getUserById(id) {
  return users.find((u) => u.id === id) || null
}

export function createUser({ name, email, password, role, permissions, passwordHash }) {
  return locked(async () => {
    const cleanName = requireText(name, 'name', 80)
    const cleanEmail = requireText(email, 'email', 160).toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw httpError(400, 'Enter a valid email address.')
    }
    if (cleanEmail === config.adminEmail || users.some((u) => u.email === cleanEmail)) {
      throw httpError(409, 'An account with this email already exists.')
    }
    if (!passwordHash) throw httpError(400, 'Enter a password.')
    const cleanRole = role === 'admin' ? 'admin' : 'user'
    const cleanPerms = cleanRole === 'admin' ? ['*'] : normalizePermissions(permissions)
    if (cleanRole === 'user' && cleanPerms.length === 0) {
      throw httpError(400, 'Select at least one module permission for this user.')
    }
    const now = new Date().toISOString()
    const user = {
      id: crypto.randomBytes(8).toString('hex'),
      name: cleanName,
      email: cleanEmail,
      passwordHash,
      role: cleanRole,
      permissions: cleanPerms,
      active: true,
      createdAt: now,
      updatedAt: now,
    }
    users = [...users, user]
    await persistUsers()
    return sanitizeUser(user)
  })
}

export function updateUser(id, { name, role, permissions, active, passwordHash }) {
  return locked(async () => {
    const index = users.findIndex((u) => u.id === id)
    if (index === -1) throw httpError(404, 'User not found.')
    const current = users[index]
    const cleanName = name !== undefined ? requireText(name, 'name', 80) : current.name
    const cleanRole = role !== undefined ? (role === 'admin' ? 'admin' : 'user') : current.role
    const cleanPerms = cleanRole === 'admin'
      ? ['*']
      : permissions !== undefined
        ? normalizePermissions(permissions)
        : current.permissions
    if (cleanRole === 'user' && cleanPerms.length === 0) {
      throw httpError(400, 'Select at least one module permission for this user.')
    }
    const updated = {
      ...current,
      name: cleanName,
      role: cleanRole,
      permissions: cleanPerms,
      active: active !== undefined ? Boolean(active) : current.active,
      ...(passwordHash ? { passwordHash } : {}),
      updatedAt: new Date().toISOString(),
    }
    users = [...users.slice(0, index), updated, ...users.slice(index + 1)]
    await persistUsers()
    return sanitizeUser(updated)
  })
}

export function deleteUser(id) {
  return locked(async () => {
    if (!users.some((u) => u.id === id)) throw httpError(404, 'User not found.')
    users = users.filter((u) => u.id !== id)
    await persistUsers()
  })
}
