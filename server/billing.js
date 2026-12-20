import { Router } from 'express'
import crypto from 'crypto'
import { pool } from './db.js'
import { authMiddleware } from './auth.js'
import { staffAuthMiddleware } from './staffAuth.js'

// ───────────────────────── 요금표 (가격은 여기 한 곳에서만 고치면 돼요) ─────────────────────────
// ※ 아래 금액은 초안이에요. 정식 운영 전에 시장 상황과 법률 검토를 거쳐 정해주세요.
// ※ 진료·조제 "건당" 수수료는 받지 않고, 월 정액만 받는 구조예요 (의료법상 중개 수수료 논란 회피).
export const FACILITY_PLANS = {
  hospital: {
    basic: { label: '베이직', priceKrw: 49000, features: ['예약 접수·관리', '진료시간 설정', '리뷰 확인'] },
    pro: { label: '프로', priceKrw: 99000, features: ['베이직 전부', '비대면(영상) 진료', '검색 결과 상단 노출(광고 표시)'] }
  },
  pharmacy: {
    basic: { label: '베이직', priceKrw: 29000, features: ['처방전 접수·관리', '복약 알림 연동'] },
    pro: { label: '프로', priceKrw: 59000, features: ['베이직 전부', '약국 선택 목록 상단 노출(광고 표시)'] }
  }
}
export const TRIAL_DAYS = 30
export const USER_TRIAL_DAYS = 30
export const FREE_FAMILY_LIMIT = 4 // 본인 포함 무료로 등록할 수 있는 가족 수
export const PREMIUM_FAMILY_LIMIT = 12

// 켜면(BILLING_ENFORCE=true) 구독이 없는 병원은 비대면 진료를 켤 수 없어요. 기본은 꺼짐(결제 연동 전이라 막지 않음).
export const billingEnforced = () => process.env.BILLING_ENFORCE === 'true'

const DAY = 24 * 60 * 60 * 1000
const addMonths = (date, n) => {
  const d = new Date(date)
  d.setMonth(d.getMonth() + n)
  return d
}

// DB 행 → 지금 시점의 실제 상태(체험/기간 만료 자동 반영)
export function effectiveSubscription(row, now = new Date()) {
  if (!row) return { status: 'none', plan: null, features: { telemedicine: false, promoted: false } }
  let status = row.status
  if (status === 'trial' && row.trial_ends_at && new Date(row.trial_ends_at) < now) status = 'expired'
  if (status === 'active' && row.current_period_end && new Date(row.current_period_end) < now) status = 'expired'

  // 체험 중에는 프로 기능을 모두 써볼 수 있어요. 단, 검색 상단 노출(광고)은 결제한 시설만 돼요.
  const paid = status === 'active'
  const featurePlan = status === 'trial' ? 'pro' : paid ? row.plan : null
  const features = {
    telemedicine: featurePlan === 'pro',
    promoted: paid && row.plan === 'pro'
  }
  return { status, plan: row.plan, features }
}

async function getOrCreateSubscription(type, code) {
  const { rows } = await pool.query('SELECT * FROM facility_subscriptions WHERE facility_type = $1 AND facility_code = $2', [type, code])
  if (rows.length > 0) return rows[0]
  const { rows: created } = await pool.query(
    `INSERT INTO facility_subscriptions (facility_type, facility_code, status, trial_ends_at)
     VALUES ($1, $2, 'trial', now() + ($3 || ' days')::interval)
     ON CONFLICT (facility_type, facility_code) DO UPDATE SET updated_at = facility_subscriptions.updated_at
     RETURNING *`,
    [type, code, TRIAL_DAYS]
  )
  return created[0]
}

// 병원이 비대면 진료를 켜도 되는지 (telemedicine.js에서 사용)
export async function canUseTelemedicine(hospitalCode) {
  if (!billingEnforced()) return true
  const row = await getOrCreateSubscription('hospital', hospitalCode)
  return effectiveSubscription(row).features.telemedicine
}

// 검색 상단에 "광고"로 노출할 시설 코드 목록
export async function promotedCodes(type) {
  const { rows } = await pool.query(
    `SELECT facility_code FROM facility_subscriptions
     WHERE facility_type = $1 AND status = 'active' AND plan = 'pro'
       AND (current_period_end IS NULL OR current_period_end >= now())`,
    [type]
  )
  return rows.map((r) => r.facility_code)
}

