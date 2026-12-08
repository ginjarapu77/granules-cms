import { Router } from 'express'
import jwt from 'jsonwebtoken'
import multer from 'multer'
import {
  canAccessPages,
  hashPassword,
  login,
  requireAdmin,
  requireAuth,
} from './auth.js'
import { config } from './config.js'
import { httpError } from './errors.js'
import { MAX_BYTES } from './files.js'
import {
  PERMISSION_MODULES,
  addCategory,
  contentUrl,
  createContent,
  createUser,
  dashboard,
  deleteUser,
  deployToProd,
  deployToTest,
  getContent,
  getLocalFileBuffer,
  getNavigation,
  getPage,
  isReady,
  listContent,
  listPages,
  listPublicContent,
  listUsers,
  refresh,
  rejectProdDeploy,
  removeContent,
  removePage,
  requestProdDeploy,
  savePage,
  updateContent,
  updateUser,
} from './store.js'

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES },
})

function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)
}

function withFile(handler) {
  return (req, res, next) => {
    upload.single('file')(req, res, (error) => {
      if (!error) return wrap(handler)(req, res, next)
      if (error.code === 'LIMIT_FILE_SIZE') return next(httpError(400, 'Files must be 50 MB or smaller.'))
      return next(httpError(400, 'The file could not be uploaded.'))
    })
  }
}

function ready(req, res, next) {
  if (!isReady()) return res.status(503).json({ error: 'The content index is still loading.' })
  return next()
}

function requirePagesAccess(req, res, next) {
  if (!canAccessPages(req.user)) {
    return res.status(403).json({ error: 'You do not have permission to manage Website Pages.' })
  }
  return next()
}

export const router = Router()

router.get('/health', (req, res) => {
  res.json({ ok: true, ready: isReady() })
})

router.post('/auth/login', wrap(async (req, res) => {
  const result = login(req.body?.email, req.body?.password, req.ip || 'local')
  res.json(result)
}))

router.get('/auth/me', requireAuth, (req, res) => {
  res.json({
    id: req.user.id,
    email: req.user.email,
    name: req.user.name,
    role: req.user.role || 'admin',
    permissions: req.user.permissions || ['*'],
  })
})

// Local fallback file preview/download (when S3 credentials are not configured)
router.get('/content/:id/raw', ready, (req, res) => {
  const token = String(req.query.token || '')
  if (!token) return res.status(401).json({ error: 'Missing file token.' })
  try {
    const decoded = jwt.verify(token, config.jwtSecret)
    if (decoded.purpose !== 'file' || decoded.id !== req.params.id) {
      return res.status(403).json({ error: 'Invalid file token.' })
    }
  } catch {
    return res.status(401).json({ error: 'File preview link expired.' })
  }
  const file = getLocalFileBuffer(req.params.id)
  if (!file) return res.status(404).json({ error: 'Local file not found.' })
  const disp = req.query.disposition === 'attachment' ? 'attachment' : 'inline'
  res.setHeader('Content-Type', file.contentType || 'application/octet-stream')
  res.setHeader('Content-Disposition', `${disp}; filename="${file.filename}"`)
  res.send(file.buffer)
})

// Public read-only endpoints (used by granulesindia.com PROD & Amplify Test/Staging)
router.get('/public/documents', ready, wrap(async (req, res) => {
  res.json(listPublicContent(req.query))
}))

router.get('/public/index', ready, wrap(async (req, res) => {
  const result = listPublicContent({ pageSize: 1000, env: req.query.env || 'prod' })
  res.json({
    version: 1,
    env: result.env,
    records: result.items,
    total: result.total,
    navigation: getNavigation(),
  })
}))

router.get('/public/navigation', ready, wrap(async (req, res) => {
  res.json({ tree: getNavigation() })
}))

router.get('/public/pages/:slug', ready, wrap(async (req, res) => {
  const page = getPage(req.params.slug)
  const env = String(req.query.env || 'prod').toLowerCase()
  const allowed = env === 'test' ? ['test', 'pending_prod', 'published'] : ['published']
  if (!allowed.includes(page.status)) {
    return res.status(404).json({ error: 'Page not found or not deployed' })
  }
  res.json(page)
}))

router.use(requireAuth, ready)

router.get('/dashboard', wrap(async (req, res) => {
  res.json(dashboard(req.user))
}))

router.get('/navigation', wrap(async (req, res) => {
  res.json({ tree: getNavigation(req.user) })
}))

