import { Router } from 'express'
import jwt from 'jsonwebtoken'
import { pool } from './db.js'
import { staffAuthMiddleware } from './staffAuth.js'
import { notifyUser } from './notify.js'
import { canUseTelemedicine } from './billing.js'

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-secret-change-me'
const requireHospitalStaff = staffAuthMiddleware('hospital')

// ───────────────────────── 영상통화 방 (환자 + 병원 공용) ─────────────────────────
// 영상/음성은 이 서버를 거치지 않고 두 사람의 기기끼리 직접 연결돼요(WebRTC).
// 서버는 "연결하자"는 짧은 메시지(signal)만 전달해주는 우체통 역할을 해요.
export const roomRouter = Router()

const SIGNAL_TYPES = new Set(['ready', 'offer', 'answer', 'candidate', 'bye'])

// 환자 토큰/병원 직원 토큰 중 어느 쪽이든 받아서, 이 예약의 당사자인지 확인합니다.
async function roomAuth(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : null
  if (!token) return res.status(401).json({ error: '로그인이 필요해요' })

  let payload
  try {
    payload = jwt.verify(token, JWT_SECRET)
  } catch {
    return res.status(401).json({ error: '세션이 만료됐어요, 다시 로그인해주세요' })
  }

  try {
    const { rows } = await pool.query(
      `SELECT b.*, h.name AS hospital_display_name
       FROM bookings b LEFT JOIN hospitals h ON h.code = b.hospital_code
       WHERE b.video_room = $1`,
      [req.params.room]
    )
    if (rows.length === 0) return res.status(404).json({ error: '영상 진료방을 찾을 수 없어요' })
    const booking = rows[0]

    let role = null
    if (payload.role === 'hospital') {
      if (payload.facilityCode === booking.hospital_code) role = 'hospital'
    } else if (payload.userId && payload.userId === booking.user_id) {
      role = 'patient'
    }
    if (!role) return res.status(403).json({ error: '이 진료방에 들어갈 권한이 없어요' })

    if (booking.visit_type !== 'video' || booking.status !== 'confirmed') {
      return res.status(400).json({ error: '병원이 예약을 확정한 비대면 진료만 입장할 수 있어요' })
    }

    req.role = role
    req.booking = booking
    next()
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '진료방을 확인하는 중 문제가 발생했어요' })
  }
}

// 기본은 구글 공개 STUN 서버만 사용해요. 일부 통신망(특히 모바일 데이터)에서는 직접 연결이 안 될 수 있어서,
// 나중에 TURN 서버를 구하면 Render 환경변수(TURN_URL, TURN_USERNAME, TURN_CREDENTIAL)만 넣으면 자동으로 사용돼요.
function buildIceServers() {
  const servers = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }]
  if (process.env.TURN_URL) {
    servers.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || '',
      credential: process.env.TURN_CREDENTIAL || ''
    })
  }
  return servers
}

roomRouter.get('/rooms/:room', roomAuth, (req, res) => {
  const b = req.booking
  res.json({
    role: req.role,
    iceServers: buildIceServers(),
    booking: {
      id: b.id,
      hospitalName: b.hospital_display_name || b.hospital_name,
      patientName: b.patient_name,
      appointmentLabel: b.appointment_label,
      endedAt: b.video_ended_at
    }
  })
})

// 입장: 내가 예전에 남긴 메시지를 비우고(새로고침/재입장 대비), 진료 시작 시각을 기록
roomRouter.post('/rooms/:room/join', roomAuth, async (req, res) => {
  try {
    await pool.query('DELETE FROM video_signals WHERE room = $1 AND sender = $2', [req.params.room, req.role])
    await pool.query(
      `UPDATE bookings SET video_started_at = COALESCE(video_started_at, now()), video_ended_at = NULL
       WHERE id = $1`,
      [req.booking.id]
    )
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '입장하는 중 문제가 발생했어요' })
  }
})

roomRouter.post('/rooms/:room/signal', roomAuth, async (req, res) => {
  try {
    const type = String(req.body.type || '')
    if (!SIGNAL_TYPES.has(type)) return res.status(400).json({ error: '알 수 없는 신호예요' })
    const payload = JSON.stringify(req.body.payload ?? null)
    if (payload.length > 30000) return res.status(400).json({ error: '신호가 너무 커요' })

    const { rows } = await pool.query(
      `INSERT INTO video_signals (room, sender, type, payload) VALUES ($1, $2, $3, $4) RETURNING id`,
      [req.params.room, req.role, type, payload]
    )
    res.json({ id: rows[0].id })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '신호를 보내는 중 문제가 발생했어요' })
  }
})

// 상대방이 보낸 신호만 가져옵니다 (since 이후 것만)
roomRouter.get('/rooms/:room/signals', roomAuth, async (req, res) => {
  try {
    const since = parseInt(req.query.since) || 0
    const { rows } = await pool.query(
      `SELECT id, type, payload FROM video_signals
       WHERE room = $1 AND sender <> $2 AND id > $3
       ORDER BY id ASC LIMIT 200`,
      [req.params.room, req.role, since]
    )
    const signals = rows.map((r) => ({ id: r.id, type: r.type, payload: r.payload ? JSON.parse(r.payload) : null }))
    res.json({ signals })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '신호를 받는 중 문제가 발생했어요' })
  }
})

