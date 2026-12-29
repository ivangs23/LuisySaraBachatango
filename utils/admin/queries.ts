import { createSupabaseAdmin } from '@/utils/supabase/admin'
import { requireAdmin } from '@/utils/auth/require-admin'
import { displayName, fetchAll, orThrow, peopleById } from '@/utils/admin/fetch-all'

export type OverviewKpis = {
  totalStudents: number
  newThisWeek: number
  newToday: number
  activeSubs: number
  mrrEur: number
  monthRevenueEur: number
  prevMonthRevenueEur: number
  publishedCourses: number
  totalLessons: number
  pendingSubmissions: number
  oldestPendingDays: number | null
}

type PlanType = '1month' | '6months' | '1year' | null

const WEEK_MS = 7 * 86_400_000
const DAY_MS = 86_400_000

function startOfMonthUTC(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1))
}

/**
 * Toda consulta de DINERO filtra `refunded_at` e `is_demo`.
 *
 * Una compra demo escribe el PRECIO COMPLETO (`app/api/checkout/route.ts:61`)
 * con `is_demo: true`, así que una sola prueba desde /admin/pruebas inflaba los
 * ingresos de por vida; y un reembolso seguía contando como venta para siempre.
 * Las rutas de ACCESO ya filtraban `refunded_at`; las de reporte no.
 *
 * Excepción deliberada: `getStudentDetail` no filtra. Un admin mirando la ficha
 * de un alumno necesita ver que se le reembolsó.
 */
export async function getOverviewKpis(): Promise<OverviewKpis> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const now = new Date()
  const weekAgo = new Date(now.getTime() - WEEK_MS).toISOString()
  const dayAgo = new Date(now.getTime() - DAY_MS).toISOString()
  const monthStart = startOfMonthUTC(now).toISOString()
  const prevMonthStart = startOfMonthUTC(
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1))
  ).toISOString()

  const [
    studentsCount,
    newWeekCount,
    newTodayCount,
    activeSubsRows,
    monthPurchases,
    prevMonthPurchases,
    coursesCount,
    lessonsCount,
    pendingSubs,
    oldestPending,
  ] = await Promise.all([
    sb.from('profiles').select('id', { count: 'exact', head: true }),
    sb.from('profiles').select('id', { count: 'exact', head: true }).gte('created_at', weekAgo),
    sb.from('profiles').select('id', { count: 'exact', head: true }).gte('created_at', dayAgo),
    fetchAll<{ plan_type: PlanType }>('las suscripciones', (from, to) => sb.from('subscriptions')
      .select('plan_type', { count: 'exact' })
      .in('status', ['active', 'trialing'])
      .order('id').range(from, to)),
    fetchAll<{ amount_paid: number | null }>('las compras', (from, to) => sb.from('course_purchases')
      .select('amount_paid', { count: 'exact' })
      .is('refunded_at', null).eq('is_demo', false)
      .gte('created_at', monthStart)
      .order('id').range(from, to)),
    fetchAll<{ amount_paid: number | null }>('las compras', (from, to) => sb.from('course_purchases')
      .select('amount_paid', { count: 'exact' })
      .is('refunded_at', null).eq('is_demo', false)
      .gte('created_at', prevMonthStart)
      .lt('created_at', monthStart)
      .order('id').range(from, to)),
    sb.from('courses').select('id', { count: 'exact', head: true }).eq('is_published', true),
    sb.from('lessons').select('id', { count: 'exact', head: true }),
    sb.from('submissions').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    sb.from('submissions')
      .select('created_at')
      .eq('status', 'pending')
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle(),
  ])

  const { computeMRR, centsToEur } = await import('@/utils/admin/metrics')

  for (const res of [studentsCount, newWeekCount, newTodayCount, coursesCount, lessonsCount, pendingSubs, oldestPending]) {
    orThrow(res, 'el resumen')
  }

  const monthRev = monthPurchases.reduce((s, r) => s + centsToEur(r.amount_paid), 0)
  const prevMonthRev = prevMonthPurchases.reduce((s, r) => s + centsToEur(r.amount_paid), 0)

  const oldestDays = oldestPending.data?.created_at
    ? Math.floor((Date.now() - new Date(oldestPending.data.created_at).valueOf()) / DAY_MS)
    : null

  return {
    totalStudents: studentsCount.count ?? 0,
    newThisWeek: newWeekCount.count ?? 0,
    newToday: newTodayCount.count ?? 0,
    activeSubs: activeSubsRows.length,
    mrrEur: computeMRR(activeSubsRows),
    monthRevenueEur: monthRev,
    prevMonthRevenueEur: prevMonthRev,
    publishedCourses: coursesCount.count ?? 0,
    totalLessons: lessonsCount.count ?? 0,
    pendingSubmissions: pendingSubs.count ?? 0,
    oldestPendingDays: oldestDays,
  }
}

export type LatestStudent = {
  id: string
  full_name: string | null
  email: string | null
  avatar_url: string | null
  created_at: string
}

