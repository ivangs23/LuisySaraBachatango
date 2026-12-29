import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('server-only', () => ({}))
vi.mock('@/utils/alerta', () => ({ alertaCritica: vi.fn() }))

import { sendContactNotification } from '@/utils/email/contact-notification'
import { ENTITY } from '@/utils/legal/entity'

const fetchMock = vi.fn()
const cuerpo = () => JSON.parse(fetchMock.mock.calls[0][1].body) as {
  to: string[]; subject: string; html: string; text: string; reply_to?: string
}
const base = { name: 'Ana', email: 'ana@example.com', message: 'Hola\nQueremos un taller', inquiryType: 'workshop' }

describe('sendContactNotification', () => {
  beforeEach(() => {
    vi.stubEnv('RESEND_API_KEY', 're_test')
    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockReset().mockResolvedValue({ ok: true, text: async () => '' })
  })
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals() })

  it('llega al buzón de Luis y Sara y se responde a quien escribe', async () => {
    expect(await sendContactNotification(base)).toBe(true)
    expect(cuerpo().to).toEqual([ENTITY.email])
    expect(cuerpo().reply_to).toBe('ana@example.com')
    expect(cuerpo().subject).toBe('Contacto web: Ana (Taller)')
  })

  it('conserva los saltos de línea en HTML y en texto', async () => {
    await sendContactNotification(base)
    expect(cuerpo().html).toContain('Hola<br>\nQueremos un taller')
    expect(cuerpo().text).toContain('Hola\nQueremos un taller')
  })

  it('escapa el HTML de quien escribe', async () => {
    await sendContactNotification({ ...base, name: '<img src=x>', message: '<script>alert(1)</script>' })
    expect(cuerpo().html).not.toContain('<script>')
    expect(cuerpo().html).not.toContain('<img src=x>')
  })

  it('una dirección que Resend rechazaría no va en reply_to, pero el aviso sale', async () => {
    expect(await sendContactNotification({ ...base, email: 'a@b.c,d' })).toBe(true)
    expect(cuerpo().reply_to).toBeUndefined()
    expect(cuerpo().html).toContain('a@b.c,d')
  })
})
