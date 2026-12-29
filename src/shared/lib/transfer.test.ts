import { describe, expect, it } from 'vitest'
import { movingFirst } from './transfer'

describe('the order of a transfer list', () => {
  it('puts what moves or waits first and keeps ended downloads in the order they came [spec: downloads/list/moving-first]', () => {
    const tasks = [
      { id: 'done-new', status: 'completed' },
      { id: 'failed', status: 'failed' },
      { id: 'waiting', status: 'queued' },
      { id: 'done-old', status: 'completed' },
      { id: 'running', status: 'running' },
    ] as const
    expect(movingFirst(tasks).map((task) => task.id)).toEqual(['running', 'waiting', 'done-new', 'failed', 'done-old'])
  })
})
