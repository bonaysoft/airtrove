import { describe, expect, it } from 'vitest'
import { nodeFailureOutcome, progressState } from './node-task-events'

describe('nodeFailureOutcome', () => {
  it('lets a download whose claim lapsed wait, and fails it for any other reason', () => {
    expect(nodeFailureOutcome('not_claimed')).toBe('waiting')
    expect(nodeFailureOutcome(undefined)).toBe('failed')
    expect(nodeFailureOutcome('disk_full')).toBe('failed')
  })
})

describe('progressState', () => {
  it("turns the node's queued stage into a queued download, and any other stage into a running one", () => {
    expect(progressState('queued', { status: 'running', stage: 'downloading' })).toEqual({
      status: 'queued',
      stage: null,
    })
    expect(progressState('uploading', { status: 'queued', stage: null })).toEqual({
      status: 'running',
      stage: 'uploading',
    })
    expect(progressState(undefined, { status: 'submitted', stage: 'uploading' })).toEqual({
      status: 'running',
      stage: 'uploading',
    })
    expect(progressState(undefined, { status: 'submitted', stage: null })).toEqual({
      status: 'running',
      stage: 'downloading',
    })
  })

  it('keeps a download that is pausing or paused as it is', () => {
    expect(progressState('queued', { status: 'pausing', stage: 'downloading' })).toEqual({
      status: 'pausing',
      stage: null,
    })
    expect(progressState('downloading', { status: 'paused', stage: null })).toEqual({
      status: 'paused',
      stage: 'downloading',
    })
  })
})
