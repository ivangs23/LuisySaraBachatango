// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('@/app/actions/notifications', () => ({ markAsRead: vi.fn(), markAllRead: vi.fn() }))
vi.mock('@/context/LanguageContext', async () => {
  const { dictionaries } = await import('@/utils/dictionaries')
  return { useLanguage: () => ({ t: dictionaries.es, locale: 'es' }) }
})

const fila = {
  id: 'n1', type: 'generic', title: 'Clase en directo', message: 'Será el sábado a las 18:00',
  link: null, is_read: false, actor_name: null, actor_avatar: null, actor_count: null,
  updated_at: '2026-12-29T10:00:00Z',
}
vi.mock('@/utils/supabase/client', () => {
  const canal = { on: () => canal, subscribe: () => canal }
  const consulta = {
    select: () => consulta, eq: () => consulta, order: () => consulta,
    limit: async () => ({ data: [fila] }),
  }
  const cliente = {
    auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
    from: () => consulta, channel: () => canal, removeChannel: () => {},
  }
  return { createClient: () => cliente }
})

import NotificationBell from '@/components/NotificationBell'

describe('NotificationBell', () => {
  it('un mensaje enviado desde el panel enseña título y texto', async () => {
    render(<NotificationBell />)
    await waitFor(() => expect(screen.getByRole('button')).toHaveTextContent('1'))
    fireEvent.click(screen.getByRole('button'))
    expect(screen.getByText('Clase en directo')).toBeInTheDocument()
    expect(screen.getByText('Será el sábado a las 18:00')).toBeInTheDocument()
  })
})