export type RecentPayment =
  | { kind: 'purchase'; userId: string; userName: string | null; courseTitle: string; amountEur: number; date: string }
  | { kind: 'subscription'; userId: string; userName: string | null; planType: string | null; date: string }

export type ActiveCourse = {
  id: string
  title: string
  image_url: string | null
  completedCount: number
}

export async function getLatestStudents(limit = 5): Promise<LatestStudent[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const { data } = orThrow(await sb
    .from('profiles')
    .select('id, full_name, email, avatar_url, created_at')
    .order('created_at', { ascending: false })
    .limit(limit), 'los últimos alumnos')
  return (data ?? []).map((r) => ({
    id: r.id as string,
    full_name: r.full_name as string | null,
    email: r.email as string | null,
    avatar_url: r.avatar_url as string | null,
    created_at: r.created_at as string,
  }))
}

export async function getRecentPayments(limit = 5): Promise<RecentPayment[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const { centsToEur } = await import('@/utils/admin/metrics')

  const [purchases, subs] = await Promise.all([
    sb.from('course_purchases')
      .select('user_id, amount_paid, created_at, courses(title)')
      .is('refunded_at', null).eq('is_demo', false)
      .order('created_at', { ascending: false })
      .limit(limit),
    sb.from('subscriptions')
      .select('user_id, plan_type, created_at')
      .order('created_at', { ascending: false })
      .limit(limit),
  ])

  orThrow(purchases, 'las últimas compras')
  orThrow(subs, 'las últimas suscripciones')

  type PurchaseRow = {
    user_id: string; amount_paid: number | null; created_at: string;
    courses: { title: string } | { title: string }[] | null;
  }
  type SubRow = { user_id: string; plan_type: string | null; created_at: string }

  const people = await peopleById(sb, [
    ...(purchases.data ?? []).map((r: PurchaseRow) => r.user_id),
    ...(subs.data ?? []).map((r: SubRow) => r.user_id),
  ])

  const pickFirst = <T,>(v: T | T[] | null): T | null =>
    Array.isArray(v) ? (v[0] ?? null) : v

  const merged: RecentPayment[] = [
    ...(purchases.data ?? []).map((r: PurchaseRow): RecentPayment => ({
      kind: 'purchase',
      userId: r.user_id,
      userName: displayName(people.get(r.user_id)),
      courseTitle: pickFirst(r.courses)?.title ?? '—',
      amountEur: centsToEur(r.amount_paid),
      date: r.created_at,
    })),
    ...(subs.data ?? []).map((r: SubRow): RecentPayment => ({
      kind: 'subscription',
      userId: r.user_id,
      userName: displayName(people.get(r.user_id)),
      planType: r.plan_type,
      date: r.created_at,
    })),
  ]

  return merged
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, limit)
}

export async function getActiveCourses(limit = 5): Promise<ActiveCourse[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()

  const sinceIso = new Date(Date.now() - 30 * 86_400_000).toISOString()

  // 1. recent completed lesson_progress with course_id via lessons join
  type Row = { lessons: { course_id: string } | { course_id: string }[] | null }
  const progress = await fetchAll<Row>('el progreso', (from, to) => sb
    .from('lesson_progress')
    .select('lessons!inner(course_id)', { count: 'exact' })
    .eq('is_completed', true)
    .gte('updated_at', sinceIso)
    .order('user_id').order('lesson_id').range(from, to))

  const counts = new Map<string, number>()
  for (const r of progress) {
    const lessons = Array.isArray(r.lessons) ? r.lessons[0] : r.lessons
    const cid = lessons?.course_id
    if (!cid) continue
    counts.set(cid, (counts.get(cid) ?? 0) + 1)
  }

  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)

  if (top.length === 0) return []

  const { data: courses } = await sb
    .from('courses')
    .select('id, title, image_url')
    .in('id', top.map(([id]) => id))

  const byId = new Map((courses ?? []).map(c => [c.id as string, c]))
  return top.map(([id, count]) => ({
    id,
    title: (byId.get(id)?.title as string) ?? '—',
    image_url: (byId.get(id)?.image_url as string | null) ?? null,
    completedCount: count,
  }))
}

export type RevenueDay = {
  date: string         // YYYY-MM-DD (UTC)
  purchases: number    // €
  subscriptions: number // €  (one-shot recognition on `created_at`, simple v1)
}

