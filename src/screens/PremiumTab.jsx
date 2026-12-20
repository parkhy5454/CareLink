import { useEffect, useState } from 'react'
import { api } from '../api.js'

const fmtDate = (v) => (v ? new Date(v).toLocaleDateString('ko-KR') : '')

// 내 정보 > 구독: 프리미엄 상태, 30일 무료 체험, 회사에서 받은 기업 코드 입력
export default function PremiumTab({ onChange }) {
  const [info, setInfo] = useState(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    api.billingMe().then(setInfo).catch((e) => setError(e.message))
  }, [])

  async function run(fn) {
    setBusy(true)
    setError('')
    try {
      setInfo(await fn())
      onChange?.()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  if (!info) return <p className="search-status">{error || '불러오는 중...'}</p>

  return (
    <div>
      <div className="prem-card">
        <h3>{info.premium ? '프리미엄 이용 중 ✨' : '내건강 프리미엄'}</h3>
        <p>
          {info.premium
            ? `${info.source === 'corporate' ? `${info.corporate?.name} 복지 혜택` : '무료 체험'} · ${fmtDate(info.until)}까지`
            : '온 가족의 건강을 한 곳에서 관리해요'}
        </p>
        <ul className="prem-list">
          <li>가족 등록 최대 {info.premium ? info.familyLimit : 12}명 (무료는 본인 포함 4명)</li>
          <li>모든 가족의 진료·처방 기록을 한 곳에서</li>
          <li>앞으로 추가될 프리미엄 기능을 먼저 사용</li>
        </ul>
        {!info.premium && !info.trialUsed && (
          <button className="prem-btn" disabled={busy} onClick={() => run(api.startPremiumTrial)}>
            30일 무료 체험 시작하기
          </button>
        )}
        {!info.premium && info.trialUsed && (
          <button className="prem-btn" disabled>체험이 끝났어요 · 유료 결제는 준비 중이에요</button>
        )}
      </div>

      <div className="section-label">회사에서 받은 기업 코드가 있나요?</div>
      {info.corporate ? (
        <div className="dash-card" style={{ marginBottom: 14 }}>
          <div className="dash-card-title">{info.corporate.name}</div>
          <div className="dash-card-sub">
            {info.corporate.active ? '기업 복지로 프리미엄을 쓰고 있어요' : '이 기업의 계약이 끝났어요'}
          </div>
          <button type="button" className="dash-btn-ghost" style={{ marginTop: 8 }} disabled={busy} onClick={() => run(api.leaveCorporate)}>
            기업 연결 해제
          </button>
        </div>
      ) : (
        <form
          style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 14 }}
          onSubmit={(e) => { e.preventDefault(); run(() => api.joinCorporate(code)).then(() => setCode('')) }}
        >
          <input className="prem-input" placeholder="예: CO-1A2B3C4D" value={code} onChange={(e) => setCode(e.target.value)} />
          <button className="dash-btn-primary" disabled={busy || !code.trim()}>코드 등록하기</button>
        </form>
      )}

      {error && <p className="dash-error">{error}</p>}
    </div>
  )
}
