/**
 * Strict field validation for Host writes (spec 2026-11-24-control-ui-approval-settings
 * §6.9, B0 D1s): control-api sends `fieldValidation: 'Strict'` on a Host write
 * that changes `spec.approval`, so an apiserver whose Host CRD does not declare a
 * field refuses the write instead of pruning it. These tests pin the reading of
 * that refusal to the apiserver's reply as Task 1 captured it
 * (test/fixtures/wire/host-strict-field-validation.v0.12.1.wire.json), and the
 * 422 body control-api answers with.
 */
import { describe, expect, it } from 'vitest'
import { ApiException } from '@kubernetes/client-node'
import { readFileSync } from 'node:fs'
import {
  HostSchemaFieldsRejectedError,
  hostSchemaFieldsRejectedBody,
  strictRejectionPaths,
  strictRejectionReason,
} from '../src/services/hostFieldValidation.js'

type CapturedRejection = { case: string; named: string[]; code: number; body: string }

const CAPTURE = JSON.parse(
  readFileSync(
    new URL('./fixtures/wire/host-strict-field-validation.v0.12.1.wire.json', import.meta.url),
    'utf8'
  )
) as { rejections: CapturedRejection[] }

/** A refusal as `@kubernetes/client-node` 1.4.0 throws it for a status the call does not declare. */
function thrownAsTheClientDoes(code: number, body: unknown): ApiException<unknown> {
  return new ApiException(code, 'Unknown API Status Code!', body, {})
}

function statusBody(code: number, reason: string, message: string): string {
  return `${JSON.stringify({ kind: 'Status', apiVersion: 'v1', metadata: {}, status: 'Failure', message, reason, code })}\n`
}

describe('strictRejectionPaths', () => {
  it('reads every path the captured rejections name', () => {
    expect(CAPTURE.rejections.length).toBeGreaterThan(0)
    for (const entry of CAPTURE.rejections) {
      expect(
        strictRejectionPaths(thrownAsTheClientDoes(entry.code, entry.body)),
        entry.case
      ).toEqual(entry.named)
    }
  })

  it('reads no path from a strict decoding error that names no readable field', () => {
    expect(
      strictRejectionPaths(
        thrownAsTheClientDoes(
          400,
          statusBody(
            400,
            'BadRequest',
            'Host in version "v1alpha1" cannot be handled as a Host: strict decoding error: a refusal worded unlike the capture'
          )
        )
      )
    ).toEqual([])
  })

  it('reads nothing from a 400 that is no strict decoding error, from a body that is no Status, or from another status', () => {
    const named = 'unknown field "spec.approval.modeCeiling"'
    // The positive partner: the same field, in a strict decoding error, is read.
    expect(
      strictRejectionPaths(
        thrownAsTheClientDoes(400, statusBody(400, 'BadRequest', `strict decoding error: ${named}`))
      )
    ).toEqual(['spec.approval.modeCeiling'])
    expect(
      strictRejectionPaths(thrownAsTheClientDoes(400, statusBody(400, 'BadRequest', named)))
    ).toBeUndefined()
    expect(
      strictRejectionPaths(thrownAsTheClientDoes(400, statusBody(400, 'BadRequest', 'bad request')))
    ).toBeUndefined()
    expect(strictRejectionPaths(thrownAsTheClientDoes(400, 'not a v1 Status'))).toBeUndefined()
    expect(
      strictRejectionPaths(
        thrownAsTheClientDoes(
          409,
          statusBody(409, 'Conflict', 'the object has been modified; please apply your changes')
        )
      )
    ).toBeUndefined()
    expect(strictRejectionPaths(new Error('x'))).toBeUndefined()
  })
})

describe('hostSchemaFieldsRejectedBody', () => {
  it('answers approval_field_unsupported with the paths under spec.approval, and every path in errors', () => {
    expect(hostSchemaFieldsRejectedBody(['spec.approval.modeCeiling', 'spec.notDeclared'])).toEqual(
      {
        error: 'approval_field_unsupported',
        fields: ['spec.approval.modeCeiling'],
        errors: [
          {
            field: 'spec.approval.modeCeiling',
            message: "spec.approval.modeCeiling is not in this cluster's Host schema",
          },
          {
            field: 'spec.notDeclared',
            message: "spec.notDeclared is not in this cluster's Host schema",
          },
        ],
      }
    )
  })

  it('answers the ordinary 422 when no path is under spec.approval, and names spec when none was read', () => {
    const outside = hostSchemaFieldsRejectedBody(['spec.notDeclared'])
    expect(outside).toEqual({
      errors: [
        {
          field: 'spec.notDeclared',
          message: "spec.notDeclared is not in this cluster's Host schema",
        },
      ],
    })
    expect(outside).not.toHaveProperty('error')
    expect(hostSchemaFieldsRejectedBody([])).toEqual({
      errors: [{ field: 'spec', message: "spec is not in this cluster's Host schema" }],
    })
  })
})

describe('HostSchemaFieldsRejectedError', () => {
  it('keeps the apiserver error it was built from as its cause, and the paths', () => {
    const apiserverError = thrownAsTheClientDoes(
      400,
      statusBody(
        400,
        'BadRequest',
        'strict decoding error: unknown field "spec.approval.modeCeiling"'
      )
    )

    const error = new HostSchemaFieldsRejectedError(['spec.approval.modeCeiling'], apiserverError)

    expect(error.cause).toBe(apiserverError)
    expect(error.paths).toEqual(['spec.approval.modeCeiling'])
    expect(error.name).toBe('HostSchemaFieldsRejectedError')
  })
})

describe('reading a refusal that is no object', () => {
  it('strictRejectionReason answers undefined, not a TypeError, for null and undefined', () => {
    // The positive partner: a refusal that carries a reason is read.
    expect(
      strictRejectionReason(thrownAsTheClientDoes(400, statusBody(400, 'BadRequest', 'bad')))
    ).toBe('BadRequest')
    expect(strictRejectionReason(null)).toBeUndefined()
    expect(strictRejectionReason(undefined)).toBeUndefined()
  })

  it('strictRejectionPaths answers undefined for null and undefined', () => {
    expect(strictRejectionPaths(null)).toBeUndefined()
    expect(strictRejectionPaths(undefined)).toBeUndefined()
  })
})
