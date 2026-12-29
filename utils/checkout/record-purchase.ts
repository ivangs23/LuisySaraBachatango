import type { SupabaseClient } from '@supabase/supabase-js'

export type PurchaseRow = {
  user_id: string
  course_id: string
  stripe_session_id: string
  stripe_payment_intent: string | null
  amount_paid: number | null
  source?: string
  is_demo?: boolean
}

export type RecordResult =
  /** Compra nueva de verdad. Es la señal de «exactamente una vez» para el correo y para Meta. */
  | { status: 'nueva' }
  /** Esta misma sesión ya estaba guardada: Stripe repite el aviso, o llegó antes /gracias. */
  | { status: 'repetida' }
  /** Ya tenía el curso por OTRO pago: hay que devolver este. */
  | { status: 'duplicada' }
  | { status: 'error'; code?: string; message: string }

/**
 * Guarda una compra de curso. Lo usan los tres caminos que cobran (landing,
 * recuperación de invitado y web con sesión iniciada).
 *
 * `course_purchases` tiene dos UNIQUE: la sesión de Stripe y (usuario, curso).
 * Chocar con la segunda no siempre es un cobro doble:
 *
 * - Webhook y /gracias pueden insertar LA MISMA sesión a la vez, y Postgres
 *   puede quejarse de cualquiera de las dos. No es un segundo pago.
 * - Tras un reembolso la fila sigue ahí con `refunded_at`. Quien vuelve a
 *   comprar pagaba y se quedaba sin acceso: esa fila se reactiva con el pago
 *   nuevo.
 *
 * Solo reactiva una sesión creada DESPUÉS del reembolso. Sin eso, reabrir la
 * página de gracias de una compra ya devuelta podría devolver el acceso gratis.
 */
export async function recordPurchase(
  admin: SupabaseClient,
  row: PurchaseRow,
  /** `session.created` de Stripe, en segundos. */
  sessionCreated: number | null | undefined,
): Promise<RecordResult> {
  const { data: inserted, error } = await admin
    .from('course_purchases')
    .upsert(row, { onConflict: 'stripe_session_id', ignoreDuplicates: true })
    .select('id')
  if (!error) return { status: inserted && inserted.length > 0 ? 'nueva' : 'repetida' }
  if (error.code !== '23505') return { status: 'error', code: error.code, message: error.message }

  const { data: previa, error: previaErr } = await admin
    .from('course_purchases')
    .select('id, stripe_session_id, refunded_at')
    .eq('user_id', row.user_id)
    .eq('course_id', row.course_id)
    .maybeSingle()
  // Sin poder leerla no se sabe si hay que devolver dinero: que Stripe reintente.
  if (previaErr) return { status: 'error', code: previaErr.code, message: previaErr.message }
  if (previa?.stripe_session_id === row.stripe_session_id) return { status: 'repetida' }

  const pagadaTrasReembolso =
    !!previa?.refunded_at && !row.is_demo && typeof sessionCreated === 'number'
    && sessionCreated * 1000 > Date.parse(previa.refunded_at)
  if (!previa || !pagadaTrasReembolso) return { status: 'duplicada' }

  const { data: reactivada, error: updErr } = await admin
    .from('course_purchases')
    .update({ ...row, refunded_at: null, created_at: new Date().toISOString() })
    .eq('id', previa.id)
    // Si otra entrega la reactivó entre medias, esta ya no encuentra nada.
    .not('refunded_at', 'is', null)
    .select('id')
  if (updErr) return { status: 'error', code: updErr.code, message: updErr.message }
  return { status: reactivada && reactivada.length > 0 ? 'nueva' : 'repetida' }
}

/**
 * ¿Tiene ya este curso, y sin reembolsar? Se pregunta ANTES de abrir el pago.
 *
 * Si la consulta falla devuelve `false`: es preferible arriesgar un cobro
 * doble, que se avisa y se devuelve, a dejar de vender.
 */
export async function ownsCourse(admin: SupabaseClient, userId: string, courseId: string): Promise<boolean> {
  const { data, error } = await admin
    .from('course_purchases')
    .select('id')
    .eq('user_id', userId)
    .eq('course_id', courseId)
    .is('refunded_at', null)
    .maybeSingle()
  if (error) console.error('[ownsCourse] no se pudo comprobar la compra previa: %s', error.message)
  return !!data
}
