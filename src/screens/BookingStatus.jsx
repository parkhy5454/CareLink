import { useEffect, useState } from 'react'
import { api } from '../api.js'

// 하단 "내 예약" 탭: 가장 최근 예약의 상태를 보고, 영상 진료 입장 / 처방전 보내기 / 취소를 할 수 있어요
export default function BookingStatus({
  booking, onBookingChange, onGotoVideo, onGotoOCR, onGotoStatus, onGotoHome, onGotoTelemedicine
}) {
  const [loading, setLoading] = useState(true)
  const [cancelConfirming, setCancelConfirming] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [error, setError] = useState('')

  // 들어올 때마다 최신 상태를 한 번 불러와요
  useEffect(() => {
    api.latestBooking()
      .then((data) => onBookingChange(data.booking))
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 병원이 확인 중이면 몇 초마다 다시 확인해서 확정/거절되면 바로 반영
  useEffect(() => {
    if (booking?.status !== 'pending') return
    const interval = setInterval(() => {
      api.latestBooking().then((data) => onBookingChange(data.booking)).catch(() => {})
    }, 4000)
    return () => clearInterval(interval)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking?.status])

  async function handleCancel() {
    setCancelling(true)
    setError('')
    try {
      await api.cancelBooking(booking.id)
      const data = await api.latestBooking()
      onBookingChange(data.booking)
      setCancelConfirming(false)
    } catch (err) {
      setError(err.message)
    } finally {
      setCancelling(false)
    }
  }

  const isVideo = booking?.visit_type === 'video'
  const cancelArea = cancelConfirming ? (
    <div className="cancel-confirm">
      <span>정말 취소할까요?</span>
      <button type="button" className="rebook-link" onClick={handleCancel} disabled={cancelling}>
        {cancelling ? '취소 중...' : '네, 취소할게요'}
      </button>
      <button type="button" className="rebook-link" onClick={() => setCancelConfirming(false)}>아니요</button>
    </div>
  ) : (
    <button type="button" className="rebook-link" onClick={() => setCancelConfirming(true)}>예약 취소하기</button>
  )

  return (
    <div className="home">
      <div className="home-header">
        <div className="home-brand"><span className="dot"></span>내 예약</div>
      </div>

      {error && <p className="field-error">{error}</p>}

      {loading ? (
        <div className="hero-card">
          <p style={{ margin: 0, fontSize: 13, opacity: 0.9 }}>예약 정보를 불러오는 중...</p>
        </div>
      ) : booking && booking.status === 'confirmed' ? (
        <div className="hero-card done">
          <div className="hero-eyebrow">✓ 병원이 예약을 확정했어요{isVideo && ' · 📹 비대면 진료'}</div>
          <div className="hero-title">
            {booking.hospital_name}
            {booking.patient_name && <> · <b>{booking.patient_name}</b> 님</>}
            <br /><b>{booking.appointment_label}</b>, 예약번호 {booking.booking_code}
          </div>
          <div className="hero-row">
            {isVideo ? (
              <div className="info">
                <p>영상으로 진료받아요</p>
                <span>예약 시간에 맞춰 아래 버튼으로 입장해주세요</span>
              </div>
            ) : (
              <div className="info">
                <p>{booking.address || '진료 후 처방전을 받으면'}</p>
                <span>바로 약국으로 전송할 수 있어요</span>
              </div>
            )}
          </div>
          {isVideo ? (
            <>
              <button className="btn-rebook" onClick={onGotoVideo}>📹 영상 진료 입장하기</button>
              <div style={{ height: 8 }}></div>
              <button className="btn-rebook secondary" onClick={onGotoStatus}>💊 처방전 확인 · 약국에 보내기</button>
            </>
          ) : (
            <button className="btn-rebook" onClick={onGotoOCR}>처방전 촬영하러 가기</button>
          )}
          <div style={{ height: 10 }}></div>
          {cancelArea}
        </div>
      ) : booking && booking.status === 'pending' ? (
        <div className="hero-card pending">
          <div className="hero-eyebrow">⏳ 병원에서 확인하고 있어요{isVideo && ' · 📹 비대면 진료'}</div>
          <div className="hero-title">
            {booking.hospital_name}
            {booking.patient_name && <> · <b>{booking.patient_name}</b> 님</>}
            <br /><b>{booking.appointment_label}</b> 예약 요청
          </div>
          <div className="hero-row">
            <div className="info">
              <p>병원이 확정하면 자동으로 알려드려요</p>
              <span>예약번호 {booking.booking_code}</span>
            </div>
          </div>
          {cancelArea}
        </div>
      ) : booking && booking.status === 'rejected' ? (
        <div className="hero-card rejected">
          <div className="hero-eyebrow">병원에서 이 예약을 거절했어요</div>
          <div className="hero-title">{booking.hospital_name}<br />다른 병원을 찾아볼까요?</div>
          <div className="hero-row">
            <div className="info">
              <p>다른 병원을 검색해서 다시 예약해보세요</p>
              <span>예약번호 {booking.booking_code}</span>
            </div>
          </div>
        </div>
      ) : (
        <div className="hero-card">
          <div className="hero-eyebrow">진행 중인 예약이 없어요</div>
          <div className="hero-title">병원을 찾아 <b>예약</b>해보세요</div>
        </div>
      )}

      {!loading && (!booking || booking.status === 'rejected' || booking.status === 'cancelled') && (
        <div style={{ marginTop: 14 }}>
          <button className="bs-btn primary" onClick={onGotoHome}>🏥 병원 방문 예약하러 가기</button>
          <div style={{ height: 8 }}></div>
          <button className="bs-btn" onClick={onGotoTelemedicine}>📹 비대면(영상) 진료 예약하러 가기</button>
        </div>
      )}
    </div>
  )
}
