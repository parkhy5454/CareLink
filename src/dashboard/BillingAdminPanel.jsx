import { useEffect, useState } from 'react'
import { staffApi } from '../staffApi.js'

const won = (n) => `${Number(n || 0).toLocaleString()}원`
const fmtDate = (v) => (v ? new Date(v).toLocaleDateString('ko-KR') : '-')
const STATUS_TEXT = { trial: '체험', active: '이용 중', expired: '만료', canceled: '해지', ended: '종료' }
const TYPE_TEXT = { hospital: '병원', pharmacy: '약국' }

// 관리자 "수익" 탭: 월 매출 요약 / 구독 승인 / 기업 복지 계정
export default function BillingAdminPanel() {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState(null)
  const [showCorp, setShowCorp] = useState(false)

  async function load() {
    try {
      setData(await staffApi.adminBillingOverview())
    } catch (e) {
      setError(e.message)
    }
  }
  useEffect(() => { load() }, [])

  async function run(id, fn) {
    setBusyId(id)
    setError('')
    try {
      await fn()
      await load()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusyId(null)
    }
  }

  if (!data) return error ? <p className="dash-error">{error}</p> : <p className="dash-empty">불러오는 중...</p>
  const s = data.summary

  return (
    <div className="dash-list">
      <div className="dash-card">
        <div className="dash-card-title">예상 월 매출 <span style={{ marginLeft: 'auto', fontWeight: 900 }}>{won(s.monthlyRevenueKrw)}</span></div>
        <div className="dash-card-detail">병원·약국 구독 {won(s.facilityMonthlyKrw)} + 기업 복지 {won(s.corporateMonthlyKrw)}</div>
        <div className="dash-card-sub">
          유료 {s.activeSubscriptions}곳 · 체험 {s.trialSubscriptions}곳 · 승인 대기 {s.pendingRequests}건 · 기업 {s.activeCorporates}곳 · 프리미엄 체험 이용자 {s.premiumUsers}명
        </div>
        <div className="dash-card-sub">구독 강제 모드: {data.enforced ? '켜짐 (체험·구독 없는 병원은 비대면 진료 불가)' : '꺼짐 (결제 연동 전이라 기능을 막지 않아요)'}</div>
      </div>

      {error && <p className="dash-error">{error}</p>}

      <div className="section-label" style={{ marginTop: 6 }}>병원·약국 구독</div>
      {data.subscriptions.length === 0 && <p className="dash-empty">아직 구독 내역이 없어요. 병원·약국 담당자가 요금제 탭을 열면 체험이 시작돼요.</p>}
      {data.subscriptions.map((sub) => (
        <div className="dash-card" key={sub.id}>
          <div className="dash-card-title">
            {sub.facilityName}
            <span className={`dash-badge ${sub.status === 'active' ? 'dash-badge-confirmed' : sub.status === 'trial' ? 'dash-badge-pending' : 'dash-badge-cancelled'}`}>
              {STATUS_TEXT[sub.status] || sub.status}
            </span>
          </div>
          <div className="dash-card-sub">
            {TYPE_TEXT[sub.facilityType]} · {sub.plan ? `${data.plans[sub.facilityType][sub.plan]?.label} (월 ${won(sub.priceKrw)})` : '요금제 없음'}
            {' · '}
            {sub.status === 'trial' ? `체험 ${fmtDate(sub.trialEndsAt)}까지` : sub.currentPeriodEnd ? `${fmtDate(sub.currentPeriodEnd)}까지` : ''}
          </div>
          {sub.requestedPlan && (
            <div className="dash-reject-reason" style={{ background: '#FFF8E6', color: '#9A6700' }}>
              {data.plans[sub.facilityType][sub.requestedPlan]?.label} 요금제 신청 (월 {won(data.plans[sub.facilityType][sub.requestedPlan]?.priceKrw)}) — 입금 확인 후 승인하세요
            </div>
          )}
          <div className="dash-card-actions">
            {sub.requestedPlan && (
              <button className="dash-btn-confirm" disabled={busyId === sub.id}
                onClick={() => run(sub.id, () => staffApi.adminApproveSubscription(sub.id, 1))}>
                1개월 승인
              </button>
            )}
            {sub.status === 'active' && (
              <button className="dash-btn-confirm" disabled={busyId === sub.id}
                onClick={() => run(sub.id, () => staffApi.adminApproveSubscription(sub.id, 1, sub.plan))}>
                1개월 연장
              </button>
            )}
            {(sub.status === 'active' || sub.requestedPlan) && (
              <button className="dash-btn-reject" disabled={busyId === sub.id}
                onClick={() => run(sub.id, () => staffApi.adminCancelSubscription(sub.id))}>
                해지
              </button>
            )}
          </div>
        </div>
      ))}

      <div className="section-label" style={{ marginTop: 10, display: 'flex', alignItems: 'center' }}>
        기업 복지 계정
        <button className="dash-btn-ghost" style={{ marginLeft: 'auto' }} onClick={() => setShowCorp((v) => !v)}>
          {showCorp ? '닫기' : '+ 기업 추가'}
        </button>
      </div>
      {showCorp && <CorporateForm onDone={() => { setShowCorp(false); load() }} />}
      {data.corporates.length === 0 && !showCorp && <p className="dash-empty">등록된 기업이 없어요.</p>}
      {data.corporates.map((c) => (
        <div className="dash-card" key={c.id}>
          <div className="dash-card-title">
            {c.name}
            <span className={`dash-badge ${c.status === 'active' ? 'dash-badge-confirmed' : 'dash-badge-cancelled'}`}>{STATUS_TEXT[c.status] || c.status}</span>
          </div>
          <div className="dash-card-detail">기업 코드 <b style={{ letterSpacing: 1 }}>{c.code}</b></div>
          <div className="dash-card-sub">
            이용 {c.usedSeats}/{c.seats}명 · 인원당 월 {won(c.pricePerSeatKrw)} · {fmtDate(c.expiresAt)}까지
            {c.contactName ? ` · 담당 ${c.contactName}` : ''}{c.contactEmail ? ` (${c.contactEmail})` : ''}
          </div>
          {c.status === 'active' && (
            <div className="dash-card-actions">
              <button className="dash-btn-reject" disabled={busyId === `c${c.id}`}
                onClick={() => run(`c${c.id}`, () => staffApi.adminEndCorporate(c.id))}>
                계약 종료
              </button>
            </div>
          )}
        </div>
      ))}

      <p className="dash-card-sub">
        ※ 금액은 초안이에요. 월 정액 구독·광고 표시는 정식 운영 전에 의료법 전문 변호사 확인을 꼭 받아주세요.
      </p>
    </div>
  )
}