// ───────────────────────── 이용자 프리미엄 ─────────────────────────
export async function userPremiumInfo(userId) {
  const { rows } = await pool.query('SELECT premium_until, premium_trial_used_at FROM users WHERE id = $1', [userId])
  const user = rows[0] || {}
  const { rows: corp } = await pool.query(
    `SELECT c.id, c.name, c.status, c.expires_at
     FROM corporate_members m JOIN corporate_accounts c ON c.id = m.corporate_id
     WHERE m.user_id = $1`,
    [userId]
  )
  const now = new Date()
  const c = corp[0]
  const corporateActive = !!c && c.status === 'active' && (!c.expires_at || new Date(c.expires_at) >= now)
  const personalActive = !!user.premium_until && new Date(user.premium_until) >= now
  const premium = corporateActive || personalActive
  let until = null
  let source = null
  if (personalActive) { until = user.premium_until; source = 'trial' }
  if (corporateActive && (!until || (c.expires_at && new Date(c.expires_at) > new Date(until)))) {
    until = c.expires_at
    source = 'corporate'
  }
  return {
    premium,
    source,
    until,
    trialUsed: !!user.premium_trial_used_at,
    corporate: c ? { name: c.name, active: corporateActive } : null,
    familyLimit: premium ? PREMIUM_FAMILY_LIMIT : FREE_FAMILY_LIMIT
  }
}

export const userRouter = Router()

userRouter.get('/me', authMiddleware, async (req, res) => {
  try {
    res.json(await userPremiumInfo(req.userId))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '구독 정보를 불러오는 중 문제가 발생했어요' })
  }
})