export async function getRevenueTimeseries(rangeDays: 30 | 90): Promise<RevenueDay[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const { centsToEur } = await import('@/utils/admin/metrics')
  const { PLAN_PRICES_EUR } = await import('@/utils/admin/plan-prices')

  const since = new Date(Date.now() - rangeDays * 86_400_000)
  since.setUTCHours(0, 0, 0, 0)
  const sinceIso = since.toISOString()

  const [purchases, subs] = await Promise.all([
    fetchAll<{ amount_paid: number | null; created_at: string }>('las compras', (from, to) => sb
      .from('course_purchases').select('amount_paid, created_at', { count: 'exact' })
      .is('refunded_at', null).eq('is_demo', false).gte('created_at', sinceIso)
      .order('id').range(from, to)),
    fetchAll<{ plan_type: PlanType; created_at: string }>('las suscripciones', (from, to) => sb
      .from('subscriptions').select('plan_type, created_at', { count: 'exact' })
      .gte('created_at', sinceIso)
      .order('id').range(from, to)),
  ])

  const buckets = new Map<string, RevenueDay>()
  for (let i = 0; i < rangeDays; i++) {
    const d = new Date(since)
    d.setUTCDate(d.getUTCDate() + i)
    const key = d.toISOString().slice(0, 10)
    buckets.set(key, { date: key, purchases: 0, subscriptions: 0 })
  }

  for (const r of purchases) {
    const key = r.created_at.slice(0, 10)
    const b = buckets.get(key); if (!b) continue
    b.purchases += centsToEur(r.amount_paid)
  }

  for (const r of subs) {
    const pt = r.plan_type
    if (!pt) continue
    const key = r.created_at.slice(0, 10)
    const b = buckets.get(key); if (!b) continue
    b.subscriptions += PLAN_PRICES_EUR[pt] ?? 0
  }

  return [...buckets.values()].sort((a, b) => a.date.localeCompare(b.date))
}

export type StudentRole = 'member' | 'premium' | 'admin'
export type SubFilter = 'all' | 'active' | 'none' | 'newMonth'
export type SortKey = 'created' | 'recent' | 'name'

export type StudentRow = {
  id: string
  full_name: string | null
  email: string | null
  avatar_url: string | null
  role: StudentRole
  created_at: string
  lastActivity: string | null
  subPlan: string | null
  subPeriodEnd: string | null
}

const PAGE_SIZE = 25

export async function listStudents(args: {
  q?: string
  role?: StudentRole | 'all'
  sub?: SubFilter
  sort?: SortKey
  page?: number
}): Promise<{ rows: StudentRow[]; total: number; pageSize: number }> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const page = Math.max(1, args.page ?? 1)
  const from = (page - 1) * PAGE_SIZE
  const to = from + PAGE_SIZE - 1

  let q = sb.from('profiles')
    .select('id, full_name, email, avatar_url, role, created_at, updated_at', { count: 'exact' })

  if (args.q && args.q.trim()) {
    // Two escaping layers before interpolating into `.or()`:
    // 1) ILIKE: %, _ are wildcards and \ is the escape char — backslash them so the
    //    search term matches literally.
    // 2) PostgREST filter grammar: its reserved chars (, . : ( )) are ONLY neutralized
    //    by wrapping the whole value in double quotes — a bare backslash before them
    //    does nothing in an unquoted value. Inside the quotes, " and \ must be
    //    backslash-escaped (PostgREST consumes one backslash per \X). This closes the
    //    filter-injection gap (a raw , or ) could otherwise truncate/extend the group).
    const ilike = args.q.trim().replace(/[%_\\]/g, m => '\\' + m)
    const term = `%${ilike}%`.replace(/["\\]/g, m => '\\' + m)
    q = q.or(`full_name.ilike."${term}",email.ilike."${term}"`)
  }
  if (args.role && args.role !== 'all') {
    q = q.eq('role', args.role)
  }
  if (args.sub === 'newMonth') {
    const monthStart = new Date()
    monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0)
    q = q.gte('created_at', monthStart.toISOString())
  }

  switch (args.sort) {
    case 'name': q = q.order('full_name', { ascending: true, nullsFirst: false }); break
    case 'recent': q = q.order('updated_at', { ascending: false }); break
    case 'created':
    default:
      q = q.order('created_at', { ascending: false })
  }

  q = q.range(from, to)

  const { data, count, error } = await q
  if (error) throw error

  type RawRow = {
    id: string; full_name: string | null; email: string | null; avatar_url: string | null
    role: StudentRole; created_at: string; updated_at: string
  }
  const profiles = (data ?? []) as RawRow[]

  // Fetch subscriptions separately (no FK from profiles → subscriptions in this schema).
  const userIds = profiles.map(p => p.id)
  const subsByUser = new Map<string, { plan_type: string | null; current_period_end: string | null }>()
  if (userIds.length > 0) {
    const { data: subsData } = await sb
      .from('subscriptions')
      .select('user_id, plan_type, status, current_period_end')
      .in('user_id', userIds)
      .in('status', ['active', 'trialing'])
    for (const s of (subsData ?? []) as { user_id: string; plan_type: string | null; status: string | null; current_period_end: string | null }[]) {
      const existing = subsByUser.get(s.user_id)
      if (!existing || (s.current_period_end ?? '') > (existing.current_period_end ?? '')) {
        subsByUser.set(s.user_id, { plan_type: s.plan_type, current_period_end: s.current_period_end })
      }
    }
  }

  let rows: StudentRow[] = profiles.map((r) => {
    const active = subsByUser.get(r.id) ?? null
    return {
      id: r.id,
      full_name: r.full_name,
      email: r.email,
      avatar_url: r.avatar_url,
      role: r.role,
      created_at: r.created_at,
      lastActivity: r.updated_at,
      subPlan: active?.plan_type ?? null,
      subPeriodEnd: active?.current_period_end ?? null,
    }
  })

  if (args.sub === 'active') rows = rows.filter(r => r.subPlan !== null)
  if (args.sub === 'none') rows = rows.filter(r => r.subPlan === null)

  return { rows, total: count ?? rows.length, pageSize: PAGE_SIZE }
}

