import { useEffect, useState } from 'react'
import PlanPanel from './PlanPanel.jsx'
import StaffLogin from './StaffLogin.jsx'
import VideoCall from '../components/VideoCall.jsx'
import { staffApi, getStaffToken, clearStaffToken } from '../staffApi.js'

// 병원 직원용 영상통화 연결 (병원 로그인 토큰을 사용해요)
const hospitalVideoClient = {
  room: staffApi.videoRoom,
  join: staffApi.videoJoin,
  signal: staffApi.videoSignal,
  signals: staffApi.videoSignals,
  end: staffApi.videoEnd
}

const STATUS_LABEL = { pending: '확인 대기', confirmed: '확정', rejected: '거절됨', cancelled: '환자 취소' }
const TABS = [
  { key: '', label: '전체' },
  { key: 'pending', label: '확인 대기' },
  { key: 'confirmed', label: '확정' },
  { key: 'rejected', label: '거절됨' },
  { key: 'cancelled', label: '환자 취소' }
]

export default function HospitalDashboard() {
  const [staff, setStaff] = useState(null)
  const [checking, setChecking] = useState(true)

  useEffect(() => {
    if (!getStaffToken()) {
      setChecking(false)
      return
    }
    staffApi.me()
      .then((data) => {
        if (data.staff.role !== 'hospital') {
          clearStaffToken()
          setStaff(null)
        } else {
          setStaff(data.staff)
        }
      })
      .catch(() => clearStaffToken())
      .finally(() => setChecking(false))
  }, [])

  function handleLogout() {
    clearStaffToken()
    setStaff(null)
  }

  if (checking) return <div className="dash-loading">불러오는 중...</div>
  if (!staff) return <StaffLogin roleLabel="병원" onLoggedIn={setStaff} />

  return <HospitalPanel staff={staff} onLogout={handleLogout} />
}

function HospitalPanel({ staff, onLogout }) {
  const [section, setSection] = useState('bookings') // bookings | schedule | telemedicine | plan

  return (
    <div className="dash-page">
      <header className="dash-header">
        <div>
          <h1>{staff.facilityName || '병원'}</h1>
          <p className="dash-header-sub">담당자: {staff.name || staff.facilityCode}</p>
        </div>
        <button className="dash-btn-ghost" onClick={onLogout}>로그아웃</button>
      </header>

      <div className="dash-tabs" style={{ marginBottom: 14 }}>
        <button className={`dash-tab ${section === 'bookings' ? 'active' : ''}`} onClick={() => setSection('bookings')}>예약 관리</button>
        <button className={`dash-tab ${section === 'schedule' ? 'active' : ''}`} onClick={() => setSection('schedule')}>진료시간 설정</button>
        <button className={`dash-tab ${section === 'telemedicine' ? 'active' : ''}`} onClick={() => setSection('telemedicine')}>비대면 진료</button>
        <button className={`dash-tab ${section === 'plan' ? 'active' : ''}`} onClick={() => setSection('plan')}>요금제</button>
      </div>

      {section === 'bookings' && <BookingsPanel />}
      {section === 'schedule' && <SchedulePanel />}
      {section === 'telemedicine' && <TelemedicinePanel />}
      {section === 'plan' && <PlanPanel />}
    </div>
  )
}

