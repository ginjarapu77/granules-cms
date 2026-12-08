import { useEffect, useState } from 'react'
import { api } from '../api'
import { useAuth } from '../auth'
import { formatDate } from '../format'
import { Modal } from '../ui'

const emptyForm = {
  name: '',
  email: '',
  password: '',
  role: 'user',
  permissions: [],
  active: true,
}

export default function Users() {
  const { user: currentUser } = useAuth()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [editor, setEditor] = useState(null)
  const [pendingDelete, setPendingDelete] = useState(null)

  function load() {
    return api('/api/users')
      .then((res) => {
        setData(res)
        setError('')
      })
      .catch((err) => setError(err.message))
  }

  useEffect(() => {
    load()
  }, [])

  useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 3200)
    return () => clearTimeout(timer)
  }, [notice])

  if (currentUser?.role !== 'admin') {
    return <p className="form-error">Only Administrators can manage user accounts and permissions.</p>
  }

  if (!data && !error) return <p className="muted">Loading user accounts…</p>

  const modules = data?.modules || []
  const moduleLabel = (key) => modules.find((m) => m.key === key)?.label || key

  return (
    <div className="stack">
      <div className="page-head">
        <p className="lede tight">
          Create CMS user accounts (User1, User2, etc.) and control which modules each user can manage. Users can select multiple modules.
        </p>
        <div className="row-actions">
          <button
            type="button"
            className="btn primary"
            onClick={() => setEditor({ mode: 'create', form: { ...emptyForm } })}
          >
            Create user
          </button>
        </div>
      </div>

      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="form-error">{error}</p>}

      <section className="panel">
        <header className="panel-head">
          <h2>CMS Accounts</h2>
        </header>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Name</th>
                <th>Email</th>
                <th>Role</th>
                <th>Module Permissions</th>
                <th>Status</th>
                <th>Created</th>
                <th className="sticky">Actions</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <div className="cell-title">Administrator</div>
                  <div className="cell-sub">Primary super-admin (.env)</div>
                </td>
                <td>{currentUser.email}</td>
                <td><span className="badge published">Admin</span></td>
                <td>All modules + User management + PROD approvals</td>
                <td><span className="badge published">Active</span></td>
                <td>System</td>
                <td className="sticky"><span className="muted">Locked</span></td>
              </tr>
              {(data?.users || []).map((u) => (
                <tr key={u.id}>
                  <td><div className="cell-title">{u.name}</div></td>
                  <td>{u.email}</td>
                  <td>
                    <span className={`badge ${u.role === 'admin' ? 'published' : 'test'}`}>
                      {u.role === 'admin' ? 'Admin' : 'User'}
                    </span>
                  </td>
                  <td>
                    {u.role === 'admin' ? (
                      'All modules'
                    ) : (
                      <div className="perm-tags">
                        {(u.permissions || []).map((p) => (
                          <span key={p} className="perm-tag">{moduleLabel(p)}</span>
                        ))}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${u.active !== false ? 'published' : 'draft'}`}>
                      {u.active !== false ? 'Active' : 'Disabled'}
                    </span>
                  </td>
                  <td>{formatDate(u.createdAt)}</td>
                  <td className="sticky">
                    <div className="row-actions tight">
                      <button
                        type="button"
                        className="btn tiny"
                        onClick={() => setEditor({ mode: 'edit', form: { ...u, password: '' } })}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn tiny danger"
                        onClick={() => setPendingDelete(u)}
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {editor && (
        <UserModal
          mode={editor.mode}
          initial={editor.form}
          modules={modules}
          onClose={() => setEditor(null)}
          onSaved={async (msg) => {
            setEditor(null)
            setNotice(msg)
            await load()
          }}
        />
      )}

      {pendingDelete && (
        <Modal title="Delete user" onClose={() => setPendingDelete(null)}>
          <p>
            Remove access for <strong>{pendingDelete.name}</strong> ({pendingDelete.email})? They will immediately lose access to the CMS.
          </p>
          <div className="dialog-actions">
            <button type="button" className="btn ghost" onClick={() => setPendingDelete(null)}>Cancel</button>
            <button
              type="button"
              className="btn danger"
              onClick={async () => {
                try {
                  await api(`/api/users/${pendingDelete.id}`, { method: 'DELETE' })
                  setPendingDelete(null)
                  setNotice('User deleted.')
                  await load()
                } catch (err) {
                  setError(err.message)
                  setPendingDelete(null)
                }
              }}
            >
              Delete user
            </button>
          </div>
        </Modal>
      )}
    </div>
  )
}

function UserModal({ mode, initial, modules, onClose, onSaved }) {
  const [form, setForm] = useState(initial)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  function togglePermission(key) {
    setForm((current) => {
      const exists = current.permissions.includes(key)
      const permissions = exists
        ? current.permissions.filter((item) => item !== key)
        : [...current.permissions, key]
      return { ...current, permissions }
    })
  }

  async function onSubmit(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const payload = {
        name: form.name,
        email: form.email,
        role: form.role,
        permissions: form.role === 'admin' ? ['*'] : form.permissions,
        active: form.active,
      }
      if (form.password) payload.password = form.password

      if (mode === 'create') {
        await api('/api/users', { method: 'POST', body: JSON.stringify(payload) })
        await onSaved(`User ${form.name} created.`)
      } else {
        await api(`/api/users/${initial.id}`, { method: 'PUT', body: JSON.stringify(payload) })
        await onSaved(`Permissions updated for ${form.name}.`)
      }
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }

  return (
    <Modal title={mode === 'create' ? 'Create CMS user' : `Edit ${initial.name}`} onClose={onClose}>
      <form className="stack form" onSubmit={onSubmit}>
        <label>
          Name
          <input
            value={form.name}
            onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
            placeholder="e.g. User1 (Media)"
            required
          />
        </label>
        <label>
          Email
          <input
            type="email"
            value={form.email}
            onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
            placeholder="user1@granulesindia.com"
            disabled={mode === 'edit'}
            required
          />
        </label>
        <label>
          {mode === 'create' ? 'Password' : 'New password (leave blank to keep current)'}
          <input
            type="password"
            value={form.password}
            onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
            placeholder="Minimum 6 characters"
            required={mode === 'create'}
          />
        </label>
        <div className="split">
          <label>
            Role
            <select value={form.role} onChange={(e) => setForm((f) => ({ ...f, role: e.target.value }))}>
              <option value="user">User (Scoped access + Test deploy)</option>
              <option value="admin">Admin (Full access + PROD deploy)</option>
            </select>
          </label>
          {mode === 'edit' && (
            <label>
              Account status
              <select
                value={form.active !== false ? 'active' : 'disabled'}
                onChange={(e) => setForm((f) => ({ ...f, active: e.target.value === 'active' }))}
              >
                <option value="active">Active</option>
                <option value="disabled">Disabled</option>
              </select>
            </label>
          )}
        </div>

        {form.role === 'user' && (
          <fieldset className="perm-set">
            <legend>Module Permissions (select one or more)</legend>
            <div className="perm-grid">
              {modules.map((mod) => (
                <label key={mod.key} className="perm-check">
                  <input
                    type="checkbox"
                    checked={form.permissions.includes(mod.key)}
                    onChange={() => togglePermission(mod.key)}
                  />
                  <span>{mod.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )}

        {error && <p className="form-error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={busy}>
            {busy ? 'Saving…' : mode === 'create' ? 'Create user' : 'Save changes'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