export type StudentDetail = {
  profile: {
    id: string; full_name: string | null; email: string | null
    avatar_url: string | null; role: StudentRole
    instagram: string | null; facebook: string | null
    tiktok: string | null; youtube: string | null
    created_at: string
    stripe_customer_id: string | null
  }
  subscription: {
    plan_type: string | null; status: string | null
    current_period_start: string | null; current_period_end: string | null
  } | null
  purchases: Array<{
    id: string; course_id: string; course_title: string
    amount_paid: number | null; created_at: string
  }>
  membershipCourses: Array<{ id: string; title: string }>
  lessonProgress: Array<{
    course_id: string; course_title: string
    total: number; completed: number
    lessons: Array<{ id: string; title: string; completed: boolean; updated_at: string | null }>
  }>
  submissions: Array<{
    id: string; assignment_id: string; lesson_id: string; course_id: string
    course_title: string; lesson_title: string; assignment_title: string
    status: string; grade: string | null; feedback: string | null
    created_at: string; updated_at: string
  }>
  community: {
    posts: Array<{ id: string; content: string; created_at: string }>
    comments: Array<{ id: string; content: string; post_id: string; created_at: string }>
  }
}

export async function getStudentDetail(userId: string): Promise<StudentDetail | null> {
  await requireAdmin()
  const sb = createSupabaseAdmin()

  const profileRes = await sb
    .from('profiles')
    .select('id, full_name, email, avatar_url, role, instagram, facebook, tiktok, youtube, created_at, stripe_customer_id')
    .eq('id', userId)
    .maybeSingle()

  if (!profileRes.data) return null

  const [subRes, purchasesRes, allCoursesRes, progressRes, submissionsRes, postsRes, commentsRes] = await Promise.all([
    sb.from('subscriptions')
      .select('plan_type, status, current_period_start, current_period_end')
      .eq('user_id', userId)
      .order('current_period_end', { ascending: false })
      .limit(1)
      .maybeSingle(),
    sb.from('course_purchases')
      .select('id, course_id, amount_paid, created_at, courses(title)')
      .eq('user_id', userId)
      .order('created_at', { ascending: false }),
    sb.from('courses').select('id, title, course_type, month, year, is_published'),
    sb.from('lesson_progress')
      .select('lesson_id, is_completed, updated_at, lessons(id, title, course_id, courses(id, title))')
      .eq('user_id', userId),
    sb.from('submissions')
      .select('id, assignment_id, status, grade, feedback, created_at, updated_at, assignments(title, lesson_id, course_id, lessons(title), courses(title))')
      .eq('user_id', userId)
      .order('created_at', { ascending: false }),
    sb.from('posts').select('id, content, created_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(20),
    sb.from('comments').select('id, content, post_id, created_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(20),
  ])

  const pickFirst = <T,>(v: T | T[] | null | undefined): T | null =>
    Array.isArray(v) ? (v[0] ?? null) : (v ?? null)

  // Membership courses derived from active subscription period
  const sub = subRes.data
  const membershipCourses: { id: string; title: string }[] = []
  if (sub?.status === 'active' || sub?.status === 'trialing') {
    const start = sub.current_period_start ? new Date(sub.current_period_start) : null
    const end = sub.current_period_end ? new Date(sub.current_period_end) : null
    for (const c of (allCoursesRes.data ?? []) as Array<{
      id: string; title: string; course_type: string; month: number | null; year: number | null; is_published: boolean
    }>) {
      if (c.course_type !== 'membership' || !c.is_published || !c.month || !c.year) continue
      const first = new Date(Date.UTC(c.year, c.month - 1, 1))
      const last = new Date(Date.UTC(c.year, c.month, 0, 23, 59, 59))
      if (start && end && start <= last && end >= first) {
        membershipCourses.push({ id: c.id, title: c.title })
      }
    }
  }

  // Lesson progress aggregation per course
  type ProgRow = {
    lesson_id: string; is_completed: boolean | null; updated_at: string | null
    lessons: {
      id: string; title: string; course_id: string;
      courses: { id: string; title: string } | { id: string; title: string }[] | null
    } | { id: string; title: string; course_id: string;
      courses: { id: string; title: string } | { id: string; title: string }[] | null
    }[] | null
  }
  const progressByCourse = new Map<string, StudentDetail['lessonProgress'][number]>()
  for (const r of (progressRes.data ?? []) as ProgRow[]) {
    const lesson = pickFirst(r.lessons)
    if (!lesson) continue
    const course = pickFirst(lesson.courses)
    if (!course) continue
    let bucket = progressByCourse.get(course.id)
    if (!bucket) {
      bucket = { course_id: course.id, course_title: course.title, total: 0, completed: 0, lessons: [] }
      progressByCourse.set(course.id, bucket)
    }
    bucket.total += 1
    if (r.is_completed) bucket.completed += 1
    bucket.lessons.push({
      id: lesson.id, title: lesson.title,
      completed: !!r.is_completed, updated_at: r.updated_at,
    })
  }

  type SubmRow = {
    id: string; assignment_id: string; status: string;
    grade: string | null; feedback: string | null
    created_at: string; updated_at: string
    assignments: {
      title: string; lesson_id: string; course_id: string;
      lessons: { title: string } | { title: string }[] | null
      courses: { title: string } | { title: string }[] | null
    } | { title: string; lesson_id: string; course_id: string;
      lessons: { title: string } | { title: string }[] | null
      courses: { title: string } | { title: string }[] | null
    }[] | null
  }

  type PurchaseRow = {
    id: string; course_id: string; amount_paid: number | null; created_at: string;
    courses: { title: string } | { title: string }[] | null
  }

  return {
    profile: {
      id: profileRes.data.id as string,
      full_name: profileRes.data.full_name as string | null,
      email: profileRes.data.email as string | null,
      avatar_url: profileRes.data.avatar_url as string | null,
      role: profileRes.data.role as StudentRole,
      instagram: profileRes.data.instagram as string | null,
      facebook: profileRes.data.facebook as string | null,
      tiktok: profileRes.data.tiktok as string | null,
      youtube: profileRes.data.youtube as string | null,
      created_at: profileRes.data.created_at as string,
      stripe_customer_id: profileRes.data.stripe_customer_id as string | null,
    },
    subscription: sub ?? null,
    purchases: ((purchasesRes.data ?? []) as PurchaseRow[]).map((p) => ({
      id: p.id, course_id: p.course_id,
      course_title: pickFirst(p.courses)?.title ?? '—',
      amount_paid: p.amount_paid, created_at: p.created_at,
    })),
    membershipCourses,
    lessonProgress: [...progressByCourse.values()],
    submissions: ((submissionsRes.data ?? []) as SubmRow[]).map((s) => {
      const a = pickFirst(s.assignments)
      return {
        id: s.id, assignment_id: s.assignment_id,
        lesson_id: a?.lesson_id ?? '', course_id: a?.course_id ?? '',
        course_title: pickFirst(a?.courses)?.title ?? '—',
        lesson_title: pickFirst(a?.lessons)?.title ?? '—',
        assignment_title: a?.title ?? '—',
        status: s.status, grade: s.grade, feedback: s.feedback,
        created_at: s.created_at, updated_at: s.updated_at,
      }
    }),
    community: {
      posts: (postsRes.data ?? []).map(p => ({ id: p.id as string, content: p.content as string, created_at: p.created_at as string })),
      comments: (commentsRes.data ?? []).map(c => ({ id: c.id as string, content: c.content as string, post_id: c.post_id as string, created_at: c.created_at as string })),
    },
  }
}

export type Range = 30 | 90 | 365 | 'all'

export function rangeStartIso(range: Range): string | null {
  if (range === 'all') return null
  const d = new Date(Date.now() - range * 86_400_000)
  d.setUTCHours(0, 0, 0, 0)
  return d.toISOString()
}

export type IncomeMonthRow = { month: string; subscriptions: number; purchases: number }
export type CountMonthRow = { month: string; value: number }
export type ActiveSubsDay = { date: string; count: number }
export type TopCourseRow = { course: string; purchases: number; learners: number }
export type PlanSlice = { plan: string; count: number }
export type EngagementWeek = { week: string; completions: number }

export async function getStatsIncomeByMonth(range: Range): Promise<IncomeMonthRow[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const { centsToEur, groupByMonth } = await import('@/utils/admin/metrics')
  const { PLAN_PRICES_EUR } = await import('@/utils/admin/plan-prices')
  const since = rangeStartIso(range)

  const [purchases, subs] = await Promise.all([
    fetchAll<{ amount_paid: number | null; created_at: string }>('las compras', (from, to) => {
      const q = sb.from('course_purchases').select('amount_paid, created_at', { count: 'exact' })
        .is('refunded_at', null).eq('is_demo', false)
      return (since ? q.gte('created_at', since) : q).order('id').range(from, to)
    }),
    fetchAll<{ plan_type: PlanType; created_at: string }>('las suscripciones', (from, to) => {
      const q = sb.from('subscriptions').select('plan_type, created_at', { count: 'exact' })
      return (since ? q.gte('created_at', since) : q).order('id').range(from, to)
    }),
  ])

  const purchaseMonths = groupByMonth(
    purchases,
    r => r.created_at,
    r => centsToEur(r.amount_paid),
  )
  const subMonths = groupByMonth(
    subs,
    r => r.created_at,
    r => (r.plan_type ? PLAN_PRICES_EUR[r.plan_type] ?? 0 : 0),
  )
  const months = new Set([...purchaseMonths.map(m => m.month), ...subMonths.map(m => m.month)])
  const pmap = new Map(purchaseMonths.map(m => [m.month, m.value]))
  const smap = new Map(subMonths.map(m => [m.month, m.value]))
  return [...months].sort().map(m => ({
    month: m,
    purchases: pmap.get(m) ?? 0,
    subscriptions: smap.get(m) ?? 0,
  }))
}

export async function getStatsSignupsByMonth(range: Range): Promise<CountMonthRow[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const { groupByMonth } = await import('@/utils/admin/metrics')
  const since = rangeStartIso(range)

  const signups = await fetchAll<{ created_at: string }>('las altas', (from, to) => {
    const q = sb.from('profiles').select('created_at', { count: 'exact' })
    return (since ? q.gte('created_at', since) : q).order('id').range(from, to)
  })

  return groupByMonth(
    signups,
    r => r.created_at,
    () => 1,
  )
}

export async function getStatsActiveSubsTimeseries(range: Range): Promise<ActiveSubsDay[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()

  const subs = await fetchAll<{ current_period_start: string | null; current_period_end: string | null }>(
    'las suscripciones',
    (from, to) => sb.from('subscriptions')
      .select('current_period_start, current_period_end', { count: 'exact' })
      .order('id').range(from, to),
  )

  const days = range === 'all' ? 365 : range
  const out: ActiveSubsDay[] = []
  const start = new Date(Date.now() - days * 86_400_000)
  start.setUTCHours(0, 0, 0, 0)

  for (let i = 0; i < days; i++) {
    const d = new Date(start.getTime() + i * 86_400_000)
    const iso = d.toISOString()
    const count = subs.filter(s =>
      s.current_period_start && s.current_period_end &&
      s.current_period_start <= iso && s.current_period_end >= iso
    ).length
    out.push({ date: iso.slice(0, 10), count })
  }
  return out
}

export async function getStatsTopCourses(): Promise<TopCourseRow[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()

  type LP = { user_id: string; lessons: { course_id: string } | { course_id: string }[] | null }
  const [purchases, progress, courses] = await Promise.all([
    fetchAll<{ course_id: string }>('las compras', (from, to) => sb
      .from('course_purchases').select('course_id', { count: 'exact' })
      .is('refunded_at', null).eq('is_demo', false)
      .order('id').range(from, to)),
    fetchAll<LP>('el progreso', (from, to) => sb
      .from('lesson_progress').select('user_id, lessons!inner(course_id)', { count: 'exact' })
      .eq('is_completed', true)
      .order('user_id').order('lesson_id').range(from, to)),
    sb.from('courses').select('id, title'),
  ])
  orThrow(courses, 'los cursos')

  const purchaseCount = new Map<string, number>()
  for (const p of purchases) {
    purchaseCount.set(p.course_id, (purchaseCount.get(p.course_id) ?? 0) + 1)
  }
  const learners = new Map<string, Set<string>>()
  for (const r of progress) {
    const lesson = Array.isArray(r.lessons) ? r.lessons[0] : r.lessons
    const cid = lesson?.course_id; if (!cid) continue
    if (!learners.has(cid)) learners.set(cid, new Set())
    learners.get(cid)!.add(r.user_id)
  }
  const titleById = new Map((courses.data ?? []).map(c => [c.id as string, c.title as string]))

  const ids = new Set([...purchaseCount.keys(), ...learners.keys()])
  return [...ids]
    .map(id => ({
      course: titleById.get(id) ?? '—',
      purchases: purchaseCount.get(id) ?? 0,
      learners: (learners.get(id)?.size) ?? 0,
    }))
    .sort((a, b) => (b.purchases + b.learners) - (a.purchases + a.learners))
    .slice(0, 8)
}

export async function getStatsPlanDistribution(): Promise<PlanSlice[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const data = await fetchAll<{ plan_type: string | null }>('las suscripciones', (from, to) => sb
    .from('subscriptions')
    .select('plan_type', { count: 'exact' })
    .in('status', ['active', 'trialing'])
    .order('id').range(from, to))

  const counts = new Map<string, number>()
  for (const r of data) {
    const p = r.plan_type ?? 'desconocido'
    counts.set(p, (counts.get(p) ?? 0) + 1)
  }
  return [...counts.entries()].map(([plan, count]) => ({ plan, count }))
}

export async function getStatsEngagement(range: Range): Promise<EngagementWeek[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const since = rangeStartIso(range)
  const data = await fetchAll<{ updated_at: string }>('el progreso', (from, to) => {
    const q = sb.from('lesson_progress').select('updated_at', { count: 'exact' }).eq('is_completed', true)
    return (since ? q.gte('updated_at', since) : q).order('user_id').order('lesson_id').range(from, to)
  })

  const buckets = new Map<string, number>()
  for (const r of data) {
    const d = new Date(r.updated_at)
    if (Number.isNaN(d.valueOf())) continue
    const day = d.getUTCDay() // 0..6
    const monday = new Date(d)
    monday.setUTCDate(d.getUTCDate() - ((day + 6) % 7))
    monday.setUTCHours(0, 0, 0, 0)
    const key = monday.toISOString().slice(0, 10)
    buckets.set(key, (buckets.get(key) ?? 0) + 1)
  }
  return [...buckets.entries()]
    .map(([week, completions]) => ({ week, completions }))
    .sort((a, b) => a.week.localeCompare(b.week))
}

export type SubmissionRow = {
  id: string
  user_id: string
  user_name: string | null
  course_id: string
  course_title: string
  lesson_id: string
  lesson_title: string
  assignment_title: string
  status: 'pending' | 'reviewed'
  created_at: string
}

export async function listSubmissions(status: 'pending' | 'reviewed'): Promise<SubmissionRow[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()

  const { data } = orThrow(await sb
    .from('submissions')
    .select(`
      id, user_id, status, created_at,
      assignments!inner(
        title, lesson_id, course_id,
        lessons(id, title),
        courses(id, title)
      )
    `)
    .eq('status', status)
    .order('created_at', { ascending: false })
    .limit(100), 'las entregas')

  type AssignmentRel = {
    title: string; lesson_id: string; course_id: string
    lessons: { id: string; title: string } | { id: string; title: string }[] | null
    courses: { id: string; title: string } | { id: string; title: string }[] | null
  }
  type Row = {
    id: string; user_id: string; status: string; created_at: string
    assignments: AssignmentRel | AssignmentRel[] | null
  }
  const pickFirst = <T,>(v: T | T[] | null | undefined): T | null =>
    Array.isArray(v) ? (v[0] ?? null) : (v ?? null)

  const rows = (data ?? []) as unknown as Row[]
  const people = await peopleById(sb, rows.map(r => r.user_id))

  return rows.map(r => {
    const a = pickFirst(r.assignments)
    const lesson = pickFirst(a?.lessons)
    const course = pickFirst(a?.courses)
    return {
      id: r.id,
      user_id: r.user_id,
      user_name: displayName(people.get(r.user_id)),
      course_id: course?.id ?? a?.course_id ?? '',
      course_title: course?.title ?? '—',
      lesson_id: lesson?.id ?? a?.lesson_id ?? '',
      lesson_title: lesson?.title ?? '—',
      assignment_title: a?.title ?? '—',
      status: (r.status as 'pending' | 'reviewed'),
      created_at: r.created_at,
    }
  })
}

export type CourseStatsRow = {
  id: string
  title: string
  image_url: string | null
  course_type: 'membership' | 'complete'
  is_published: boolean
  lessonsCount: number
  studentsWithAccess: number
  avgCompletion: number
  revenueEur: number
}

export async function listCoursesWithStats(): Promise<CourseStatsRow[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const { centsToEur } = await import('@/utils/admin/metrics')

  type Lesson = { id: string; course_id: string }
  type Purchase = { course_id: string; user_id: string; amount_paid: number | null }
  type Progress = {
    lesson_id: string; user_id: string; is_completed: boolean | null
    lessons: { course_id: string } | { course_id: string }[] | null
  }

  const [coursesRes, lessons, purchases, progress] = await Promise.all([
    sb.from('courses').select('id, title, image_url, course_type, is_published'),
    fetchAll<Lesson>('las lecciones', (from, to) => sb
      .from('lessons').select('id, course_id', { count: 'exact' })
      .order('id').range(from, to)),
    fetchAll<Purchase>('las compras', (from, to) => sb
      .from('course_purchases').select('course_id, user_id, amount_paid', { count: 'exact' })
      .is('refunded_at', null).eq('is_demo', false)
      .order('id').range(from, to)),
    fetchAll<Progress>('el progreso', (from, to) => sb
      .from('lesson_progress').select('lesson_id, user_id, is_completed, lessons!inner(course_id)', { count: 'exact' })
      .order('user_id').order('lesson_id').range(from, to)),
  ])
  orThrow(coursesRes, 'los cursos')

  const lessonsByCourse = new Map<string, number>()
  for (const l of lessons) {
    lessonsByCourse.set(l.course_id, (lessonsByCourse.get(l.course_id) ?? 0) + 1)
  }

  const accessByCourse = new Map<string, Set<string>>()
  const revenueByCourse = new Map<string, number>()
  for (const p of purchases) {
    if (!accessByCourse.has(p.course_id)) accessByCourse.set(p.course_id, new Set())
    accessByCourse.get(p.course_id)!.add(p.user_id)
    revenueByCourse.set(p.course_id, (revenueByCourse.get(p.course_id) ?? 0) + centsToEur(p.amount_paid))
  }

  const completionsByCourse = new Map<string, { total: number; completed: number }>()
  for (const r of progress) {
    const lesson = Array.isArray(r.lessons) ? r.lessons[0] : r.lessons
    const cid = lesson?.course_id; if (!cid) continue
    const bucket = completionsByCourse.get(cid) ?? { total: 0, completed: 0 }
    bucket.total += 1
    if (r.is_completed) bucket.completed += 1
    completionsByCourse.set(cid, bucket)
  }

  return ((coursesRes.data ?? []) as Array<{
    id: string; title: string; image_url: string | null
    course_type: 'membership' | 'complete'; is_published: boolean
  }>).map(c => {
    const completion = completionsByCourse.get(c.id)
    const pct = completion && completion.total > 0
      ? Math.round((completion.completed / completion.total) * 100)
      : 0
    return {
      id: c.id, title: c.title, image_url: c.image_url,
      course_type: c.course_type, is_published: c.is_published,
      lessonsCount: lessonsByCourse.get(c.id) ?? 0,
      studentsWithAccess: accessByCourse.get(c.id)?.size ?? 0,
      avgCompletion: pct,
      revenueEur: revenueByCourse.get(c.id) ?? 0,
    }
  })
}

export type ModPostRow = {
  id: string; user_id: string; user_name: string | null
  content: string; created_at: string
  likeCount: number; commentCount: number
}
export type ModCommentRow = {
  id: string; user_id: string; user_name: string | null
  post_id: string; content: string; created_at: string
}

export async function listRecentPosts(limit = 50): Promise<ModPostRow[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const { data } = orThrow(await sb
    .from('posts')
    .select('id, user_id, content, created_at, profiles!inner(full_name), post_likes(count), comments(count)')
    .order('created_at', { ascending: false })
    .limit(limit), 'las publicaciones')

  type Row = {
    id: string; user_id: string; content: string; created_at: string
    profiles: { full_name: string | null } | { full_name: string | null }[] | null
    post_likes: { count: number }[] | null
    comments: { count: number }[] | null
  }
  const pickFirst = <T,>(v: T | T[] | null | undefined): T | null =>
    Array.isArray(v) ? (v[0] ?? null) : (v ?? null)

  return ((data ?? []) as Row[]).map(r => ({
    id: r.id, user_id: r.user_id, content: r.content,
    user_name: pickFirst(r.profiles)?.full_name ?? null,
    created_at: r.created_at,
    likeCount: r.post_likes?.[0]?.count ?? 0,
    commentCount: r.comments?.[0]?.count ?? 0,
  }))
}

export async function listRecentComments(limit = 50): Promise<ModCommentRow[]> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const { data } = orThrow(await sb
    .from('comments')
    .select('id, user_id, post_id, content, created_at, profiles!inner(full_name)')
    .order('created_at', { ascending: false })
    .limit(limit), 'los comentarios')

  type Row = {
    id: string; user_id: string; post_id: string; content: string; created_at: string
    profiles: { full_name: string | null } | { full_name: string | null }[] | null
  }
  const pickFirst = <T,>(v: T | T[] | null | undefined): T | null =>
    Array.isArray(v) ? (v[0] ?? null) : (v ?? null)

  return ((data ?? []) as Row[]).map(r => ({
    id: r.id, user_id: r.user_id, post_id: r.post_id, content: r.content,
    user_name: pickFirst(r.profiles)?.full_name ?? null,
    created_at: r.created_at,
  }))
}

export type ContactMessage = {
  id: string; name: string; email: string; message: string
  inquiry_type: string | null; created_at: string
}

const MENSAJES_POR_PAGINA = 25

/** Mensajes del formulario de contacto, del más reciente al más antiguo. */
export async function listContactMessages(
  page = 1,
): Promise<{ rows: ContactMessage[]; total: number; pageSize: number }> {
  await requireAdmin()
  const sb = createSupabaseAdmin()
  const from = (page - 1) * MENSAJES_POR_PAGINA
  const res = await sb
    .from('contact_submissions')
    .select('id, name, email, message, inquiry_type, created_at', { count: 'exact' })
    .order('created_at', { ascending: false })
    .order('id')
    .range(from, from + MENSAJES_POR_PAGINA - 1)

  // Página más allá del final (alguien editó la URL): vacía, no un error.
  if (res.error?.code === 'PGRST103') return { rows: [], total: 0, pageSize: MENSAJES_POR_PAGINA }
  const { data, count } = orThrow(res, 'los mensajes')
  return { rows: (data ?? []) as ContactMessage[], total: count ?? 0, pageSize: MENSAJES_POR_PAGINA }
}
