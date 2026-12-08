import { useEffect, useState } from 'react'
import { useNavigate, useOutletContext } from 'react-router-dom'
import { api } from '../api'
import { useAuth } from '../auth'
import { formatDate, placement } from '../format'
import { Modal } from '../ui'

const STATUS_LABEL = {
  draft: 'Draft',
  test: 'Test',
  pending_prod: 'Pending PROD',
  published: 'PROD Live',
}

export default function Dashboard() {
  const { tree, reloadNav } = useOutletContext()
  const { user } = useAuth()
  const navigate = useNavigate()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [busyAction, setBusyAction] = useState('')
  const [requestModal, setRequestModal] = useState(false)
  const [requestNote, setRequestNote] = useState('')

  const isAdmin = user?.role === 'admin'

  function load() {
    return api('/api/dashboard').then(setData).catch((err) => setError(err.message))
  }

  useEffect(() => {
    load()
  }, [])

  useEffect(() => {
    if (!notice) return undefined
    const timer = setTimeout(() => setNotice(''), 3500)
    return () => clearTimeout(timer)
  }, [notice])

  async function sync() {
    setSyncing(true)
    setError('')
    try {
      await api('/api/sync', { method: 'POST' })
      await reloadNav()
      await load()
      setNotice('Catalogue synced.')
    } catch (err) {
      setError(err.message)
    } finally {
      setSyncing(false)
    }
  }

  async function deployAllDraftsToTest() {
    setBusyAction('test')
    setError('')
    try {
      const list = await api('/api/content?status=draft&pageSize=100')
      const ids = (list.items || []).map((item) => item.id)
      if (!ids.length) {
        setNotice('No draft documents to deploy to Test.')
        return
      }
      const res = await api('/api/deploy/test', { method: 'POST', body: JSON.stringify({ ids }) })
      await reloadNav()
      await load()
      setNotice(`Deployed ${res.count} document(s) to Test.`)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function submitProdRequest(event) {
    event.preventDefault()
    setBusyAction('request')
    setError('')
    try {
      const list = await api('/api/content?status=test&pageSize=100')
      const ids = (list.items || []).map((item) => item.id)
      if (!ids.length) {
        setNotice('No documents in Test to request PROD deployment for.')
        setRequestModal(false)
        return
      }
      const res = await api('/api/deploy/request-prod', {
        method: 'POST',
        body: JSON.stringify({ ids, note: requestNote }),
      })
      setRequestModal(false)
      setRequestNote('')
      await reloadNav()
      await load()
      setNotice(`Requested Admin PROD deployment for ${res.count} document(s).`)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function approveProd(ids) {
    setBusyAction('prod')
    setError('')
    try {
      const res = await api('/api/deploy/prod', { method: 'POST', body: JSON.stringify({ ids }) })
      await reloadNav()
      await load()
      setNotice(`Deployed ${res.count} document(s) to PROD (granulesindia.com).`)
    } catch (err) {
      setError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  async function rejectProd(id) {
    setBusyAction(`reject-${id}`)
    setError('')
    try {
      await api(`/api/content/${id}/reject-prod`, { method: 'POST', body: JSON.stringify({ reason: 'Returned to Test for review' }) })
      await reloadNav()
      await load()
      setNotice('Returned document to Test.')
    } catch (err) {
      setError(err.message)
    } finally {
      setBusyAction('')
    }
  }

  if (!data && !error) return <p className="muted">Loading the catalogue…</p>
  if (!data) return <p className="form-error">{error}</p>

  const pendingRequests = data.pendingRequests || []

  return (
    <div className="stack">
      <div className="page-head">
        <p className="lede tight">
          {data.storageMode === 's3' ? (
            <>Documents in <span className="mono">{data.bucket}</span> ({data.region}). </>
          ) : (
            <>Running with local preview store (<span className="mono">{data.bucket}</span>). </>
          )}
          Upload as Draft → Deploy to Test → Request Admin to Deploy to PROD.
        </p>
        <div className="row-actions">
          <button type="button" className="btn ghost" onClick={sync} disabled={syncing}>{syncing ? 'Syncing…' : 'Sync'}</button>
          {data.drafts > 0 && (
            <button
              type="button"
              className="btn ghost"
              onClick={deployAllDraftsToTest}
              disabled={busyAction === 'test'}
            >
              {busyAction === 'test' ? 'Deploying…' : `Deploy drafts to Test (${data.drafts})`}
            </button>
          )}
          {data.test > 0 && (
            <button
              type="button"
              className="btn ghost"
              onClick={() => setRequestModal(true)}
            >
              Request Admin PROD ({data.test})
            </button>
          )}
          <button type="button" className="btn primary" onClick={() => navigate('/documents?compose=1')}>Add document</button>
        </div>
      </div>

      {notice && <p className="notice" role="status">{notice}</p>}
      {error && <p className="form-error">{error}</p>}

      <section className="stats five">
        <article>
          <span>Total Documents</span>
          <strong>{data.documents}</strong>
        </article>
        <article>
          <span>Drafts</span>
          <strong>{data.drafts}</strong>
        </article>
        <article>
          <span>Deployed to Test</span>
          <strong>{data.test || 0}</strong>
        </article>
        <article>
          <span>Pending PROD</span>
          <strong>{data.pendingProd || 0}</strong>
        </article>
        <article>
          <span>PROD Live</span>
          <strong>{data.published}</strong>
        </article>
      </section>

      {isAdmin && pendingRequests.length > 0 && (
        <section className="panel">
          <header className="panel-head row-head">
            <div>
              <h2>Pending PROD Approvals ({pendingRequests.length})</h2>
              <p className="muted tight">Documents tested and requested for live deployment to granulesindia.com.</p>
            </div>
            <button
              type="button"
              className="btn primary"
              disabled={busyAction === 'prod'}
              onClick={() => approveProd(pendingRequests.map((item) => item.id))}
            >
              {busyAction === 'prod' ? 'Deploying…' : `Deploy all to PROD (${pendingRequests.length})`}
            </button>
          </header>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Category</th>
                  <th>Requested By</th>
                  <th>Note</th>
                  <th>Requested</th>
                  <th className="sticky">Admin Action</th>
                </tr>
              </thead>
              <tbody>
                {pendingRequests.map((item) => {
                  const place = placement(tree, item.folderPrefix)
                  return (
                    <tr key={item.id}>
                      <td>
                        <button type="button" className="linkish" onClick={() => navigate(`/documents?prefix=${encodeURIComponent(item.folderPrefix || '')}&doc=${item.id}`)}>
                          {item.title}
                        </button>
                        <div className="cell-sub">{item.filename}</div>
                      </td>
                      <td>{place.category}{place.subcategory !== '—' ? ` / ${place.subcategory}` : ''}</td>
                      <td>{item.prodRequestedBy?.name || item.prodRequestedBy?.email || 'User'}</td>
                      <td>{item.prodRequestNote || '—'}</td>
                      <td>{formatDate(item.prodRequestedAt || item.updatedAt)}</td>
                      <td className="sticky">
                        <div className="row-actions tight">
                          <button
                            type="button"
                            className="btn tiny primary"
                            disabled={busyAction === 'prod'}
                            onClick={() => approveProd([item.id])}
                          >
                            Deploy PROD
                          </button>
                          <button
                            type="button"
                            className="btn tiny danger"
                            disabled={busyAction === `reject-${item.id}`}
                            onClick={() => rejectProd(item.id)}
                          >
                            Return to Test
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="module-grid">
        {(tree || []).map((module) => (
          <button
            type="button"
            key={module.slug}
            className="module-card"
            onClick={() => {
              if (module.prefix) navigate(`/documents?prefix=${encodeURIComponent(module.prefix)}`)
              else navigate('/pages')
            }}
          >
            <span>{module.name}</span>
            <strong>{module.count || 0}</strong>
            <small>{module.prefix ? 'Open the library' : 'Open website pages'}</small>
          </button>
        ))}
      </section>

      <section className="panel">
        <header className="panel-head">
          <h2>Recently updated</h2>
        </header>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Title</th>
                <th>Category</th>
                <th>Status</th>
                <th>Updated</th>
              </tr>
            </thead>
            <tbody>
              {data.recent.map((item) => {
                const place = placement(tree, item.folderPrefix)
                return (
                  <tr key={item.id} onClick={() => navigate(`/documents?prefix=${encodeURIComponent(item.folderPrefix || '')}&doc=${item.id}`)}>
                    <td>
                      <div className="cell-title">{item.title}</div>
                      <div className="cell-sub">{item.filename}</div>
                    </td>
                    <td>{place.category}{place.subcategory !== '—' ? ` / ${place.subcategory}` : ''}</td>
                    <td><span className={`badge ${item.status}`}>{STATUS_LABEL[item.status] || item.status}</span></td>
                    <td>{formatDate(item.updatedAt)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>

      {requestModal && (
        <Modal title="Request Admin to Deploy to PROD" onClose={() => setRequestModal(false)}>
          <form className="stack form" onSubmit={submitProdRequest}>
            <p className="muted">
              This will submit all <strong>{data.test}</strong> document(s) currently in <strong>Test</strong> for Administrator approval to go live on <strong>granulesindia.com</strong>.
            </p>
            <label>
              Note for Administrator (optional)
              <textarea
                rows="3"
                value={requestNote}
                onChange={(e) => setRequestNote(e.target.value)}
                placeholder="e.g. Verified Q3 financial results on Test Amplify URL"
              />
            </label>
            <div className="dialog-actions">
              <button type="button" className="btn ghost" onClick={() => setRequestModal(false)}>Cancel</button>
              <button type="submit" className="btn primary" disabled={busyAction === 'request'}>
                {busyAction === 'request' ? 'Submitting…' : 'Send PROD Request'}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}
