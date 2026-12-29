import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { displayName, fetchAll, peopleById } from '@/utils/admin/fetch-all'

/** Un servidor con `total` filas que nunca da más de `maxRows` por petición. */
const server = (total: number, maxRows: number) => vi.fn(async (from: number, to: number) => ({
  data: Array.from({ length: total }, (_, i) => i).slice(from, Math.min(to + 1, from + maxRows)),
  count: total,
  error: null,
}))

describe('fetchAll', () => {
  it.each([[0, 1], [1, 1], [1000, 1], [1001, 2], [2500, 3]])('lee las %i filas en %i peticiones', async (total, veces) => {
    const s = server(total, 1000)
    const rows = await fetchAll<number>('x', s)
    expect(rows).toEqual(Array.from({ length: total }, (_, i) => i))
    expect(s).toHaveBeenCalledTimes(veces)
  })

  it('no se queda corto si el servidor da páginas más pequeñas', async () => {
    expect(await fetchAll('x', server(1234, 500))).toHaveLength(1234)
  })

  it('no se queda en bucle si se borran filas mientras lee', async () => {
    const build = async (from: number) => ({ data: from === 0 ? [1, 2] : [], count: 5, error: null })
    expect(await fetchAll('x', build)).toEqual([1, 2])
  })

  it('un fallo lanza: ceros en el panel parecerían un dato', async () => {
    await expect(fetchAll('las compras', async () => ({ data: null, error: { message: 'caída' } })))
      .rejects.toThrow('no se pudo leer las compras: caída')
  })
})

describe('peopleById', () => {
  const sb = (pedidos: string[][]) => ({
    from: () => ({ select: () => ({ in: async (_c: string, ids: string[]) => {
      pedidos.push(ids)
      return { data: ids.map((id) => ({ id, full_name: `N${id}`, email: null })), error: null }
    } }) }),
  }) as unknown as SupabaseClient

  it('pide cada persona una vez y por tandas de 100', async () => {
    const pedidos: string[][] = []
    const ids = Array.from({ length: 150 }, (_, i) => String(i))
    const people = await peopleById(sb(pedidos), [...ids, ...ids])
    expect(people.size).toBe(150)
    expect(pedidos.map((p) => p.length)).toEqual([100, 50])
  })

  it('sin nadie, no pregunta', async () => {
    const pedidos: string[][] = []
    expect((await peopleById(sb(pedidos), [])).size).toBe(0)
    expect(pedidos).toEqual([])
  })
})

it('displayName usa el correo si no hay nombre', () => {
  expect(displayName({ full_name: 'Ana', email: 'a@x.es' })).toBe('Ana')
  expect(displayName({ full_name: '  ', email: 'a@x.es' })).toBe('a@x.es')
  expect(displayName(undefined)).toBeNull()
})
