import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import request from 'supertest'
import {
  app, setupTestDb, closeTestDb, resetTransactionalTables, seedTestFacilities,
  signupTestUser, createStaffAccount, TEST_HOSPITAL_CODE, TEST_PHARMACY_CODE
} from './helpers.js'
import { pool } from '../db.js'

beforeAll(async () => { await setupTestDb() })
afterAll(async () => { await closeTestDb() })
beforeEach(async () => {
  await resetTransactionalTables()
  await pool.query('TRUNCATE TABLE facility_subscriptions, corporate_accounts RESTART IDENTITY CASCADE')
  await seedTestFacilities()
  delete process.env.BILLING_ENFORCE
})

async function login(role, code) {
  const username = `${role}${Date.now()}${Math.random().toString(36).slice(2)}`
  await createStaffAccount({ role, facilityCode: code, username, password: 'pass1234' })
  const res = await request(app).post('/api/auth/staff/login').send({ username, password: 'pass1234' })
  return res.body.token
}
const auth = (t) => ({ Authorization: `Bearer ${t}` })

describe('병원·약국 구독', () => {
  test('처음 보면 30일 체험이 시작돼요', async () => {
    const t = await login('hospital', TEST_HOSPITAL_CODE)
    const res = await request(app).get('/api/billing/facility').set(auth(t))
    expect(res.status).toBe(200)
    expect(res.body.subscription.status).toBe('trial')
    expect(res.body.subscription.features.telemedicine).toBe(true)
    expect(res.body.subscription.features.promoted).toBe(false)
    expect(res.body.subscription.plans.map((p) => p.key)).toEqual(['basic', 'pro'])
  })

  test('로그인 없이/관리자 토큰으로는 못 봐요', async () => {
    expect((await request(app).get('/api/billing/facility')).status).toBe(401)
    await createStaffAccount({ role: 'admin', username: 'adm_b', password: 'pass1234' })
    const a = await request(app).post('/api/auth/staff/login').send({ username: 'adm_b', password: 'pass1234' })
    expect((await request(app).get('/api/billing/facility').set(auth(a.body.token))).status).toBe(403)
  })

  test('신청 → 관리자 승인 → 활성, 프로면 검색 상단에 광고로 노출', async () => {
    const t = await login('hospital', TEST_HOSPITAL_CODE)
    await request(app).get('/api/billing/facility').set(auth(t))
    expect((await request(app).post('/api/billing/facility/request').set(auth(t)).send({ plan: 'gold' })).status).toBe(400)
    const reqRes = await request(app).post('/api/billing/facility/request').set(auth(t)).send({ plan: 'pro' })
    expect(reqRes.body.subscription.requestedPlan).toBe('pro')

    await createStaffAccount({ role: 'admin', username: 'adm_b2', password: 'pass1234' })
    const a = (await request(app).post('/api/auth/staff/login').send({ username: 'adm_b2', password: 'pass1234' })).body.token
    const ov = await request(app).get('/api/admin/billing/overview').set(auth(a))
    expect(ov.body.summary.pendingRequests).toBe(1)
    const sub = ov.body.subscriptions[0]
    const ok = await request(app).post(`/api/admin/billing/subscriptions/${sub.id}/approve`).set(auth(a)).send({ months: 2 })
    expect(ok.status).toBe(200)
    expect(ok.body.subscription.status).toBe('active')

    const mine = await request(app).get('/api/billing/facility').set(auth(t))
    expect(mine.body.subscription.plan).toBe('pro')
    expect(mine.body.subscription.priceKrw).toBe(99000)
    expect(mine.body.subscription.features.promoted).toBe(true)

    const search = await request(app).get('/api/hospitals/search?limit=50')
    expect(search.body.hospitals[0].code).toBe(TEST_HOSPITAL_CODE)
    expect(search.body.hospitals[0].is_promoted).toBe(true)
    expect(search.body.hospitals.slice(1).every((h) => h.is_promoted === false)).toBe(true)

    const ov2 = await request(app).get('/api/admin/billing/overview').set(auth(a))
    expect(ov2.body.summary.facilityMonthlyKrw).toBe(99000)
    expect(ov2.body.summary.activeSubscriptions).toBe(1)
  })

  test('기간이 끝나면 expired가 되고 광고도 내려가요', async () => {
    const t = await login('pharmacy', TEST_PHARMACY_CODE)
    await request(app).get('/api/billing/facility').set(auth(t))
    await pool.query(
      `UPDATE facility_subscriptions SET plan = 'pro', status = 'active', current_period_end = now() - interval '1 day' WHERE facility_code = $1`,
      [TEST_PHARMACY_CODE]
    )
    const mine = await request(app).get('/api/billing/facility').set(auth(t))
    expect(mine.body.subscription.status).toBe('expired')
    expect(mine.body.subscription.features.promoted).toBe(false)
    const search = await request(app).get('/api/pharmacies/search?limit=50')
    expect(search.body.pharmacies.every((p) => p.is_promoted === false)).toBe(true)
  })

  test('구독 강제 모드: 체험이 끝난 병원은 비대면 진료를 못 켜요', async () => {
    const t = await login('hospital', TEST_HOSPITAL_CODE)
    await request(app).get('/api/billing/facility').set(auth(t))
    await pool.query(`UPDATE facility_subscriptions SET trial_ends_at = now() - interval '1 day' WHERE facility_code = $1`, [TEST_HOSPITAL_CODE])
    // 강제 모드가 꺼져 있으면 그대로 켜져요
    expect((await request(app).post('/api/hospital/telemedicine').set(auth(t)).send({ available: true })).status).toBe(200)
    process.env.BILLING_ENFORCE = 'true'
    expect((await request(app).post('/api/hospital/telemedicine').set(auth(t)).send({ available: true })).status).toBe(402)
    // 끄는 건 언제든 가능
    expect((await request(app).post('/api/hospital/telemedicine').set(auth(t)).send({ available: false })).status).toBe(200)
  })

  test('관리자가 직접 구독 설정 / 해지', async () => {
    await createStaffAccount({ role: 'admin', username: 'adm_b3', password: 'pass1234' })
    const a = (await request(app).post('/api/auth/staff/login').send({ username: 'adm_b3', password: 'pass1234' })).body.token
    const bad = await request(app).post('/api/admin/billing/subscriptions').set(auth(a)).send({ facilityType: 'pharmacy', facilityCode: 'NOPE', plan: 'basic' })
    expect(bad.status).toBe(404)
    const ok = await request(app).post('/api/admin/billing/subscriptions').set(auth(a)).send({ facilityType: 'pharmacy', facilityCode: TEST_PHARMACY_CODE, plan: 'basic', months: 3 })
    expect(ok.status).toBe(200)
    const cancel = await request(app).post(`/api/admin/billing/subscriptions/${ok.body.subscription.id}/cancel`).set(auth(a))
    expect(cancel.status).toBe(200)
    const ov = await request(app).get('/api/admin/billing/overview').set(auth(a))
    expect(ov.body.subscriptions[0].status).toBe('canceled')
    expect(ov.body.summary.facilityMonthlyKrw).toBe(0)
  })
})

