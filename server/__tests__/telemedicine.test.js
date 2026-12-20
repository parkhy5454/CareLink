import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import request from 'supertest'
import {
  app, setupTestDb, closeTestDb, resetTransactionalTables, seedTestFacilities,
  signupTestUser, createStaffAccount, TEST_HOSPITAL_CODE, TEST_PHARMACY_CODE
} from './helpers.js'
import { pool } from '../db.js'

const OTHER_HOSPITAL_CODE = 'TEST_HOSPITAL_2'

beforeAll(async () => {
  await setupTestDb()
})

afterAll(async () => {
  await closeTestDb()
})

beforeEach(async () => {
  await resetTransactionalTables()
  await pool.query('TRUNCATE TABLE video_signals RESTART IDENTITY')
  await seedTestFacilities()
  await pool.query(
    `INSERT INTO hospitals (code, name, type, sido, sigungu, address, phone, lat, lng)
     VALUES ($1, '다른테스트의원', '의원', '서울', '중구', '서울 중구 테스트로 9', '02-999-9999', 37.5665, 126.9780)
     ON CONFLICT (code) DO NOTHING`,
    [OTHER_HOSPITAL_CODE]
  )
  await pool.query('UPDATE hospitals SET telemedicine_available = false WHERE code IN ($1, $2)', [TEST_HOSPITAL_CODE, OTHER_HOSPITAL_CODE])
})

async function hospitalToken(code = TEST_HOSPITAL_CODE) {
  const username = `hstaff${Date.now()}${Math.random().toString(36).slice(2)}`
  await createStaffAccount({ role: 'hospital', facilityCode: code, username, password: 'hosp1234' })
  const res = await request(app).post('/api/auth/staff/login').send({ username, password: 'hosp1234' })
  return res.body.token
}

async function pharmacyToken() {
  const username = `pstaff${Date.now()}${Math.random().toString(36).slice(2)}`
  await createStaffAccount({ role: 'pharmacy', facilityCode: TEST_PHARMACY_CODE, username, password: 'pharm1234' })
  const res = await request(app).post('/api/auth/staff/login').send({ username, password: 'pharm1234' })
  return res.body.token
}

async function enableTelemedicine(token) {
  return request(app).post('/api/hospital/telemedicine').set('Authorization', `Bearer ${token}`).send({ available: true })
}

async function firstPatientId(token) {
  const res = await request(app).get('/api/family-members').set('Authorization', `Bearer ${token}`)
  return res.body.members[0].id
}

async function bookVideo(userToken, extra = {}) {
  const patientId = await firstPatientId(userToken)
  return request(app).post('/api/bookings').set('Authorization', `Bearer ${userToken}`).send({
    hospitalCode: TEST_HOSPITAL_CODE,
    appointmentLabel: '내일 오전 10시',
    patientId,
    visitType: 'video',
    telemedicineConsent: true,
    ...extra
  })
}

// 비대면 예약 + 병원 확정까지 한 번에 하고 { room, bookingId, hToken, uToken }을 돌려줌
async function confirmedVideoBooking() {
  const hToken = await hospitalToken()
  await enableTelemedicine(hToken)
  const { token: uToken } = await signupTestUser(request)
  const created = await bookVideo(uToken)
  const bookingId = created.body.booking.id
  await request(app).post(`/api/hospital/bookings/${bookingId}/confirm`).set('Authorization', `Bearer ${hToken}`)
  return { room: created.body.booking.video_room, bookingId, hToken, uToken }
}

