import crypto from 'crypto'
import jwt from 'jsonwebtoken'
import { config } from './config.js'
import { httpError } from './errors.js'
import { findUserByEmail, getUserById } from './store.js'

const attempts = new Map()

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest()
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex')
  return `${salt}:${hash}`
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored || '').split(':')
  if (!salt || !hash) return false
  const derived = crypto.scryptSync(String(password || ''), salt, 64)
  const target = Buffer.from(hash, 'hex')
  if (derived.length !== target.length) return false
  return crypto.timingSafeEqual(derived, target)
}

function tooManyAttempts(ip) {
  const now = Date.now()
  const recent = (attempts.get(ip) || []).filter((time) => now - time < 10 * 60 * 1000)
  attempts.set(ip, recent)
  return recent.length >= 8
}

export function login(email, password, ip) {
  if (tooManyAttempts(ip)) {
    throw httpError(429, 'Too many sign-in attempts. Wait a few minutes and try again.')
  }
  const normalized = String(email || '').trim().toLowerCase()
  const emailMatch = crypto.timingSafeEqual(digest(normalized), digest(config.adminEmail))
  const passwordMatch = crypto.timingSafeEqual(digest(password || ''), digest(config.adminPassword))

  if (emailMatch && passwordMatch) {
    attempts.set(ip, [])
    const user = {
      id: 'admin',
      email: config.adminEmail,
      name: 'Administrator',
      role: 'admin',
      permissions: ['*'],
    }
    const token = jwt.sign(user, config.jwtSecret, { expiresIn: '12h' })
    return { token, user }
  }

  const account = findUserByEmail(normalized)
  if (!account || account.active === false || !verifyPassword(password, account.passwordHash)) {
    attempts.get(ip).push(Date.now())
    throw httpError(401, 'The email or password is incorrect.')
  }

  attempts.set(ip, [])
  const user = {
    id: account.id,
    email: account.email,
    name: account.name,
    role: account.role || 'user',
    permissions: Array.isArray(account.permissions) ? account.permissions : [],
  }
  const token = jwt.sign(user, config.jwtSecret, { expiresIn: '12h' })
  return { token, user }
}

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (!token) return res.status(401).json({ error: 'Sign in to continue.' })
  try {
    const decoded = jwt.verify(token, config.jwtSecret)
    if (decoded.id && decoded.id !== 'admin') {
      const live = getUserById(decoded.id)
      if (!live || live.active === false) {
        return res.status(401).json({ error: 'Your account is disabled or no longer exists.' })
      }
      req.user = {
        id: live.id,
        email: live.email,
        name: live.name,
        role: live.role || 'user',
        permissions: Array.isArray(live.permissions) ? live.permissions : [],
      }
    } else {
      req.user = decoded
    }
    return next()
  } catch {
    return res.status(401).json({ error: 'Your session has expired. Sign in again.' })
  }
}

export function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: 'Administrator access is required for this action.' })
  }
  return next()
}

export function isAdmin(user) {
  return user?.role === 'admin' || user?.permissions?.includes('*')
}

export function canAccessPrefix(user, prefix) {
  if (isAdmin(user)) return true
  if (!prefix) return false
  return (user?.permissions || []).some((perm) => perm !== 'pages' && prefix.startsWith(perm))
}

export function canBrowsePrefix(user, prefix) {
  if (isAdmin(user)) return true
  if (!prefix) return true
  return (user?.permissions || []).some((perm) => perm !== 'pages' && (prefix.startsWith(perm) || perm.startsWith(prefix)))
}

export function canAccessPages(user) {
  if (isAdmin(user)) return true
  return (user?.permissions || []).includes('pages')
}