// 진료 종료: 병원만 할 수 있고, 환자 화면에도 종료 신호가 전달돼요. 통신 기록(신호)은 바로 지웁니다.
roomRouter.post('/rooms/:room/end', roomAuth, async (req, res) => {
  try {
    if (req.role !== 'hospital') {
      return res.status(403).json({ error: '진료 종료는 병원에서만 할 수 있어요' })
    }
    await pool.query('UPDATE bookings SET video_ended_at = now() WHERE id = $1', [req.booking.id])
    await pool.query('DELETE FROM video_signals WHERE room = $1', [req.params.room])
    await pool.query(`INSERT INTO video_signals (room, sender, type, payload) VALUES ($1, 'hospital', 'bye', 'null')`, [req.params.room])
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '진료를 종료하는 중 문제가 발생했어요' })
  }
})

// ───────────────────────── 병원 담당자용 ─────────────────────────
export const hospitalTelemedicineRouter = Router()

hospitalTelemedicineRouter.get('/telemedicine', requireHospitalStaff, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT telemedicine_available FROM hospitals WHERE code = $1', [req.facilityCode])
    if (rows.length === 0) return res.status(404).json({ error: '병원 정보를 찾을 수 없어요' })
    res.json({ available: rows[0].telemedicine_available })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '비대면 진료 설정을 불러오는 중 문제가 발생했어요' })
  }
})

hospitalTelemedicineRouter.post('/telemedicine', requireHospitalStaff, async (req, res) => {
  try {
    if (typeof req.body.available !== 'boolean') {
      return res.status(400).json({ error: '켜기/끄기 값이 필요해요' })
    }
    // 구독 강제 모드(BILLING_ENFORCE=true)에서는 프로 요금제(또는 체험 중)인 병원만 켤 수 있어요. 끄는 건 언제든 가능해요.
    if (req.body.available && !(await canUseTelemedicine(req.facilityCode))) {
      return res.status(402).json({ error: '비대면 진료는 프로 요금제(또는 체험 기간)에서 쓸 수 있어요. 요금제 탭에서 신청해주세요' })
    }
    const { rows } = await pool.query(
      'UPDATE hospitals SET telemedicine_available = $1 WHERE code = $2 RETURNING telemedicine_available',
      [req.body.available, req.facilityCode]
    )
    if (rows.length === 0) return res.status(404).json({ error: '병원 정보를 찾을 수 없어요' })
    res.json({ available: rows[0].telemedicine_available })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '비대면 진료 설정을 저장하는 중 문제가 발생했어요' })
  }
})

// 비대면 진료 후 의사가 앱에서 처방전을 발급 (환자가 약국을 골라 보내면 약국에 전달돼요)
hospitalTelemedicineRouter.post('/bookings/:id/prescription', requireHospitalStaff, async (req, res) => {
  try {
    const text = String(req.body.prescriptionText || '').trim()
    const note = String(req.body.note || '').trim()
    if (!text) return res.status(400).json({ error: '처방 내용(약 이름, 용량 등)을 입력해주세요' })
    if (text.length > 3000 || note.length > 500) return res.status(400).json({ error: '내용이 너무 길어요' })

    const days = req.body.dosageTotalDays
    const times = req.body.dosageTimesPerDay
    if (days != null && !(Number.isInteger(days) && days >= 1 && days <= 365)) {
      return res.status(400).json({ error: '복용 일수는 1~365일 사이로 입력해주세요' })
    }
    if (times != null && !(Number.isInteger(times) && times >= 1 && times <= 6)) {
      return res.status(400).json({ error: '하루 복용 횟수는 1~6회 사이로 입력해주세요' })
    }

    const { rows: bookingRows } = await pool.query(
      `SELECT * FROM bookings WHERE id = $1 AND hospital_code = $2`,
      [req.params.id, req.facilityCode]
    )
    if (bookingRows.length === 0) return res.status(404).json({ error: '예약을 찾을 수 없어요' })
    const booking = bookingRows[0]
    if (booking.visit_type !== 'video' || booking.status !== 'confirmed') {
      return res.status(400).json({ error: '확정된 비대면 진료 예약에만 처방전을 발급할 수 있어요' })
    }

    const { rows: existing } = await pool.query(
      `SELECT id FROM prescriptions WHERE booking_id = $1 AND source = 'telemedicine'`,
      [booking.id]
    )
    if (existing.length > 0) return res.status(409).json({ error: '이미 처방전을 발급했어요' })

    const { rows } = await pool.query(
      `INSERT INTO prescriptions
         (booking_id, user_id, status, source, prescription_text, doctor_note, dosage_total_days, dosage_times_per_day)
       VALUES ($1, $2, 'issued', 'telemedicine', $3, $4, $5, $6)
       RETURNING id, booking_id, status, source, prescription_text, doctor_note, dosage_total_days, dosage_times_per_day, created_at`,
      [booking.id, booking.user_id, text, note || null, days ?? null, times ?? null]
    )

    const { rows: userRows } = await pool.query('SELECT phone FROM users WHERE id = $1', [booking.user_id])
    notifyUser({
      userId: booking.user_id,
      phone: userRows[0]?.phone,
      event: 'prescription_issued',
      message: `[내건강] ${booking.hospital_name}에서 처방전을 발급했어요. 앱에서 가까운 약국을 골라 보내주세요.`
    })

    res.json({ prescription: rows[0] })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '처방전을 발급하는 중 문제가 발생했어요' })
  }
})