describe('병원 비대면 진료 설정', () => {
  test('기본값은 꺼짐이고, 켜고 끌 수 있다', async () => {
    const hToken = await hospitalToken()
    const before = await request(app).get('/api/hospital/telemedicine').set('Authorization', `Bearer ${hToken}`)
    expect(before.body.available).toBe(false)

    const on = await enableTelemedicine(hToken)
    expect(on.status).toBe(200)
    expect(on.body.available).toBe(true)

    const off = await request(app).post('/api/hospital/telemedicine').set('Authorization', `Bearer ${hToken}`).send({ available: false })
    expect(off.body.available).toBe(false)
  })

  test('켜기/끄기 값이 없으면 400, 로그인 없이는 401', async () => {
    const hToken = await hospitalToken()
    const bad = await request(app).post('/api/hospital/telemedicine').set('Authorization', `Bearer ${hToken}`).send({})
    expect(bad.status).toBe(400)
    const noAuth = await request(app).get('/api/hospital/telemedicine')
    expect(noAuth.status).toBe(401)
  })

  test('약국 직원은 병원 설정을 바꿀 수 없다', async () => {
    const pToken = await pharmacyToken()
    const res = await request(app).post('/api/hospital/telemedicine').set('Authorization', `Bearer ${pToken}`).send({ available: true })
    expect(res.status).toBe(403)
  })

  test('병원 검색에서 비대면 가능 병원만 걸러볼 수 있다', async () => {
    const hToken = await hospitalToken()
    await enableTelemedicine(hToken)

    const all = await request(app).get('/api/hospitals/search').query({ q: '테스트' })
    expect(all.body.hospitals.length).toBeGreaterThanOrEqual(2)

    const only = await request(app).get('/api/hospitals/search').query({ q: '테스트', telemedicineOnly: 'true' })
    expect(only.body.hospitals.map((h) => h.code)).toEqual([TEST_HOSPITAL_CODE])
    expect(only.body.hospitals[0].telemedicine_available).toBe(true)
  })

  test('시간표 조회에서 비대면 제공 여부를 알려준다', async () => {
    const hToken = await hospitalToken()
    await enableTelemedicine(hToken)
    const res = await request(app).get(`/api/hospitals/${TEST_HOSPITAL_CODE}/slots`)
    expect(res.body.hospital.telemedicine_available).toBe(true)
  })
})

describe('비대면 예약', () => {
  test('비대면을 제공하지 않는 병원에는 비대면 예약을 할 수 없다', async () => {
    const { token } = await signupTestUser(request)
    const res = await bookVideo(token)
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/비대면/)
  })

  test('안내 동의 없이는 비대면 예약을 할 수 없다', async () => {
    const hToken = await hospitalToken()
    await enableTelemedicine(hToken)
    const { token } = await signupTestUser(request)
    const res = await bookVideo(token, { telemedicineConsent: false })
    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/동의/)
  })

  test('정상 비대면 예약은 영상방 이름이 생기고, 방문 예약에는 없다', async () => {
    const hToken = await hospitalToken()
    await enableTelemedicine(hToken)
    const { token } = await signupTestUser(request)
    const res = await bookVideo(token)
    expect(res.status).toBe(200)
    expect(res.body.booking.visit_type).toBe('video')
    expect(res.body.booking.video_room).toMatch(/^[0-9a-f]{32}$/)

    const patientId = await firstPatientId(token)
    const visit = await request(app).post('/api/bookings').set('Authorization', `Bearer ${token}`)
      .send({ hospitalCode: TEST_HOSPITAL_CODE, appointmentLabel: '내일 오전 11시', patientId })
    expect(visit.body.booking.visit_type).toBe('in_person')
    expect(visit.body.booking.video_room).toBeNull()
  })

  test('병원 예약 목록에 비대면 표시가 보인다', async () => {
    const hToken = await hospitalToken()
    await enableTelemedicine(hToken)
    const { token } = await signupTestUser(request)
    await bookVideo(token)
    const list = await request(app).get('/api/hospital/bookings').set('Authorization', `Bearer ${hToken}`)
    expect(list.body.bookings[0].visit_type).toBe('video')
  })
})

