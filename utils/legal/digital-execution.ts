import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Casilla de acceso inmediato (art. 103.m RDL 1/2007). El derecho de
 * desistimiento solo se pierde si se cumplen tres cosas: el comprador pide
 * empezar ya, reconoce que con ello lo pierde, y recibe una confirmación. Las
 * dos primeras son esta casilla; la tercera va en el correo de compra.
 *
 * Es propia y obligatoria: una casilla genérica de «acepto los términos» no
 * acredita esas dos declaraciones.
 */
export const DIGITAL_EXECUTION_LABEL: Record<string, string> = {
  es: 'Solicito el acceso inmediato al curso y reconozco que, al comenzar la ejecución, pierdo mi derecho de desistimiento de 14 días (art. 103.m RDL 1/2007).',
  en: 'I request immediate access to the course and acknowledge that, once performance begins, I lose my 14-day right of withdrawal (art. 103.m of Spanish RDL 1/2007).',
  fr: "Je demande l'accès immédiat au cours et je reconnais que, dès le début de l'exécution, je perds mon droit de rétractation de 14 jours (art. 103.m du RDL espagnol 1/2007).",
  de: 'Ich verlange den sofortigen Zugang zum Kurs und nehme zur Kenntnis, dass ich mit Beginn der Ausführung mein 14-tägiges Widerrufsrecht verliere (Art. 103.m des spanischen RDL 1/2007).',
  it: "Chiedo l'accesso immediato al corso e riconosco che, con l'inizio dell'esecuzione, perdo il mio diritto di recesso di 14 giorni (art. 103.m del RDL spagnolo 1/2007).",
  ja: 'コースへの即時アクセスを希望し、提供の開始により14日間の撤回権を失うことを了承します（スペイン王令法1/2007 第103条m項）。',
}

/** Clave en `session.metadata` de Stripe: la prueba queda junto al pago, para siempre. */
export const DIGITAL_EXECUTION_META = 'digital_execution_consent_at'

/**
 * Guarda la fecha en el perfil si aún no tenía. No pisa una anterior: es la
 * prueba de otra compra. Nunca bloquea el acceso de quien ha pagado.
 */
export async function saveDigitalExecutionConsent(
  admin: SupabaseClient, userId: string, at: string | null | undefined,
): Promise<void> {
  if (!at) return
  const { error } = await admin.from('profiles')
    .update({ digital_execution_consent_at: at }).eq('id', userId).is('digital_execution_consent_at', null)
  if (error) console.error('[desistimiento] no se pudo guardar la fecha para user=%s: %s', userId, error.message)
}