router.post('/navigation', wrap(async (req, res) => {
  const category = await addCategory({
    parentPrefix: req.body?.parentPrefix || '',
    name: req.body?.name,
  }, req.user)
  res.status(201).json(category)
}))

router.post('/sync', wrap(async (req, res) => {
  res.json(await refresh())
}))

router.get('/content', wrap(async (req, res) => {
  res.json(listContent(req.query, req.user))
}))

router.post('/content', withFile(async (req, res) => {
  const record = await createContent(req.body || {}, req.file, req.user)
  res.status(201).json(record)
}))

router.get('/content/:id', wrap(async (req, res) => {
  res.json(getContent(req.params.id, req.user))
}))

router.get('/content/:id/url', wrap(async (req, res) => {
  res.json(await contentUrl(req.params.id, req.query.disposition === 'attachment', req.user))
}))

router.put('/content/:id', withFile(async (req, res) => {
  res.json(await updateContent(req.params.id, req.body || {}, req.file, req.user))
}))

router.delete('/content/:id', wrap(async (req, res) => {
  await removeContent(req.params.id, req.user)
  res.json({ ok: true })
}))

// Deployment workflow endpoints
router.post('/content/:id/deploy-test', wrap(async (req, res) => {
  const [record] = await deployToTest([req.params.id], req.user)
  res.json(record)
}))

router.post('/content/:id/request-prod', wrap(async (req, res) => {
  const [record] = await requestProdDeploy([req.params.id], req.user, req.body?.note || '')
  res.json(record)
}))

router.post('/content/:id/deploy-prod', requireAdmin, wrap(async (req, res) => {
  const [record] = await deployToProd([req.params.id], req.user)
  res.json(record)
}))

router.post('/content/:id/reject-prod', requireAdmin, wrap(async (req, res) => {
  const [record] = await rejectProdDeploy([req.params.id], req.user, req.body?.reason || '')
  res.json(record)
}))

router.post('/deploy/test', wrap(async (req, res) => {
  const items = await deployToTest(req.body?.ids, req.user)
  res.json({ items, count: items.length })
}))

router.post('/deploy/request-prod', wrap(async (req, res) => {
  const items = await requestProdDeploy(req.body?.ids, req.user, req.body?.note || '')
  res.json({ items, count: items.length })
}))

router.post('/deploy/prod', requireAdmin, wrap(async (req, res) => {
  const items = await deployToProd(req.body?.ids, req.user)
  res.json({ items, count: items.length })
}))

router.post('/deploy/reject-prod', requireAdmin, wrap(async (req, res) => {
  const items = await rejectProdDeploy(req.body?.ids, req.user, req.body?.reason || '')
  res.json({ items, count: items.length })
}))

// Website Pages (requires 'pages' permission or Admin)
router.get('/pages', requirePagesAccess, wrap(async (req, res) => {
  res.json({ pages: listPages() })
}))

router.get('/pages/:slug', requirePagesAccess, wrap(async (req, res) => {
  res.json(getPage(req.params.slug))
}))

router.put('/pages/:slug', requirePagesAccess, wrap(async (req, res) => {
  const saved = await savePage({ ...req.body, slug: req.params.slug }, req.user)
  res.json(saved)
}))

router.delete('/pages/:slug', requireAdmin, wrap(async (req, res) => {
  await removePage(req.params.slug)
  res.json({ ok: true })
}))

// User & Permission Management (Admin only)
router.get('/users', requireAdmin, wrap(async (req, res) => {
  res.json({ users: listUsers(), modules: PERMISSION_MODULES })
}))

router.post('/users', requireAdmin, wrap(async (req, res) => {
  const password = String(req.body?.password || '')
  if (password.length < 6) throw httpError(400, 'Password must be at least 6 characters.')
  const created = await createUser({
    name: req.body?.name,
    email: req.body?.email,
    role: req.body?.role,
    permissions: req.body?.permissions,
    passwordHash: hashPassword(password),
  })
  res.status(201).json(created)
}))

router.put('/users/:id', requireAdmin, wrap(async (req, res) => {
  const password = req.body?.password ? String(req.body.password) : ''
  if (password && password.length < 6) throw httpError(400, 'Password must be at least 6 characters.')
  const updated = await updateUser(req.params.id, {
    name: req.body?.name,
    role: req.body?.role,
    permissions: req.body?.permissions,
    active: req.body?.active,
    passwordHash: password ? hashPassword(password) : undefined,
  })
  res.json(updated)
}))

router.delete('/users/:id', requireAdmin, wrap(async (req, res) => {
  await deleteUser(req.params.id)
  res.json({ ok: true })
}))
