import type Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'
import { sendPurchaseConfirmation } from '@/utils/email/purchase-confirmation'
import { provisionGuestPurchase } from '@/utils/checkout/provision-guest'
import { alertaCritica } from '@/utils/alerta'
import { saveDigitalExecutionConsent } from '@/utils/legal/digital-execution'
import { recordPurchase } from '@/utils/checkout/record-purchase'
import { sesionLiquidada } from '@/utils/checkout/session-status'
import { setPasswordUrl as buildSetPasswordUrl } from '@/utils/checkout/set-password-url'


export type ProvisionResult =
  | {
      ok: true
      userId: string
      created: boolean
      /**
       * La fila de `course_purchases` se insertó DE VERDAD en esta llamada, no
       * era una entrega repetida del mismo evento ni un curso ya poseído.
       *
       * Es la señal de "exactamente una vez" del flujo: ya decide si se manda
       * el correo de bienvenida, y el webhook la usa además para reportar la
       * compra a Meta una sola vez aunque Stripe reenvíe el evento.
       */
      genuineInsert: boolean
    }
  | { ok: false; reason: string }

/**
 * Provisions a landing purchase from a pending_registrations row after Stripe
 * confirms payment. Idempotent, resolve-or-create, and never sets/overwrites an
 * existing user's password or profile. Op order (strict):
 *   resolve-or-create user -> UPDATE profiles (new user only) -> upsert purchase
 *   -> DELETE pending -> send email (last).
 */