describe('영상통화방', () => {
  test('병원이 확정하기 전에는 입장할 수 없다', async () => {
    const hToken = await hospitalToken()
    await enableTelemedicine(hToken)
    const { token } = await signupTestUser(request)
    const created = await bookVideo(token)
    const res = await request(app).get(`/api/telemedicine/rooms/${created.body.booking.video_room}`).set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(400)
  })

  test('확정 후에는 환자와 해당 병원이 입장할 수 있고 ICE 서버 정보를 받는다', async () => {
    const { room, uToken, hToken } = await confirmedVideoBooking()
    const patient = await request(app).get(`/api/telemedicine/rooms/${room}`).set('Authorization', `Bearer ${uToken}`)
    expect(patient.status).toBe(200)
    expect(patient.body.role).toBe('patient')
    expect(patient.body.iceServers[0].urls.length).toBeGreaterThan(0)

    const hospital = await request(app).get(`/api/telemedicine/rooms/${room}`).set('Authorization', `Bearer ${hToken}`)
    expect(hospital.status).toBe(200)
    expect(hospital.body.role).toBe('hospital')
  })

  test('다른 환자나 다른 병원 직원은 들어올 수 없다', async () => {
    const { room } = await confirmedVideoBooking()
    const { token: stranger } = await signupTestUser(request)
    const r1 = await request(app).get(`/api/telemedicine/rooms/${room}`).set('Authorization', `Bearer ${stranger}`)
    expect(r1.status).toBe(403)

    const otherHospital = await hospitalToken(OTHER_HOSPITAL_CODE)
    const r2 = await request(app).get(`/api/telemedicine/rooms/${room}`).set('Authorization', `Bearer ${otherHospital}`)
    expect(r2.status).toBe(403)

    const pToken = await pharmacyToken()
    const r3 = await request(app).get(`/api/telemedicine/rooms/${room}`).set('Authorization', `Bearer ${pToken}`)
    expect(r3.status).toBe(403)

    const r4 = await request(app).get(`/api/telemedicine/rooms/${room}`)
    expect(r4.status).toBe(401)
  })

  test('없는 방 이름은 404', async () => {
    const { token } = await signupTestUser(request)
    const res = await request(app).get('/api/telemedicine/rooms/nope').set('Authorization', `Bearer ${token}`)
    expect(res.status).toBe(404)
  })

  test('연결 신호는 상대방에게만 전달되고, 내 신호는 나에게 오지 않는다', async () => {
    const { room, uToken, hToken } = await confirmedVideoBooking()
    const P = (m, p, t, body) => request(app)[m](p).set('Authorization', `Bearer ${t}`).send(body)

    await P('post', `/api/telemedicine/rooms/${room}/join`, uToken)
    await P('post', `/api/telemedicine/rooms/${room}/signal`, uToken, { type: 'ready', payload: { sid: 'a' } })

    const hSees = await request(app).get(`/api/telemedicine/rooms/${room}/signals?since=0`).set('Authorization', `Bearer ${hToken}`)
    expect(hSees.body.signals.map((s) => s.type)).toEqual(['ready'])
    expect(hSees.body.signals[0].payload).toEqual({ sid: 'a' })

    const uSeesOwn = await request(app).get(`/api/telemedicine/rooms/${room}/signals?since=0`).set('Authorization', `Bearer ${uToken}`)
    expect(uSeesOwn.body.signals).toEqual([])

    await P('post', `/api/telemedicine/rooms/${room}/signal`, hToken, { type: 'offer', payload: { sid: 'b', sdp: 'x' } })
    const uSees = await request(app).get(`/api/telemedicine/rooms/${room}/signals?since=0`).set('Authorization', `Bearer ${uToken}`)
    expect(uSees.body.signals.map((s) => s.type)).toEqual(['offer'])

    // since 이후 것만 받아온다
    const lastId = hSees.body.signals[0].id
    const hAgain = await request(app).get(`/api/telemedicine/rooms/${room}/signals?since=${lastId}`).set('Authorization', `Bearer ${hToken}`)
    expect(hAgain.body.signals).toEqual([])
  })

  test('알 수 없는 신호 종류는 400', async () => {
    const { room, uToken } = await confirmedVideoBooking()
    const res = await request(app).post(`/api/telemedicine/rooms/${room}/signal`).set('Authorization', `Bearer ${uToken}`).send({ type: 'hack' })
    expect(res.status).toBe(400)
  })

  test('다시 입장하면 내 예전 신호만 지워진다', async () => {
    const { room, uToken, hToken } = await confirmedVideoBooking()
    await request(app).post(`/api/telemedicine/rooms/${room}/signal`).set('Authorization', `Bearer ${uToken}`).send({ type: 'ready' })
    await request(app).post(`/api/telemedicine/rooms/${room}/signal`).set('Authorization', `Bearer ${hToken}`).send({ type: 'offer' })

    await request(app).post(`/api/telemedicine/rooms/${room}/join`).set('Authorization', `Bearer ${uToken}`)

    const hSees = await request(app).get(`/api/telemedicine/rooms/${room}/signals?since=0`).set('Authorization', `Bearer ${hToken}`)
    expect(hSees.body.signals).toEqual([])
    const uSees = await request(app).get(`/api/telemedicine/rooms/${room}/signals?since=0`).set('Authorization', `Bearer ${uToken}`)
    expect(uSees.body.signals.map((s) => s.type)).toEqual(['offer'])
  })

  test('진료 종료는 병원만 할 수 있고, 환자에게 종료 신호가 간다', async () => {
    const { room, uToken, hToken } = await confirmedVideoBooking()
    const byPatient = await request(app).post(`/api/telemedicine/rooms/${room}/end`).set('Authorization', `Bearer ${uToken}`)
    expect(byPatient.status).toBe(403)

    const byHospital = await request(app).post(`/api/telemedicine/rooms/${room}/end`).set('Authorization', `Bearer ${hToken}`)
    expect(byHospital.status).toBe(200)

    const uSees = await request(app).get(`/api/telemedicine/rooms/${room}/signals?since=0`).set('Authorization', `Bearer ${uToken}`)
    expect(uSees.body.signals.map((s) => s.type)).toEqual(['bye'])
  })

  test('예약을 취소하면 방에 들어갈 수 없다', async () => {
    const { room, bookingId, uToken } = await confirmedVideoBooking()
    await request(app).post(`/api/bookings/${bookingId}/cancel`).set('Authorization', `Bearer ${uToken}`)
    const res = await request(app).get(`/api/telemedicine/rooms/${room}`).set('Authorization', `Bearer ${uToken}`)
    expect(res.status).toBe(400)
  })
})