// 30일 무료 체험 (계정당 1번)
userRouter.post('/me/trial', authMiddleware, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE users SET premium_until = now() + ($2 || ' days')::interval, premium_trial_used_at = now()
       WHERE id = $1 AND premium_trial_used_at IS NULL RETURNING id`,
      [req.userId, USER_TRIAL_DAYS]
    )
    if (rows.length === 0) return res.status(409).json({ error: '무료 체험은 계정당 한 번만 쓸 수 있어요' })
    res.json(await userPremiumInfo(req.userId))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '무료 체험을 시작하는 중 문제가 발생했어요' })
  }
})

// 회사에서 받은 기업 코드 입력
userRouter.post('/me/corporate', authMiddleware, async (req, res) => {
  const client = await pool.connect()
  try {
    const code = String(req.body.code || '').trim().toUpperCase()
    if (!code) return res.status(400).json({ error: '기업 코드를 입력해주세요' })

    await client.query('BEGIN')
    const { rows } = await client.query('SELECT * FROM corporate_accounts WHERE code = $1 FOR UPDATE', [code])
    const corp = rows[0]
    if (!corp || corp.status !== 'active' || (corp.expires_at && new Date(corp.expires_at) < new Date())) {
      await client.query('ROLLBACK')
      return res.status(404).json({ error: '사용할 수 없는 기업 코드예요. 코드를 다시 확인해주세요' })
    }
    const { rows: mine } = await client.query('SELECT corporate_id FROM corporate_members WHERE user_id = $1', [req.userId])
    if (mine.length > 0 && mine[0].corporate_id === corp.id) {
      await client.query('ROLLBACK')
      return res.status(409).json({ error: '이미 이 기업으로 등록돼 있어요' })
    }
    const { rows: cnt } = await client.query('SELECT COUNT(*) FROM corporate_members WHERE corporate_id = $1', [corp.id])
    if (Number(cnt[0].count) >= corp.seats) {
      await client.query('ROLLBACK')
      return res.status(409).json({ error: '이 기업의 이용 인원이 가득 찼어요. 회사 담당자에게 문의해주세요' })
    }
    await client.query(
      `INSERT INTO corporate_members (user_id, corporate_id) VALUES ($1, $2)
       ON CONFLICT (user_id) DO UPDATE SET corporate_id = EXCLUDED.corporate_id, joined_at = now()`,
      [req.userId, corp.id]
    )
    await client.query('COMMIT')
    res.json(await userPremiumInfo(req.userId))
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    console.error(err)
    res.status(500).json({ error: '기업 코드를 등록하는 중 문제가 발생했어요' })
  } finally {
    client.release()
  }
})

userRouter.delete('/me/corporate', authMiddleware, async (req, res) => {
  try {
    await pool.query('DELETE FROM corporate_members WHERE user_id = $1', [req.userId])
    res.json(await userPremiumInfo(req.userId))
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '기업 연결을 해제하는 중 문제가 발생했어요' })
  }
})

// ───────────────────────── 병원·약국 담당자 ─────────────────────────
export const facilityRouter = Router()
const requireFacilityStaff = [
  staffAuthMiddleware(),
  (req, res, next) => {
    if (req.staffRole !== 'hospital' && req.staffRole !== 'pharmacy') return res.status(403).json({ error: '권한이 없어요' })
    if (!req.facilityCode) return res.status(403).json({ error: '시설 정보가 없어요' })
    next()
  }
]

function subscriptionView(row, type) {
  const eff = effectiveSubscription(row)
  return {
    status: eff.status,
    plan: eff.plan,
    requestedPlan: row.requested_plan,
    trialEndsAt: row.trial_ends_at,
    currentPeriodEnd: row.current_period_end,
    priceKrw: row.price_krw,
    features: eff.features,
    plans: Object.entries(FACILITY_PLANS[type]).map(([key, p]) => ({ key, ...p })),
    enforced: billingEnforced()
  }
}

facilityRouter.get('/', requireFacilityStaff, async (req, res) => {
  try {
    const row = await getOrCreateSubscription(req.staffRole, req.facilityCode)
    res.json({ subscription: subscriptionView(row, req.staffRole) })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '요금제 정보를 불러오는 중 문제가 발생했어요' })
  }
})

// 요금제 신청 → 관리자가 입금 확인 후 승인하면 시작돼요
facilityRouter.post('/request', requireFacilityStaff, async (req, res) => {
  try {
    const plan = String(req.body.plan || '')
    if (!FACILITY_PLANS[req.staffRole][plan]) return res.status(400).json({ error: '요금제를 선택해주세요' })
    await getOrCreateSubscription(req.staffRole, req.facilityCode)
    const { rows } = await pool.query(
      `UPDATE facility_subscriptions SET requested_plan = $3, updated_at = now()
       WHERE facility_type = $1 AND facility_code = $2 RETURNING *`,
      [req.staffRole, req.facilityCode, plan]
    )
    res.json({ subscription: subscriptionView(rows[0], req.staffRole) })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '요금제를 신청하는 중 문제가 발생했어요' })
  }
})

facilityRouter.post('/cancel', requireFacilityStaff, async (req, res) => {
  try {
    await getOrCreateSubscription(req.staffRole, req.facilityCode)
    // 이미 낸 기간은 그대로 쓰고, 신청만 취소해요
    const { rows } = await pool.query(
      `UPDATE facility_subscriptions
       SET requested_plan = NULL,
           status = CASE WHEN status = 'active' AND current_period_end >= now() THEN 'active' ELSE 'canceled' END,
           updated_at = now()
       WHERE facility_type = $1 AND facility_code = $2 RETURNING *`,
      [req.staffRole, req.facilityCode]
    )
    res.json({ subscription: subscriptionView(rows[0], req.staffRole) })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '신청을 취소하는 중 문제가 발생했어요' })
  }
})

// ───────────────────────── 관리자 ─────────────────────────
export const adminRouter = Router()
const requireAdmin = staffAuthMiddleware('admin')

function makeCorporateCode() {
  return 'CO-' + crypto.randomBytes(4).toString('hex').toUpperCase()
}

adminRouter.get('/overview', requireAdmin, async (req, res) => {
  try {
    const { rows: subs } = await pool.query(
      `SELECT s.*, COALESCE(h.name, p.name) AS facility_name
       FROM facility_subscriptions s
       LEFT JOIN hospitals h ON s.facility_type = 'hospital' AND h.code = s.facility_code
       LEFT JOIN pharmacies p ON s.facility_type = 'pharmacy' AND p.code = s.facility_code
       ORDER BY (s.requested_plan IS NOT NULL) DESC, s.updated_at DESC
       LIMIT 200`
    )
    const { rows: corps } = await pool.query(
      `SELECT c.*, (SELECT COUNT(*) FROM corporate_members m WHERE m.corporate_id = c.id) AS used_seats
       FROM corporate_accounts c ORDER BY c.created_at DESC LIMIT 200`
    )
    const { rows: premiumUsers } = await pool.query(
      `SELECT COUNT(*) FROM users WHERE premium_until >= now()`
    )

    const subViews = subs.map((r) => {
      const eff = effectiveSubscription(r)
      return {
        id: r.id,
        facilityType: r.facility_type,
        facilityCode: r.facility_code,
        facilityName: r.facility_name || r.facility_code,
        status: eff.status,
        plan: r.plan,
        requestedPlan: r.requested_plan,
        trialEndsAt: r.trial_ends_at,
        currentPeriodEnd: r.current_period_end,
        priceKrw: r.price_krw
      }
    })
    const now = new Date()
    const corpViews = corps.map((c) => ({
      id: c.id,
      name: c.name,
      code: c.code,
      seats: c.seats,
      usedSeats: Number(c.used_seats),
      pricePerSeatKrw: c.price_per_seat_krw,
      contactName: c.contact_name,
      contactEmail: c.contact_email,
      status: c.status === 'active' && c.expires_at && new Date(c.expires_at) < now ? 'expired' : c.status,
      expiresAt: c.expires_at
    }))

    const facilityMrr = subViews.filter((s) => s.status === 'active').reduce((a, s) => a + (s.priceKrw || 0), 0)
    const corporateMrr = corpViews.filter((c) => c.status === 'active').reduce((a, c) => a + c.seats * c.pricePerSeatKrw, 0)

    res.json({
      summary: {
        monthlyRevenueKrw: facilityMrr + corporateMrr,
        facilityMonthlyKrw: facilityMrr,
        corporateMonthlyKrw: corporateMrr,
        activeSubscriptions: subViews.filter((s) => s.status === 'active').length,
        trialSubscriptions: subViews.filter((s) => s.status === 'trial').length,
        pendingRequests: subViews.filter((s) => s.requestedPlan).length,
        premiumUsers: Number(premiumUsers[0].count),
        activeCorporates: corpViews.filter((c) => c.status === 'active').length
      },
      subscriptions: subViews,
      corporates: corpViews,
      plans: FACILITY_PLANS,
      enforced: billingEnforced()
    })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '수익 현황을 불러오는 중 문제가 발생했어요' })
  }
})

// 신청 승인(입금 확인 후): 신청한 요금제로 시작, 이미 기간이 남아 있으면 그 뒤로 이어서 연장
async function activate(type, code, plan, months) {
  const price = FACILITY_PLANS[type][plan].priceKrw
  const { rows: cur } = await pool.query('SELECT current_period_end, status, plan FROM facility_subscriptions WHERE facility_type = $1 AND facility_code = $2', [type, code])
  const now = new Date()
  const curEnd = cur[0]?.status === 'active' && cur[0]?.plan === plan && cur[0]?.current_period_end && new Date(cur[0].current_period_end) > now
    ? new Date(cur[0].current_period_end)
    : now
  const end = addMonths(curEnd, months)
  const { rows } = await pool.query(
    `INSERT INTO facility_subscriptions (facility_type, facility_code, plan, status, current_period_end, price_krw)
     VALUES ($1, $2, $3, 'active', $4, $5)
     ON CONFLICT (facility_type, facility_code) DO UPDATE
       SET plan = EXCLUDED.plan, status = 'active', current_period_end = EXCLUDED.current_period_end,
           price_krw = EXCLUDED.price_krw, requested_plan = NULL, updated_at = now()
     RETURNING *`,
    [type, code, plan, end, price]
  )
  return rows[0]
}

adminRouter.post('/subscriptions/:id/approve', requireAdmin, async (req, res) => {
  try {
    const months = Math.min(Math.max(parseInt(req.body.months) || 1, 1), 24)
    const { rows } = await pool.query('SELECT * FROM facility_subscriptions WHERE id = $1', [req.params.id])
    const sub = rows[0]
    if (!sub) return res.status(404).json({ error: '구독을 찾을 수 없어요' })
    const plan = String(req.body.plan || sub.requested_plan || '')
    if (!FACILITY_PLANS[sub.facility_type][plan]) return res.status(400).json({ error: '승인할 요금제가 없어요' })
    const updated = await activate(sub.facility_type, sub.facility_code, plan, months)
    res.json({ subscription: { id: updated.id, status: 'active', plan: updated.plan, currentPeriodEnd: updated.current_period_end } })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '승인 처리 중 문제가 발생했어요' })
  }
})

// 신청 없이 관리자가 직접 시설에 구독을 걸어줄 때 (계약 체결 후 등)
adminRouter.post('/subscriptions', requireAdmin, async (req, res) => {
  try {
    const type = String(req.body.facilityType || '')
    const code = String(req.body.facilityCode || '').trim()
    const plan = String(req.body.plan || '')
    const months = Math.min(Math.max(parseInt(req.body.months) || 1, 1), 24)
    if (!FACILITY_PLANS[type]) return res.status(400).json({ error: '병원/약국 구분이 올바르지 않아요' })
    if (!FACILITY_PLANS[type][plan]) return res.status(400).json({ error: '요금제가 올바르지 않아요' })
    const { rows: exists } = await pool.query(`SELECT 1 FROM ${type === 'hospital' ? 'hospitals' : 'pharmacies'} WHERE code = $1`, [code])
    if (exists.length === 0) return res.status(404).json({ error: '시설 코드를 찾을 수 없어요' })
    const updated = await activate(type, code, plan, months)
    res.json({ subscription: { id: updated.id, status: 'active', plan: updated.plan, currentPeriodEnd: updated.current_period_end } })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '구독을 설정하는 중 문제가 발생했어요' })
  }
})

adminRouter.post('/subscriptions/:id/cancel', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `UPDATE facility_subscriptions SET status = 'canceled', requested_plan = NULL, updated_at = now()
       WHERE id = $1 RETURNING id`,
      [req.params.id]
    )
    if (rows.length === 0) return res.status(404).json({ error: '구독을 찾을 수 없어요' })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '해지 처리 중 문제가 발생했어요' })
  }
})

adminRouter.post('/corporates', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim()
    const seats = parseInt(req.body.seats)
    const months = Math.min(Math.max(parseInt(req.body.months) || 12, 1), 60)
    const pricePerSeat = req.body.pricePerSeatKrw === undefined ? 3000 : parseInt(req.body.pricePerSeatKrw)
    if (!name) return res.status(400).json({ error: '회사 이름을 입력해주세요' })
    if (!Number.isInteger(seats) || seats < 1 || seats > 100000) return res.status(400).json({ error: '이용 인원을 1명 이상으로 입력해주세요' })
    if (!Number.isInteger(pricePerSeat) || pricePerSeat < 0) return res.status(400).json({ error: '인원당 월 금액이 올바르지 않아요' })

    const expiresAt = addMonths(new Date(), months)
    let created
    for (let i = 0; i < 5 && !created; i++) {
      try {
        const { rows } = await pool.query(
          `INSERT INTO corporate_accounts (name, code, seats, price_per_seat_krw, contact_name, contact_email, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [name, makeCorporateCode(), seats, pricePerSeat, req.body.contactName || null, req.body.contactEmail || null, expiresAt]
        )
        created = rows[0]
      } catch (e) {
        if (e.code !== '23505') throw e // 코드가 겹치면 다시 만들기
      }
    }
    if (!created) return res.status(500).json({ error: '기업 코드를 만들지 못했어요. 다시 시도해주세요' })
    res.json({ corporate: { id: created.id, name: created.name, code: created.code, seats: created.seats, expiresAt: created.expires_at } })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '기업 계정을 만드는 중 문제가 발생했어요' })
  }
})

adminRouter.post('/corporates/:id/end', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`UPDATE corporate_accounts SET status = 'ended' WHERE id = $1 RETURNING id`, [req.params.id])
    if (rows.length === 0) return res.status(404).json({ error: '기업 계정을 찾을 수 없어요' })
    res.json({ ok: true })
  } catch (err) {
    console.error(err)
    res.status(500).json({ error: '종료 처리 중 문제가 발생했어요' })
  }
})
