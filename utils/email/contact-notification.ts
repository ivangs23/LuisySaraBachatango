import 'server-only'
import { renderEmail, renderTexto, enviar, esc } from './layout'
import { ENTITY } from '@/utils/legal/entity'

/** Etiquetas de los tipos del desplegable de `/contact`. */
const TIPOS: Record<string, string> = {
  festival: 'Festival',
  workshop: 'Taller',
  show: 'Show',
  other: 'Otro',
}

/**
 * Más estricta que la del formulario: Resend rechaza el correo ENTERO si el
 * `reply_to` no es una dirección válida, y perder el aviso por eso es peor que
 * enviarlo sin respuesta directa (la dirección va también en el cuerpo).
 */
const RESPONDIBLE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/

/**
 * Avisa a Luis y Sara de un mensaje del formulario de contacto. Antes solo se
 * guardaba en `contact_submissions`, una tabla sin pantalla en el panel: nadie
 * se enteraba de una petición de contratación.
 *
 * Responder al correo escribe directamente a quien mandó el mensaje. Nunca
 * lanza: el mensaje ya está guardado cuando se llama.
 */
export async function sendContactNotification(opts: {
  name: string
  email: string
  message: string
  inquiryType: string
}): Promise<boolean> {
  const nombre = opts.name.replace(/\s+/g, ' ').trim()
  const tipo = TIPOS[opts.inquiryType] ?? opts.inquiryType

  const titulo = 'Nuevo mensaje de contacto'
  const parrafos = [
    `<strong>Nombre:</strong> ${esc(nombre)}`,
    `<strong>Email:</strong> ${esc(opts.email)}`,
    `<strong>Tipo:</strong> ${esc(tipo)}`,
    esc(opts.message).replace(/\r?\n/g, '<br>\n'),
  ]
  const responde = RESPONDIBLE.test(opts.email)
  const nota = responde
    ? 'Responde a este correo para escribirle directamente.'
    : 'La dirección no parece válida: cópiala a mano para responder.'

  return enviar({
    to: ENTITY.email,
    subject: `Contacto web: ${nombre} (${tipo})`,
    html: renderEmail({ preheader: `${nombre} ha escrito desde la web`, titulo, parrafos, nota }),
    text: renderTexto({ titulo, parrafos, nota }),
    ...(responde ? { replyTo: opts.email } : {}),
    etiqueta: 'contact-notification',
  })
}