describe('비대면 진료 처방전', () => {
  const rx = { prescriptionText: '타이레놀 500mg 1정씩\n아목시실린 250mg 1캡슐씩', dosageTotalDays: 3, dosageTimesPerDay: 3, note: '식후 30분' }

  test('의사가 처방을 발급하면 환자에게 issued 상태로 보인다', async () => {
    const { bookingId, hToken, uToken } = await confirmedVideoBooking()
    const res = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send(rx)
    expect(res.status).toBe(200)
    expect(res.body.prescription.status).toBe('issued')
    expect(res.body.prescription.source).toBe('telemedicine')

    const latest = await request(app).get('/api/prescriptions/latest').set('Authorization', `Bearer ${uToken}`)
    expect(latest.body.prescription.status).toBe('issued')
    expect(latest.body.prescription.prescription_text).toContain('타이레놀')
    expect(latest.body.prescription.hospital_lat).toBeCloseTo(37.5665)
    expect(latest.body.prescription.dosage_total_days).toBe(3)

    const list = await request(app).get('/api/hospital/bookings').set('Authorization', `Bearer ${hToken}`)
    expect(list.body.bookings[0].telemedicine_prescription_id).toBe(res.body.prescription.id)
  })

  test('처방 내용이 비어 있으면 400, 이미 발급했으면 409', async () => {
    const { bookingId, hToken } = await confirmedVideoBooking()
    const empty = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send({ prescriptionText: '  ' })
    expect(empty.status).toBe(400)

    const badDays = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send({ ...rx, dosageTotalDays: 0 })
    expect(badDays.status).toBe(400)

    await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send(rx)
    const again = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send(rx)
    expect(again.status).toBe(409)
  })

  test('방문 진료 예약이나 다른 병원 예약에는 발급할 수 없다', async () => {
    const hToken = await hospitalToken()
    await enableTelemedicine(hToken)
    const { token } = await signupTestUser(request)
    const patientId = await firstPatientId(token)
    const visit = await request(app).post('/api/bookings').set('Authorization', `Bearer ${token}`)
      .send({ hospitalCode: TEST_HOSPITAL_CODE, appointmentLabel: '모레 오전 10시', patientId })
    await request(app).post(`/api/hospital/bookings/${visit.body.booking.id}/confirm`).set('Authorization', `Bearer ${hToken}`)
    const res = await request(app).post(`/api/hospital/bookings/${visit.body.booking.id}/prescription`).set('Authorization', `Bearer ${hToken}`).send(rx)
    expect(res.status).toBe(400)

    const { bookingId } = await confirmedVideoBooking()
    const otherHospital = await hospitalToken(OTHER_HOSPITAL_CODE)
    const other = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${otherHospital}`).send(rx)
    expect(other.status).toBe(404)
  })

  test('환자가 약국을 골라 보내면 약국 대시보드에 처방 내용이 보인다', async () => {
    const { bookingId, hToken, uToken } = await confirmedVideoBooking()
    const issued = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send(rx)
    const id = issued.body.prescription.id

    // 약국 선택 전에는 약국 대시보드에 보이지 않는다
    const pToken = await pharmacyToken()
    const before = await request(app).get('/api/pharmacy/prescriptions').set('Authorization', `Bearer ${pToken}`)
    expect(before.body.prescriptions).toEqual([])

    const sent = await request(app).post(`/api/prescriptions/${id}/send`).set('Authorization', `Bearer ${uToken}`).send({ pharmacyCode: TEST_PHARMACY_CODE })
    expect(sent.status).toBe(200)
    expect(sent.body.prescription.status).toBe('pending')
    expect(sent.body.prescription.pharmacy_code).toBe(TEST_PHARMACY_CODE)

    const after = await request(app).get('/api/pharmacy/prescriptions').set('Authorization', `Bearer ${pToken}`)
    expect(after.body.prescriptions).toHaveLength(1)
    expect(after.body.prescriptions[0].source).toBe('telemedicine')
    expect(after.body.prescriptions[0].prescription_text).toContain('아목시실린')
    expect(after.body.prescriptions[0].has_image).toBe(false)
  })

  test('약국 없이 보내면 400, 두 번 보내거나 남의 처방전은 보낼 수 없다', async () => {
    const { bookingId, hToken, uToken } = await confirmedVideoBooking()
    const issued = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send(rx)
    const id = issued.body.prescription.id

    const noPharmacy = await request(app).post(`/api/prescriptions/${id}/send`).set('Authorization', `Bearer ${uToken}`).send({})
    expect(noPharmacy.status).toBe(400)

    const { token: stranger } = await signupTestUser(request)
    const byStranger = await request(app).post(`/api/prescriptions/${id}/send`).set('Authorization', `Bearer ${stranger}`).send({ pharmacyCode: TEST_PHARMACY_CODE })
    expect(byStranger.status).toBe(400)

    await request(app).post(`/api/prescriptions/${id}/send`).set('Authorization', `Bearer ${uToken}`).send({ pharmacyCode: TEST_PHARMACY_CODE })
    const twice = await request(app).post(`/api/prescriptions/${id}/send`).set('Authorization', `Bearer ${uToken}`).send({ pharmacyCode: TEST_PHARMACY_CODE })
    expect(twice.status).toBe(400)
  })

  test('약국이 거절해도 다른 약국으로 다시 보낼 때 처방 내용이 유지된다', async () => {
    const { bookingId, hToken, uToken } = await confirmedVideoBooking()
    const issued = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send(rx)
    const id = issued.body.prescription.id
    await request(app).post(`/api/prescriptions/${id}/send`).set('Authorization', `Bearer ${uToken}`).send({ pharmacyCode: TEST_PHARMACY_CODE })

    const pToken = await pharmacyToken()
    await request(app).post(`/api/pharmacy/prescriptions/${id}/reject`).set('Authorization', `Bearer ${pToken}`).send({ reason: '재고 없음' })

    const resent = await request(app).post(`/api/prescriptions/${id}/resend`).set('Authorization', `Bearer ${uToken}`).send({ pharmacyCode: 'TEST_PHARMACY_2' })
    expect(resent.status).toBe(200)
    expect(resent.body.prescription.source).toBe('telemedicine')
    expect(resent.body.prescription.prescription_text).toContain('타이레놀')
  })

  test('조제 완료까지 가면 복약 알림이 예약된다', async () => {
    const { bookingId, hToken, uToken } = await confirmedVideoBooking()
    const issued = await request(app).post(`/api/hospital/bookings/${bookingId}/prescription`).set('Authorization', `Bearer ${hToken}`).send(rx)
    const id = issued.body.prescription.id
    await request(app).post(`/api/prescriptions/${id}/send`).set('Authorization', `Bearer ${uToken}`).send({ pharmacyCode: TEST_PHARMACY_CODE })
    const pToken = await pharmacyToken()
    await request(app).post(`/api/pharmacy/prescriptions/${id}/accept`).set('Authorization', `Bearer ${pToken}`)
    const ready = await request(app).post(`/api/pharmacy/prescriptions/${id}/ready`).set('Authorization', `Bearer ${pToken}`)
    expect(ready.status).toBe(200)
    await new Promise((r) => setTimeout(r, 300))
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM medication_reminders WHERE prescription_id = $1', [id])
    expect(rows[0].n).toBeGreaterThan(0)
  })
})