describe('이용자 프리미엄 · 기업 복지', () => {
  async function adminToken() {
    await createStaffAccount({ role: 'admin', username: `adm_${Math.random().toString(36).slice(2)}`, password: 'pass1234' })
    const { rows } = await pool.query(`SELECT username FROM staff_accounts WHERE role = 'admin' ORDER BY id DESC LIMIT 1`)
    return (await request(app).post('/api/auth/staff/login').send({ username: rows[0].username, password: 'pass1234' })).body.token
  }

  test('무료 체험은 한 번만', async () => {
    const { token } = await signupTestUser(request)
    const before = await request(app).get('/api/billing/me').set(auth(token))
    expect(before.body.premium).toBe(false)
    expect(before.body.familyLimit).toBe(4)
    const t1 = await request(app).post('/api/billing/me/trial').set(auth(token))
    expect(t1.status).toBe(200)
    expect(t1.body.premium).toBe(true)
    expect(t1.body.source).toBe('trial')
    expect(t1.body.familyLimit).toBe(12)
    expect((await request(app).post('/api/billing/me/trial').set(auth(token))).status).toBe(409)
  })

  test('가족 등록: 무료는 4명까지, 프리미엄이면 더 가능', async () => {
    const { token } = await signupTestUser(request)
    await request(app).get('/api/family-members').set(auth(token)) // 본인 1명
    for (let i = 0; i < 3; i++) {
      const r = await request(app).post('/api/family-members').set(auth(token)).send({ name: `가족${i}`, relationship: '자녀' })
      expect(r.status).toBe(200)
    }
    const blocked = await request(app).post('/api/family-members').set(auth(token)).send({ name: '다섯째', relationship: '자녀' })
    expect(blocked.status).toBe(402)
    expect(blocked.body.code).toBe('FAMILY_LIMIT')
    await request(app).post('/api/billing/me/trial').set(auth(token))
    expect((await request(app).post('/api/family-members').set(auth(token)).send({ name: '다섯째', relationship: '자녀' })).status).toBe(200)
  })

  test('기업 계정 만들기 → 직원이 코드 입력 → 프리미엄, 인원 초과/종료/잘못된 코드', async () => {
    const a = await adminToken()
    expect((await request(app).post('/api/admin/billing/corporates').set(auth(a)).send({ name: '', seats: 3 })).status).toBe(400)
    expect((await request(app).post('/api/admin/billing/corporates').set(auth(a)).send({ name: '가나다상사', seats: 0 })).status).toBe(400)
    const c = await request(app).post('/api/admin/billing/corporates').set(auth(a)).send({ name: '가나다상사', seats: 1, months: 6 })
    expect(c.status).toBe(200)
    const code = c.body.corporate.code
    expect(code).toMatch(/^CO-[0-9A-F]{8}$/)

    const u1 = await signupTestUser(request)
    const u2 = await signupTestUser(request)
    expect((await request(app).post('/api/billing/me/corporate').set(auth(u1.token)).send({ code: 'CO-ZZZZ' })).status).toBe(404)
    const ok = await request(app).post('/api/billing/me/corporate').set(auth(u1.token)).send({ code: code.toLowerCase() })
    expect(ok.status).toBe(200)
    expect(ok.body.premium).toBe(true)
    expect(ok.body.source).toBe('corporate')
    expect(ok.body.corporate.name).toBe('가나다상사')
    // 같은 코드 한 번 더 / 자리가 없을 때
    expect((await request(app).post('/api/billing/me/corporate').set(auth(u1.token)).send({ code })).status).toBe(409)
    expect((await request(app).post('/api/billing/me/corporate').set(auth(u2.token)).send({ code })).status).toBe(409)

    const ov = await request(app).get('/api/admin/billing/overview').set(auth(a))
    expect(ov.body.corporates[0].usedSeats).toBe(1)
    expect(ov.body.summary.corporateMonthlyKrw).toBe(3000)
    expect(ov.body.summary.premiumUsers).toBe(0) // 기업 소속은 premium_until이 아니라 기업 상태로 계산

    // 기업이 종료되면 프리미엄도 끝
    await request(app).post(`/api/admin/billing/corporates/${c.body.corporate.id}/end`).set(auth(a))
    const after = await request(app).get('/api/billing/me').set(auth(u1.token))
    expect(after.body.premium).toBe(false)
    expect((await request(app).post('/api/billing/me/corporate').set(auth(u2.token)).send({ code })).status).toBe(404)
  })

  test('기업 연결 해제', async () => {
    const a = await adminToken()
    const c = await request(app).post('/api/admin/billing/corporates').set(auth(a)).send({ name: '회사', seats: 5 })
    const u = await signupTestUser(request)
    await request(app).post('/api/billing/me/corporate').set(auth(u.token)).send({ code: c.body.corporate.code })
    const off = await request(app).delete('/api/billing/me/corporate').set(auth(u.token))
    expect(off.body.premium).toBe(false)
    expect(off.body.corporate).toBe(null)
  })

  test('로그인 없이 접근 불가', async () => {
    expect((await request(app).get('/api/billing/me')).status).toBe(401)
    expect((await request(app).get('/api/admin/billing/overview')).status).toBe(401)
  })
})