function BookingsPanel() {
  const [tab, setTab] = useState('pending')
  const [bookings, setBookings] = useState([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState(null)
  const [error, setError] = useState('')
  const [calling, setCalling] = useState(null) // 영상 진료 중인 예약
  const [rxFor, setRxFor] = useState(null) // 처방전을 작성할 예약

  async function load() {
    setLoading(true)
    try {
      const data = await staffApi.hospitalBookings(tab)
      setBookings(data.bookings)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  async function handleAction(id, action) {
    setBusyId(id)
    try {
      if (action === 'confirm') await staffApi.confirmBooking(id)
      else await staffApi.rejectBooking(id)
      await load()
    } catch (err) {
      setError(err.message)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div>
      <div className="dash-tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={`dash-tab ${tab === t.key ? 'active' : ''}`}
            onClick={() => setTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && <p className="dash-error">{error}</p>}
      {loading ? (
        <p className="dash-empty">불러오는 중...</p>
      ) : bookings.length === 0 ? (
        <p className="dash-empty">해당하는 예약이 없어요</p>
      ) : (
        <div className="dash-list">
          {bookings.map((b) => (
            <div className="dash-card" key={b.id}>
              <div className="dash-card-main">
                <div className="dash-card-title">
                  {b.patient_name} <span className={`dash-badge dash-badge-${b.status}`}>{STATUS_LABEL[b.status] || b.status}</span>
                  {b.visit_type === 'video' && <span className="tm-badge">📹 비대면</span>}
                </div>
                <div className="dash-card-detail">{b.appointment_label} · 예약번호 {b.booking_code}</div>
                <div className="dash-card-sub">
                  {b.patient_name !== b.account_name && `예약자: ${b.account_name} · `}
                  {b.patient_phone || b.patient_email || '연락처 미등록'}
                </div>
              </div>
              {b.status === 'confirmed' && b.visit_type === 'video' && (
                <div className="dash-card-actions" style={{ marginTop: 10 }}>
                  <button className="dash-btn-confirm" onClick={() => setCalling(b)}>📹 영상 진료 시작</button>
                  {b.telemedicine_prescription_id ? (
                    <span className="dash-badge dash-badge-ready" style={{ alignSelf: 'center' }}>처방전 발급됨</span>
                  ) : (
                    <button className="dash-btn-ghost" onClick={() => setRxFor(b)}>📝 처방전 작성</button>
                  )}
                </div>
              )}
              {b.status === 'pending' && (
                <div className="dash-card-actions">
                  <button
                    className="dash-btn-confirm"
                    disabled={busyId === b.id}
                    onClick={() => handleAction(b.id, 'confirm')}
                  >
                    예약 확정
                  </button>
                  <button
                    className="dash-btn-reject"
                    disabled={busyId === b.id}
                    onClick={() => handleAction(b.id, 'reject')}
                  >
                    거절
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {calling && (
        <div className="tm-fixed">
          <VideoCall
            room={calling.video_room}
            role="hospital"
            client={hospitalVideoClient}
            onClose={(ended) => {
              const done = calling
              setCalling(null)
              if (ended && !done.telemedicine_prescription_id) setRxFor(done)
            }}
          />
        </div>
      )}

      {rxFor && (
        <PrescriptionForm
          booking={rxFor}
          onCancel={() => setRxFor(null)}
          onDone={() => { setRxFor(null); load() }}
        />
      )}
    </div>
  )
}

// 비대면 진료 후 의사가 처방 내용을 입력해서 발급
function PrescriptionForm({ booking, onCancel, onDone }) {
  const [text, setText] = useState('')
  const [days, setDays] = useState('')
  const [times, setTimes] = useState('')
  const [note, setNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  async function handleSubmit(e) {
    e.preventDefault()
    setSaving(true)
    setError('')
    try {
      await staffApi.issuePrescription(booking.id, {
        prescriptionText: text,
        dosageTotalDays: days ? parseInt(days, 10) : null,
        dosageTimesPerDay: times ? parseInt(times, 10) : null,
        note
      })
      onDone()
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="tm-modal-back">
      <form className="tm-modal" onSubmit={handleSubmit}>
        <h3>📝 처방전 작성 · {booking.patient_name}</h3>
        <p className="dash-card-sub">발급하면 환자 앱에 알림이 가고, 환자가 약국을 골라 전송해요. 마약류 의약품은 비대면으로 처방할 수 없어요.</p>

        <label className="tm-field">
          처방 내용 (약 이름, 1회 용량 등)
          <textarea rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder={'예)\n타이레놀 500mg 1정씩\n아목시실린 250mg 1캡슐씩'} />
        </label>
        <div className="tm-field-row">
          <label className="tm-field">
            복용 일수
            <input type="number" min="1" max="365" value={days} onChange={(e) => setDays(e.target.value)} placeholder="예) 3" />
          </label>
          <label className="tm-field">
            하루 횟수
            <input type="number" min="1" max="6" value={times} onChange={(e) => setTimes(e.target.value)} placeholder="예) 3" />
          </label>
        </div>
        <p className="dash-card-sub">복용 일수·횟수를 적으면 환자에게 식사 시간에 맞춘 복약 알림이 가요 (선택).</p>
        <label className="tm-field">
          환자 안내 (선택)
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="예) 식후 30분에 드세요" />
        </label>

        {error && <p className="dash-error">{error}</p>}
        <div className="dash-card-actions" style={{ marginTop: 12 }}>
          <button type="submit" className="dash-btn-confirm" disabled={saving || !text.trim()}>
            {saving ? '발급 중...' : '처방전 발급'}
          </button>
          <button type="button" className="dash-btn-ghost" onClick={onCancel}>나중에 하기</button>
        </div>
      </form>
    </div>
  )
}

// 병원이 비대면 진료 제공 여부를 켜고 끄는 화면
function TelemedicinePanel() {
  const [available, setAvailable] = useState(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    staffApi.hospitalTelemedicine()
      .then((data) => setAvailable(data.available))
      .catch((err) => setError(err.message))
  }, [])

  async function handleToggle() {
    setSaving(true)
    setError('')
    try {
      const data = await staffApi.saveHospitalTelemedicine(!available)
      setAvailable(data.available)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  if (available === null && !error) return <p className="dash-empty">불러오는 중...</p>

  return (
    <div className="dash-card">
      <div className="dash-card-title">📹 비대면(영상) 진료 제공</div>
      <p className="dash-card-sub" style={{ margin: '6px 0 12px' }}>
        켜면 환자가 예약할 때 "병원 방문"과 "비대면(영상)" 중에서 고를 수 있어요.
        비대면 예약을 확정하면 예약 관리 화면에 <b>영상 진료 시작</b> 버튼이 생기고, 진료 후 <b>처방전 작성</b>으로 처방을 발급할 수 있어요.
      </p>
      {error && <p className="dash-error">{error}</p>}
      <button
        className={available ? 'dash-btn-reject' : 'dash-btn-confirm'}
        style={{ width: '100%' }}
        onClick={handleToggle}
        disabled={saving || available === null}
      >
        {saving ? '저장 중...' : available ? '비대면 진료 끄기 (현재 켜짐)' : '비대면 진료 켜기 (현재 꺼짐)'}
      </button>
      <p className="dash-card-sub" style={{ marginTop: 12 }}>
        * 실제 서비스로 운영하려면 비대면진료 플랫폼 인증 등 법적 요건을 먼저 확인해주세요.
      </p>
    </div>
  )
}

function SchedulePanel() {
  const [days, setDays] = useState([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [savedMsg, setSavedMsg] = useState('')

  async function load() {
    setLoading(true)
    try {
      const data = await staffApi.hospitalSchedule()
      setDays(data.days)
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { load() }, [])

  function toggle(dayIdx, timeIdx) {
    setDays((prev) => {
      const next = prev.map((d) => ({ ...d, times: d.times.map((t) => ({ ...t })) }))
      next[dayIdx].times[timeIdx].enabled = !next[dayIdx].times[timeIdx].enabled
      return next
    })
  }

  async function handleSave() {
    setSaving(true)
    setError('')
    setSavedMsg('')
    try {
      const disabledLabels = days.flatMap((d) => d.times.filter((t) => !t.enabled).map((t) => t.label))
      await staffApi.saveHospitalSchedule(disabledLabels)
      setSavedMsg('저장했어요')
      setTimeout(() => setSavedMsg(''), 2000)
    } catch (err) {
      setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <p className="dash-empty">불러오는 중...</p>

  return (
    <div>
      <p className="dash-card-sub" style={{ marginBottom: 12 }}>
        환자에게 보여줄 예약 가능 시간을 켜고 끌 수 있어요. 끈 시간은 환자 화면에 아예 표시되지 않아요.
      </p>
      {days.map((d, dayIdx) => (
        <div key={d.day} className="dash-card" style={{ marginBottom: 10 }}>
          <div className="dash-card-title" style={{ marginBottom: 8 }}>{d.day}</div>
          <div className="slot-grid">
            {d.times.map((t, timeIdx) => (
              <button
                key={t.label}
                type="button"
                className={`slot-btn ${!t.enabled ? 'taken' : ''}`}
                onClick={() => toggle(dayIdx, timeIdx)}
              >
                {t.time} {t.enabled ? '' : '· 휴진'}
              </button>
            ))}
          </div>
        </div>
      ))}
      {error && <p className="dash-error">{error}</p>}
      {savedMsg && <p className="dash-card-sub" style={{ color: '#0A8F70', fontWeight: 700 }}>{savedMsg}</p>}
      <button className="dash-btn-primary" style={{ width: '100%' }} onClick={handleSave} disabled={saving}>
        {saving ? '저장 중...' : '저장하기'}
      </button>
    </div>
  )
}
