import { useEffect, useState } from 'react'
import { staffApi } from '../staffApi.js'

const STATUS_TEXT = {
  trial: '무료 체험 중',
  active: '이용 중',
  expired: '기간 만료',
  canceled: '해지됨',
  none: '미가입'
}

const fmtDate = (v) => (v ? new Date(v).toLocaleDateString('ko-KR') : '-')
const won = (n) => `${Number(n || 0).toLocaleString()}원`

// 병원·약국 공용 "요금제" 화면
export default function PlanPanel() {
  const [sub, setSub] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    staffApi.facilityPlan().then((d) => setSub(d.subscription)).catch((e) => setError(e.message))
  }, [])

  async function act(fn) {
    setBusy(true)
    setError('')
    try {
      const d = await fn()
      setSub(d.subscription)
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  if (error && !sub) return <p className="dash-error">{error}</p>
  if (!sub) return <p className="dash-empty">불러오는 중...</p>

  const periodEnd = sub.status === 'trial' ? sub.trialEndsAt : sub.currentPeriodEnd

  return (
    <div className="dash-list">
      <div className="dash-card">
        <div className="dash-card-title">
          현재 상태
          <span className={`dash-badge ${sub.status === 'active' || sub.status === 'trial' ? 'dash-badge-confirmed' : 'dash-badge-cancelled'}`}>
            {STATUS_TEXT[sub.status] || sub.status}
          </span>
        </div>
        <div className="dash-card-detail">
          {sub.plan ? `${sub.plans.find((p) => p.key === sub.plan)?.label || sub.plan} 요금제 · ` : ''}
          {periodEnd ? `${fmtDate(periodEnd)}까지` : ''}
        </div>
        {sub.status === 'trial' && (
          <div className="dash-card-sub">체험 기간에는 프로 기능을 모두 써볼 수 있어요. (검색 상단 노출은 유료 프로 요금제부터예요)</div>
        )}
        {sub.status === 'expired' && (
          <div className="dash-card-sub">기간이 끝났어요. 예약·처방 접수는 계속 되지만 프로 기능은 꺼져요. 아래에서 다시 신청해주세요.</div>
        )}
        {sub.requestedPlan && (
          <div className="dash-reject-reason" style={{ background: '#FFF8E6', color: '#9A6700' }}>
            {sub.plans.find((p) => p.key === sub.requestedPlan)?.label} 요금제 신청 접수됨 · 입금 확인 후 관리자가 시작해드려요
          </div>
        )}
      </div>

      {sub.plans.map((p) => {
        const isCurrent = sub.status === 'active' && sub.plan === p.key
        const isRequested = sub.requestedPlan === p.key
        return (
          <div className="dash-card" key={p.key} style={isCurrent ? { border: '2px solid var(--blue)' } : undefined}>
            <div className="dash-card-title">
              {p.label}
              <span style={{ marginLeft: 'auto', fontWeight: 900 }}>월 {won(p.priceKrw)}</span>
            </div>
            <ul style={{ margin: '4px 0 8px', paddingLeft: 18, fontSize: 13 }}>
              {p.features.map((f) => <li key={f}>{f}</li>)}
            </ul>
            <div className="dash-card-actions">
              {isCurrent ? (
                <span className="dash-card-sub">현재 이용 중인 요금제예요</span>
              ) : isRequested ? (
                <button className="dash-btn-reject" disabled={busy} onClick={() => act(staffApi.cancelFacilityPlanRequest)}>신청 취소</button>
              ) : (
                <button className="dash-btn-confirm" disabled={busy} onClick={() => act(() => staffApi.requestFacilityPlan(p.key))}>
                  {p.label} 신청하기
                </button>
              )}
            </div>
          </div>
        )
      })}

      {error && <p className="dash-error">{error}</p>}
      <p className="dash-card-sub">
        진료·조제 건당 수수료는 없어요. 월 정액만 청구돼요. 결제는 현재 계좌이체(청구서) 방식이며, 신청 후 입금이 확인되면 시작돼요.
      </p>
    </div>
  )
}