function CorporateForm({ onDone }) {
  const [form, setForm] = useState({ name: '', seats: '10', pricePerSeatKrw: '3000', months: '12', contactName: '', contactEmail: '' })
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value })

  async function submit(e) {
    e.preventDefault()
    setSaving(true)
    setError('')
    try {
      await staffApi.adminCreateCorporate({
        name: form.name,
        seats: parseInt(form.seats),
        pricePerSeatKrw: parseInt(form.pricePerSeatKrw),
        months: parseInt(form.months),
        contactName: form.contactName,
        contactEmail: form.contactEmail
      })
      onDone()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <form className="dash-card" onSubmit={submit} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <input className="dash-input" placeholder="회사 이름" value={form.name} onChange={set('name')} required />
      <input className="dash-input" type="number" min="1" placeholder="이용 인원(명)" value={form.seats} onChange={set('seats')} required />
      <input className="dash-input" type="number" min="0" placeholder="인원당 월 금액(원)" value={form.pricePerSeatKrw} onChange={set('pricePerSeatKrw')} />
      <input className="dash-input" type="number" min="1" placeholder="계약 기간(개월)" value={form.months} onChange={set('months')} />
      <input className="dash-input" placeholder="담당자 이름 (선택)" value={form.contactName} onChange={set('contactName')} />
      <input className="dash-input" type="email" placeholder="담당자 이메일 (선택)" value={form.contactEmail} onChange={set('contactEmail')} />
      {error && <p className="dash-error">{error}</p>}
      <button className="dash-btn-primary" disabled={saving}>{saving ? '만드는 중...' : '기업 코드 만들기'}</button>
    </form>
  )
}
