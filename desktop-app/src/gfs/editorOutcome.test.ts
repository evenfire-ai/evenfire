import { describe, expect, it } from 'vitest'
import { toResponse } from '../../../gfs-controller/src/api/envelope.js'
import { GfsError } from '../../../gfs-controller/src/api/errors.js'
import { toView } from '../../../gfs-controller/src/api/read.js'
import { ApiError } from '../httpClient.js'
import { classifyEditorSave } from './editorOutcome.js'

const row = {
  resourceId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  drive: 'main',
  parentResourceId: null,
  name: 'note.txt',
  kind: 'file' as const,
  pathCache: '/note.txt',
  version: 3,
  bytes: 11,
  blobKey: null,
  contentSha256: null,
  deletedAt: null,
  updatedAt: '2026-01-01T00:00:00.000Z',
}
const target = { resourceId: row.resourceId, drive: row.drive, ifMatch: 2, bytes: 11 }
function rejection(error: GfsError): PromiseRejectedResult {
  const producer = toResponse(error)
  return {
    status: 'rejected',
    reason: new ApiError('fixture-error', producer.status, JSON.stringify(producer.body)),
  }
}

describe('editor save outcome classification', () => {
  it('attributes only the exact producer success', () => {
    const view = toView(row)
    expect(classifyEditorSave({ status: 'fulfilled', value: view }, target, true)).toEqual({
      kind: 'saved',
      version: 3,
    })
    expect(
      classifyEditorSave({ status: 'fulfilled', value: { ...view, bytes: 12 } }, target, true)
    ).toEqual({ kind: 'success_unverified' })
    expect(
      classifyEditorSave({ status: 'fulfilled', value: { ...view, drive: 'other' } }, target, true)
    ).toEqual({ kind: 'unknown' })
    expect(
      classifyEditorSave(
        { status: 'fulfilled', value: { ...view, rid: 'b'.repeat(32) } },
        target,
        true
      )
    ).toEqual({ kind: 'unknown' })
    expect(
      classifyEditorSave(
        { status: 'fulfilled', value: { ...view, gfsUri: `gfs://main/${'b'.repeat(32)}` } },
        target,
        true
      )
    ).toEqual({ kind: 'unknown' })
    expect(
      classifyEditorSave({ status: 'fulfilled', value: { ...view, rid: undefined } }, target, true)
    ).toEqual({ kind: 'success_unverified' })
    expect(classifyEditorSave({ status: 'fulfilled', value: null }, target, true)).toEqual({
      kind: 'unknown',
    })
    expect(classifyEditorSave({ status: 'fulfilled', value: [] }, target, true)).toEqual({
      kind: 'unknown',
    })
    expect(classifyEditorSave({ status: 'fulfilled', value: view }, target, false)).toEqual({
      kind: 'unknown',
    })
  })

  it('recognizes only matching structured pre-mutation error evidence', () => {
    expect(
      classifyEditorSave(rejection(new GfsError('precondition_failed', 'fixture')), target, true)
    ).toEqual({ kind: 'conflict' })
    expect(
      classifyEditorSave(rejection(new GfsError('not_found', 'fixture')), target, true)
    ).toEqual({ kind: 'not_found' })
    expect(
      classifyEditorSave(rejection(GfsError.gone('fixture', 'resource_deleted')), target, true)
    ).toEqual({ kind: 'deleted' })
    expect(
      classifyEditorSave(rejection(new GfsError('is_a_directory', 'fixture')), target, true)
    ).toEqual({ kind: 'unsupported_type' })
    expect(
      classifyEditorSave(rejection(new GfsError('checksum_mismatch', 'fixture')), target, true)
    ).toEqual({ kind: 'refused' })
    expect(
      classifyEditorSave(
        { status: 'rejected', reason: new ApiError('fixture', 422, '{}') },
        target,
        true
      )
    ).toEqual({ kind: 'unknown' })
    expect(
      classifyEditorSave(
        { status: 'rejected', reason: new ApiError('fixture', 412, '{}') },
        target,
        true
      )
    ).toEqual({ kind: 'unknown' })
    expect(
      classifyEditorSave(
        {
          status: 'rejected',
          reason: new ApiError(
            'fixture',
            412,
            JSON.stringify({ ok: false, error: { code: 'precondition_failed' } })
          ),
        },
        target,
        true
      )
    ).toEqual({ kind: 'unknown' })
    expect(
      classifyEditorSave(rejection(new GfsError('precondition_failed', 'fixture')), target, false)
    ).toEqual({ kind: 'unknown' })
  })
})

describe('editor read evidence', () => {
  it('classifies only structured original-route resource errors', async () => {
    const { classifyEditorReadFailure } = await import('./editorOutcome.js')
    expect(
      classifyEditorReadFailure(rejection(new GfsError('not_found', 'fixture')).reason, 'resolve')
    ).toBe('not_found')
    expect(
      classifyEditorReadFailure(
        rejection(GfsError.gone('fixture', 'resource_deleted')).reason,
        'content'
      )
    ).toBe('deleted')
    expect(
      classifyEditorReadFailure(
        rejection(new GfsError('is_a_directory', 'fixture')).reason,
        'content'
      )
    ).toBe('unsupported_type')
    expect(
      classifyEditorReadFailure(
        rejection(new GfsError('is_a_directory', 'fixture')).reason,
        'resolve'
      )
    ).toBe('inconclusive')
    expect(
      classifyEditorReadFailure(
        new ApiError('fixture', 404, JSON.stringify({ ok: false, error: { code: 'not_found' } })),
        'resolve'
      )
    ).toBe('inconclusive')
    expect(classifyEditorReadFailure(new ApiError('fixture', 404, '{}'), 'resolve')).toBe(
      'inconclusive'
    )
    expect(
      classifyEditorReadFailure(
        new ApiError('fixture', 404, JSON.stringify({ error: { code: 'not_found' } })),
        'resolve'
      )
    ).toBe('inconclusive')
    expect(
      classifyEditorReadFailure(
        new ApiError(
          'fixture',
          410,
          JSON.stringify({ ok: true, error: { code: 'gone', reason: 'resource_deleted' } })
        ),
        'content'
      )
    ).toBe('inconclusive')
    // With its session in place, main makes a `SessionUnconfirmedError` of every 401.
    expect(classifyEditorReadFailure(new ApiError('fixture', 401, '{}'), 'resolve')).toBe(
      'inconclusive'
    )
  })
})
