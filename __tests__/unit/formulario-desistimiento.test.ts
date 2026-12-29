import { describe, it, expect } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { ENTITY } from '@/utils/legal/entity'

/**
 * Las condiciones enlazaron durante meses un formulario que daba 404. El RDL
 * 1/2007 alarga doce meses el plazo de desistimiento si falla esa información.
 */
describe('formulario de desistimiento', () => {
  it('existe todo PDF que enlazan las condiciones', () => {
    const condiciones = readFileSync('app/legal/terms/page.tsx', 'utf8')
    const pdfs = [...condiciones.matchAll(/\/([\w-]+\.pdf)/g)].map((m) => m[1])
    expect(pdfs).toContain('formulario-solicitud-desistimiento.pdf')
    for (const pdf of pdfs) expect(existsSync(`public/${pdf}`), pdf).toBe(true)
  })

  it('el generador usa los datos actuales del titular', () => {
    const py = readFileSync('scripts/formulario-desistimiento.py', 'utf8')
    for (const dato of [ENTITY.legalName, ENTITY.tradeName, ENTITY.taxId, ENTITY.address, ENTITY.email]) {
      expect(py).toContain(dato)
    }
  })
})
