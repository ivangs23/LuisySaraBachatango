#!/usr/bin/env node
/**
 * Base de datos local para las pruebas de navegador (Docker).
 *
 *   npm run e2e:stack        la crea desde cero con datos inventados y escribe .env.e2e
 *   npm run e2e:local        ejecuta Playwright con esas variables
 *   npm run e2e:stack:stop   la borra
 *
 * Nunca toca un proyecto en la nube: no lee .env.local y se niega a sembrar
 * nada que no esté en esta máquina.
 */
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createClient } from '@supabase/supabase-js'

const CLI = 'supabase@3.8.0'
const ROOT = resolve(import.meta.dirname, '..')
const STACK = join(ROOT, 'e2e/stack')
const WORK = join(STACK, '.work')
const SQL = join(ROOT, 'supabase')

/**
 * Lo aplicado en producción después del volcado canónico, en orden. Al añadir
 * una migración a `supabase/`, añadirla también aquí.
 */
const AFTER_CANONICAL = [
  '2026_08_fix4_course_purchases_policy.sql',
  '2026_09_course_offer_fields.sql',
  '2026_09_digital_execution_consent.sql',
  '2026_09_online_pings.sql',
  '2026_09_pending_password_optional.sql',
  '2026_09_profiles_created_at.sql',
  '2026_10_course_completions.sql',
  '2026_10_email_sends.sql',
  '2026_12_lesson_drafts.sql',
]

const supabase = (args, stdio) =>
  execFileSync('npx', ['-y', CLI, '--workdir', WORK, ...args], { encoding: 'utf8', stdio })

const stop = () => supabase(['stop', '--no-backup'], 'inherit')

function prepareWorkdir() {
  rmSync(WORK, { recursive: true, force: true })
  const migrations = join(WORK, 'supabase/migrations')
  mkdirSync(migrations, { recursive: true })
  cpSync(join(STACK, 'config.toml'), join(WORK, 'supabase/config.toml'))
  for (const f of readdirSync(join(SQL, 'migrations'))) cpSync(join(SQL, 'migrations', f), join(migrations, f))
  const extra = [
    ...AFTER_CANONICAL.map((f) => join(SQL, f)),
    join(STACK, 'storage-and-triggers.sql'),
    join(STACK, 'seed.sql'),
  ]
  extra.forEach((path, i) => {
    cpSync(path, join(migrations, `20990101${String(i).padStart(6, '0')}_e2e.sql`))
  })
}

function readKeys() {
  const out = supabase(['status', '-o', 'json'], ['ignore', 'pipe', 'ignore'])
  return JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
}

async function createUser(sb, email, role, fullName) {
  const password = randomBytes(18).toString('hex')
  const { data, error } = await sb.auth.admin.createUser({
    email, password, email_confirm: true, user_metadata: { full_name: fullName },
  })
  if (error) throw error
  const { error: roleError } = await sb.from('profiles').update({ role }).eq('id', data.user.id)
  if (roleError) throw roleError
  return { id: data.user.id, email, password }
}

async function up() {
  prepareWorkdir()
  supabase(['start', '-x', 'studio,imgproxy,edge-runtime,logflare,vector,supavisor,postgres-meta'], ['ignore', 'ignore', 'inherit'])
  const keys = readKeys()
  if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(keys.API_URL)) throw new Error('La base de datos no es local; me detengo.')

  const sb = createClient(keys.API_URL, keys.SERVICE_ROLE_KEY, { auth: { persistSession: false } })
  const student = await createUser(sb, 'e2e-user@test.local', 'member', 'Alumna de Prueba')
  const admin = await createUser(sb, 'e2e-admin@test.local', 'admin', 'Admin de Prueba')
  const logout = await createUser(sb, 'e2e-logout@test.local', 'member', 'Cuenta que cierra sesión')
  const { error } = await sb.from('course_purchases').insert({
    user_id: student.id,
    course_id: 'f89a576f-4a77-40f7-93e9-23e6c820ee92',
    stripe_session_id: 'cs_test_e2e_seed',
    amount_paid: 119,
  })
  if (error) throw error

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const pem = privateKey.export({ type: 'pkcs1', format: 'pem' })
  const env = {
    NEXT_PUBLIC_SUPABASE_URL: keys.API_URL,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: keys.ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: keys.SERVICE_ROLE_KEY,
    NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
    STRIPE_SECRET_KEY: 'sk_test_dummy',
    STRIPE_WEBHOOK_SECRET: 'whsec_dummy',
    // El Mux de mentira que arranca e2e/admin-panel.spec.ts.
    MUX_BASE_URL: 'http://127.0.0.1:4010',
    MUX_TOKEN_ID: 'dummy',
    MUX_TOKEN_SECRET: 'dummy',
    MUX_SIGNING_KEY_ID: 'dummy',
    MUX_SIGNING_KEY_PRIVATE: Buffer.from(pem).toString('base64'),
    MUX_WEBHOOK_SECRET: 'dummy',
    // Vacías a propósito: tapan lo que hubiera en .env.local para que una
    // prueba nunca envíe un correo ni un evento de verdad.
    RESEND_API_KEY: '',
    META_CAPI_TOKEN: '',
    NEXT_PUBLIC_META_PIXEL_ID: '',
    NEXT_PUBLIC_GA_MEASUREMENT_ID: '',
    SENTRY_DSN: '',
    NEXT_PUBLIC_SENTRY_DSN: '',
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
    LIFECYCLE_EMAILS_ENABLED: '',
    E2E_USER_ID: student.id,
    E2E_USER_EMAIL: student.email,
    E2E_USER_PASSWORD: student.password,
    E2E_LOGOUT_EMAIL: logout.email,
    E2E_LOGOUT_PASSWORD: logout.password,
    E2E_ADMIN_EMAIL: admin.email,
    E2E_ADMIN_PASSWORD: admin.password,
    E2E_READY_LESSON_URL: '/courses/f89a576f-4a77-40f7-93e9-23e6c820ee92/00000000-0000-4000-8000-000000000002/edit',
  }
  writeFileSync(join(ROOT, '.env.e2e'), Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n')
  console.log('✓ Base de datos local lista y .env.e2e escrito. Ejecuta: npm run e2e:local')
}

const command = process.argv[2]
if (command === 'stop') stop()
else if (command === 'up') {
  // Siempre desde cero, para que una ejecución no herede datos de la anterior.
  try { readFileSync(join(WORK, 'supabase/config.toml')); stop() } catch { /* no había nada */ }
  await up()
} else {
  console.error('Uso: node scripts/e2e-stack.mjs up|stop')
  process.exit(1)
}
