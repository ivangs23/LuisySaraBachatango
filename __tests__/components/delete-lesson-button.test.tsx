// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'

const m = vi.hoisted(() => ({ borrar: vi.fn(), replace: vi.fn() }))
vi.mock('@/app/courses/delete-lesson-action', () => ({ deleteLesson: m.borrar }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: m.replace }) }))

import DeleteLessonButton from '@/components/DeleteLessonButton'

const pintar = (counts = {}, isFree = false) => render(
  <DeleteLessonButton lessonId="l1" courseId="c1" title="Giros" isFree={isFree}
    counts={{ completed: 0, comments: 0, submissions: 0, children: 0, ...counts }} />,
)
const abrir = () => fireEvent.click(screen.getByRole('button', { name: 'Borrar esta lección' }))
const confirmar = () => fireEvent.click(screen.getByRole('button', { name: 'Sí, borrar para siempre' }))

beforeEach(() => vi.clearAllMocks())

describe('DeleteLessonButton', () => {
  it('el primer clic no borra: dice qué se pierde', () => {
    pintar({ completed: 1, comments: 3, submissions: 2 }, true)
    abrir()
    expect(m.borrar).not.toHaveBeenCalled()
    expect(screen.getAllByRole('listitem').map((l) => l.textContent)).toEqual([
      'El avance de 1 alumno que la completó', '3 comentarios', '2 entregas de la tarea',
      'Es una clase gratuita: dejará de verse en la web',
    ])
  })

  it('al confirmar borra y lleva al curso', async () => {
    m.borrar.mockResolvedValue({ redirectTo: '/courses/c1' })
    pintar(); abrir(); confirmar()
    await waitFor(() => expect(m.replace).toHaveBeenCalledWith('/courses/c1'))
    expect(m.borrar).toHaveBeenCalledWith('l1', 'c1')
  })

  it('si falla lo dice y no se va de la página', async () => {
    m.borrar.mockResolvedValue({ error: 'No se pudo' })
    pintar(); abrir(); confirmar()
    expect(await screen.findByRole('alert')).toHaveTextContent('No se pudo')
    expect(m.replace).not.toHaveBeenCalled()
  })

  it('avisa si no se pudo contar', () => {
    pintar({ comments: null }); abrir()
    expect(screen.getByText(/No se ha podido contar/)).toBeInTheDocument()
  })

  it('con lecciones dentro no ofrece borrar', () => {
    pintar({ children: 2 })
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText(/tiene 2 lecciones dentro/)).toBeInTheDocument()
  })
})