export async function provisionFromPending(
  session: Stripe.Checkout.Session,
  admin: SupabaseClient,
  opts: { isDemo?: boolean } = {},
): Promise<ProvisionResult> {
  // Anti-fraud: only a genuinely paid session provisions. amount_total is
  // recorded (coupons legitimately reduce it); we do NOT require equality with
  // amount_expected, only that it is a valid non-negative integer.
  // 'paid' (card) or 'no_payment_required' (a 100%-off promo / full credit —
  // allow_promotion_codes is on, so this state is reachable). Both mean Stripe
  // collected whatever was owed and the buyer should be provisioned.
  if (!sesionLiquidada(session)) {
    return { ok: false, reason: 'not-paid' }
  }
  const amount = session.amount_total
  if (typeof amount !== 'number' || amount < 0) return { ok: false, reason: 'bad-amount' }

  const pendingId = session.client_reference_id ?? session.metadata?.pendingId
  if (!pendingId) return { ok: false, reason: 'no-pending-id' }

  const { data: pending } = await admin
    .from('pending_registrations')
    .select('id, email, full_name, password_hash, country, city, postal_code, date_of_birth, phone, marketing_consent, marketing_consent_at, dance_level, terms_version, terms_accepted_at, digital_execution_consent_at, course_id')
    .eq('id', pendingId)
    .maybeSingle()

  // Pending row already consumed. Either a retry after a successful provision
  // (a course_purchases row for this session already exists), or an ORPHANED
  // paid session whose pending row was dedupe-deleted before payment (money
  // taken, no account). Distinguish and flag the latter for ops.
  if (!pending) {
    const { data: existingPurchase } = await admin
      .from('course_purchases').select('id').eq('stripe_session_id', session.id).maybeSingle()
    if (!existingPurchase) {
      // Log the session id only (never the raw email — Stripe holds the PII).
      console.error('[orphaned-paid-session] paid session with no pending row — attempting guest recovery: session=%s', session.id)
      // Recover: the buyer paid but their pending row is gone (e.g. paid an old
      // tab after resubmitting). Provision a passwordless guest account from the
      // session's email + courseId (they set their password via the invite
      // email) so money never ends up without access. Idempotent.
      const rec = await provisionGuestPurchase(session, admin, { source: 'landing' })
      if (rec.ok) return { ok: true, userId: rec.userId, created: false, genuineInsert: false }
      alertaCritica('Sesión pagada sin acceso: falló también la recuperación de invitado', {
        sesion: session.id, motivo: rec.reason,
      })
      return { ok: false, reason: `orphan-recovery-failed:${rec.reason}` }
    }
    return { ok: true, userId: '', created: false, genuineInsert: false }
  }

  const email = String(pending.email).toLowerCase()
  const courseId = pending.course_id as string | null
  if (!courseId) return { ok: false, reason: 'no-course' }

  // La contraseña ya no se pide en el formulario de la landing (password_hash
  // llega a null), pero una compra que estuviera en vuelo al desplegar este
  // cambio todavía trae su hash. Se respetan los dos casos.
  const sinContrasena = !pending.password_hash

  // Resolve-or-create.
  const { data: existing } = await admin
    .from('profiles').select('id').eq('email', email).maybeSingle()

  let userId: string | undefined = existing?.id
  let created = false

  if (!userId) {
    const userMeta: Record<string, unknown> = { full_name: pending.full_name ?? undefined }
    if (opts.isDemo) userMeta.is_demo = true // reapable by cleanup_demo_data
    const { data: createdUser, error: createErr } = await admin.auth.admin.createUser({
      email,
      email_confirm: true,
      ...(sinContrasena ? {} : { password_hash: pending.password_hash as string }),
      user_metadata: userMeta,
    })
    if (createdUser?.user?.id) {
      userId = createdUser.user.id
      created = true
    } else {
      // Race: another delivery (or a prior signup) created the user between our
      // SELECT and createUser. Re-SELECT and continue — never 500.
      const { data: raced } = await admin
        .from('profiles').select('id').eq('email', email).maybeSingle()
      userId = raced?.id
      if (!userId) return { ok: false, reason: `create-failed:${createErr?.message ?? 'unknown'}` }
      // Fall through as an existing account (do not touch its password/profile).
      created = false
    }
  }

  // An account that already existed may still be unconfirmed: someone who
  // signed up through /signup, never clicked the confirmation link, and has
  // now bought the course. Without this they pay, the purchase is granted —
  // and they cannot log in, because `email_confirm: true` above only runs on
  // the create branch.
  //
  // Confirming here is safe: completing a Stripe payment sent to that address
  // is stronger proof of control over the mailbox than clicking a link in it.
  //
  // Never blocks provisioning — the purchase matters more — but it is logged
  // loudly, because the failure mode is a paying customer locked out.
  if (userId && !created) {
    try {
      const { data: authUser } = await admin.auth.admin.getUserById(userId)
      if (authUser?.user && !authUser.user.email_confirmed_at) {
        const { error: confirmErr } = await admin.auth.admin.updateUserById(userId, { email_confirm: true })
        if (confirmErr) {
          alertaCritica('Comprador pagado que no se pudo confirmar: no podrá iniciar sesión', {
            usuario: userId, motivo: confirmErr.message,
          })
        }
      }
    } catch (e) {
      alertaCritica('Comprador pagado que no se pudo confirmar: no podrá iniciar sesión', {
        usuario: userId, motivo: (e as Error).message,
      })
    }
  }

  // Populate the enumerated profile columns (incl. GDPR Art. 7 consent
  // provenance). NEVER write password_hash into profiles.
  //
  // Backfill en reintentos (AUDITORIA-2026-07 B2): si en un primer intento
  // createUser tuvo éxito pero este UPDATE falló (profErr se loguea, no relanza)
  // y luego el upsert de compra dio 500 → el retry resuelve al usuario ya
  // existente (created=false) y antes se saltaba este bloque PARA SIEMPRE,
  // perdiendo la evidencia de consentimiento. Ahora también se escribe cuando
  // el perfil aún no tiene `terms_accepted_at`, sin pisar a un usuario
  // genuinamente preexistente (que ya lo tendría relleno).
  let shouldWriteProfile = created
  if (!created) {
    const { data: prof } = await admin
      .from('profiles').select('terms_accepted_at').eq('id', userId).maybeSingle()
    shouldWriteProfile = !prof?.terms_accepted_at
  }
  if (shouldWriteProfile) {
    const { error: profErr } = await admin.from('profiles').update({
      country: pending.country ?? null,
      city: pending.city ?? null,
      postal_code: pending.postal_code ?? null,
      date_of_birth: pending.date_of_birth ?? null,
      phone: pending.phone ?? null,
      marketing_consent: pending.marketing_consent ?? false,
      marketing_consent_at: pending.marketing_consent_at ?? null,
      dance_level: pending.dance_level ?? null,
      terms_version: pending.terms_version ?? null,
      terms_accepted_at: pending.terms_accepted_at ?? null,
      // La fila pendiente se purga a los 30 días; la evidencia del art. 103.m
      // tiene que sobrevivir a esa purga o no se podrá acreditar más adelante.
      digital_execution_consent_at: pending.digital_execution_consent_at ?? null,
    }).eq('id', userId)
    // Don't block provisioning on a profile-column write (those fields aren't
    // access-gating) — but surface it instead of swallowing it silently.
    if (profErr) console.error('[provision] profile columns update failed for user=%s: %s', userId, profErr.message)
  }

  // Quien ya tenía cuenta no pasa por el bloque de arriba, y la fila pendiente
  // se borra: sin esto se perdía la fecha en que aceptó la casilla.
  if (!shouldWriteProfile) {
    await saveDigitalExecutionConsent(admin, userId as string, pending.digital_execution_consent_at as string | null)
  }

  if (session.customer) {
    const { error: custErr } = await admin.from('profiles')
      .update({ stripe_customer_id: session.customer as string })
      .eq('id', userId).is('stripe_customer_id', null)
    if (custErr) console.error('[provision] stripe_customer_id update failed for user=%s: %s', userId, custErr.message)
  }

  // Purchase (idempotent). 'nueva' is the exactly-once signal for the email
  // and for Meta.
  const recorded = await recordPurchase(admin, {
    user_id: userId, course_id: courseId, stripe_session_id: session.id, amount_paid: amount, source: 'landing',
    // Permite al handler de charge.refunded/disputes localizar la compra.
    stripe_payment_intent: typeof session.payment_intent === 'string'
      ? session.payment_intent
      : session.payment_intent?.id ?? null,
    ...(opts.isDemo ? { is_demo: true } : {}),
  }, session.created)
  if (recorded.status === 'duplicada' || recorded.status === 'error') {
    // User already owns this course via a DIFFERENT session -> double payment,
    // no second product. Idempotent success, but flag distinctively as a refund
    // candidate for ops. No email.
    if (recorded.status === 'duplicada') {
      console.error('[double-charge candidate] session=%s user=%s course=%s', session.id, userId, courseId)
      // Devolver ok:true es correcto —no hay segundo producto que entregar y
      // reintentar no arregla nada—, pero alguien ha PAGADO DOS VECES. Sin este
      // aviso el único rastro era una línea en los logs de Vercel, que es donde
      // murió el fallo del restablecimiento durante meses. Aquí además hay que
      // devolver dinero, y eso no lo hace el código.
      alertaCritica('Cobro duplicado: el comprador ya tenía el curso, hay que reembolsar', {
        sessionId: session.id,
        userId: userId as string,
        courseId,
      })
      await admin.from('pending_registrations').delete().eq('id', pendingId)
      return { ok: true, userId: userId as string, created, genuineInsert: false }
    }
    return { ok: false, reason: `purchase-error:${recorded.message}` }
  }
  const genuineInsert = recorded.status === 'nueva'

  // Consume the pending row (last data op).
  await admin.from('pending_registrations').delete().eq('id', pendingId)

  // Un solo correo, no dos. Se podría dejar que Supabase mandase su
  // invitación, pero entonces el comprador recibiría dos mensajes casi
  // idénticos y el de Supabase no lleva la plantilla de la casa. Aquí se
  // genera el enlace y viaja dentro del correo de compra, que ya se envía y
  // ya está maquetado.
  //
  // `passwordless` es un hecho, no un "conseguimos el enlace": es verdad para
  // toda alta genuinamente nueva y sin contraseña, haya salido bien o mal la
  // llamada a generateLink. Se lo pasamos siempre al correo (más abajo) para
  // que pueda distinguir "no tiene contraseña" de "compra en vuelo con
  // contraseña elegida en el checkout" — ambos casos llegan sin
  // setPasswordUrl y son indistinguibles si solo se mira ese campo (revisión
  // AUDITORIA-2026-09 hallazgo 1: sin esto, un fallo de generateLink hacía
  // que el correo le dijera al comprador que usara una contraseña que nunca
  // eligió, con el botón apuntando a /login en vez de a "olvidé mi
  // contraseña"). Una cuenta preexistente (o resuelta por la carrera de
  // createUser) conserva su contraseña de siempre y no es `passwordless`.
  const passwordless = sinContrasena && created
  let setPasswordUrl: string | undefined
  if (genuineInsert && !opts.isDemo && passwordless) {
    const { data: link, error: linkErr } = await admin.auth.admin.generateLink({ type: 'recovery', email })
    const th = link?.properties?.hashed_token
    if (th) {
      setPasswordUrl = buildSetPasswordUrl(th)
    } else {
      // Sin enlace el comprador no puede entrar por ese camino. El correo
      // usa `passwordless` para no decirle que use una contraseña que nunca
      // eligió y lo manda a "¿Olvidaste tu contraseña?" en su lugar — pero
      // nadie se enteraría de que hizo falta sin este aviso. Se registra el
      // motivo real (rate limit, fallo transitorio, etc.), no solo "sin
      // token": un `error` de Supabase y una respuesta vacía sin error no son
      // el mismo fallo para quien tenga que investigarlo.
      alertaCritica('Compra sin enlace para fijar contraseña: el comprador tendrá que recuperarla', {
        sesion: session.id, usuario: userId as string,
        motivo: linkErr?.message ?? 'generateLink no devolvió hashed_token',
        estado: linkErr?.status ?? null,
      })
    }
  }

  // Email last, exactly once — only on a genuine new purchase insert. A
  // duplicate delivery (empty `inserted`) or an already-owned course does not
  // re-send. Demo/test provisioning does NOT email (it's an admin dry-run).
  if (genuineInsert && !opts.isDemo) {
    await sendPurchaseConfirmation({
      email,
      fullName: (pending.full_name as string | null) ?? null,
      existingAccount: !created,
      setPasswordUrl,
      // `|| undefined` en vez de un booleano siempre presente: mantiene el
      // campo ausente (no `false`) cuando no aplica, igual que
      // `setPasswordUrl`, así una llamada de la rama normal sigue
      // comparando igual frente a un objeto con solo los campos que importan.
      accountHasNoPassword: passwordless || undefined,
      digitalExecutionConsentAt: (pending.digital_execution_consent_at as string | null) ?? null,
    })
  }

  return { ok: true, userId: userId as string, created, genuineInsert }
}
