// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const m = vi.hoisted(() => ({ cambiar: vi.fn(), refresh: vi.fn() }))
vi.mock('@/app/courses/publish-lesson-action', () => ({ setLessonPublished: m.cambiar }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: m.refresh }) }))

import PublishLessonButton from '@/components/PublishLessonButton'

const pintar = (isPublished: boolean, hasVideo = true) =>
  render(<PublishLessonButton lessonId="l1" courseId="c1" isPublished={isPublished} hasVideo={hasVideo} />)

beforeEach(() => vi.clearAllMocks())

describe('PublishLessonButton', () => {
  it('publica un borrador y recarga los datos', async () => {
    m.cambiar.mockResolvedValue({ ok: true })
    pintar(false)
    fireEvent.click(screen.getByRole('button', { name: 'Publicar lección' }))
    await waitFor(() => expect(m.refresh).toHaveBeenCalled())
    expect(m.cambiar).toHaveBeenCalledWith('l1', 'c1', true)
  })

  it('devuelve una publicada a borrador', async () => {
    m.cambiar.mockResolvedValue({ ok: true })
    pintar(true)
    fireEvent.click(screen.getByRole('button', { name: 'Pasar a borrador' }))
    await waitFor(() => expect(m.cambiar).toHaveBeenCalledWith('l1', 'c1', false))
  })

  it('avisa si no tiene vídeo', () => {
    pintar(false, false)
    expect(screen.getByText(/Todavía no tiene vídeo/)).toBeInTheDocument()
  })

  it.each([
    ['la acción dice que no', () => m.cambiar.mockResolvedValue({ error: 'Publícala antes.' }), 'Publícala antes.'],
    ['la acción se cae', () => m.cambiar.mockRejectedValue(new Error('red')), /No se pudo guardar/],
  ])('si %s, lo enseña y no recarga', async (_n, preparar, texto) => {
    preparar()
    pintar(false)
    fireEvent.click(screen.getByRole('button', { name: 'Publicar lección' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(texto)
    expect(m.refresh).not.toHaveBeenCalled()
  })
})
