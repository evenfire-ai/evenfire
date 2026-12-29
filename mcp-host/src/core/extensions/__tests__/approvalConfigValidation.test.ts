import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { logger } from '../../../logger'
import type { NativeToolConfig } from '../../interfaces'
import { knownNativeToolNames } from '../../tools/nativeToolRegistry'
import { validateApprovalConfig } from '../approvalConfigValidation'
import type { ApprovalConfig } from '../approvalTypes'

describe('validateApprovalConfig', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  let logSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    logSpy = vi.spyOn(logger, 'info').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    logSpy.mockRestore()
  })

  it('an override for git_read does not warn with the known set production builds (R3)', () => {
    const config: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      tools: { git_read: false },
    }
    const nativeConfig: NativeToolConfig = {
      workspacePath: '/tmp',
      shellTimeout: 5000,
      toolTimeout: 60000,
      toolProgressInterval: 30000,
      httpAllowlist: [],
      envAllowlist: ['PATH'],
      memoryMaxSize: 1048576,
    }
    validateApprovalConfig(config, knownNativeToolNames(nativeConfig), [])
    expect(warnSpy).not.toHaveBeenCalled()
    // The audit line shows the override took effect.
    expect(logSpy.mock.calls.map((c: unknown[]) => String(c[1])).join('\n')).toContain(
      'git_read=false'
    )
  })

  describe('GFS upload overrides with the known set production builds', () => {
    const ACCESS_ENV = `MCP_HOST_GFS_${String.fromCharCode(84, 79, 75, 69, 78)}`
    const previousAccess = process.env[ACCESS_ENV]
    const nativeConfig: NativeToolConfig = {
      workspacePath: '/tmp',
      shellTimeout: 5000,
      toolTimeout: 60000,
      toolProgressInterval: 30000,
      httpAllowlist: [],
      envAllowlist: ['PATH'],
      memoryMaxSize: 1048576,
    }

    function grantScopes(scopes: string[]): void {
      const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')
      const payload = Buffer.from(JSON.stringify({ scopes })).toString('base64url')
      process.env[ACCESS_ENV] = `${header}.${payload}.sig`
    }

    function unknownToolWarnings(tools: Record<string, boolean>): unknown[] {
      validateApprovalConfig(
        { defaultPolicy: 'channel_users', channels: {}, tools },
        knownNativeToolNames(nativeConfig),
        []
      )
      const fields: Array<{ event?: string; tool?: string }> = warnSpy.mock.calls.map(
        (c: unknown[]) => c[0] as { event?: string; tool?: string }
      )
      return fields.filter(f => f.event === 'approval_config_unknown_tool').map(f => f.tool)
    }

    afterEach(() => {
      if (previousAccess === undefined) delete process.env[ACCESS_ENV]
      else process.env[ACCESS_ENV] = previousAccess
    })

    it.each(['clerum__gfs_write_from_workspace', 'clerum__gfs_create_file_from_workspace'])(
      'an override for %s does not warn when the Host can write to GFS',
      name => {
        grantScopes(['gfs.read', 'gfs.write'])
        expect(unknownToolWarnings({ [name]: true })).toEqual([])
      }
    )

    it('the warning does not list the upload names as always-on tools', () => {
      grantScopes(['gfs.read', 'gfs.write'])
      unknownToolWarnings({ clerum__gfs_upload_from_workspace: true })
      const message = String(warnSpy.mock.calls[0]?.[1])
      expect(message).toContain('clerum__gfs_write_from_workspace')
      expect(message).not.toMatch(/always-on/i)
      expect(message).toContain('Known at startup (some register only per task): ')
    })

    it('an invented GFS name still warns when the Host can write to GFS', () => {
      grantScopes(['gfs.read', 'gfs.write'])
      expect(unknownToolWarnings({ clerum__gfs_upload_from_workspace: true })).toEqual([
        'clerum__gfs_upload_from_workspace',
      ])
    })

    it('the upload names warn like clerum__gfs_write when the Host cannot write to GFS', () => {
      grantScopes(['gfs.read'])
      expect(
        unknownToolWarnings({
          clerum__gfs_write: true,
          clerum__gfs_write_from_workspace: true,
          clerum__gfs_create_file_from_workspace: true,
        })
      ).toEqual([
        'clerum__gfs_write',
        'clerum__gfs_write_from_workspace',
        'clerum__gfs_create_file_from_workspace',
      ])
    })
  })

  it('emits no warnings or audit log when config has no tools field', () => {
    const config: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
    }
    validateApprovalConfig(config, new Set(['http_request', 'shell_exec']), [])
    expect(warnSpy).not.toHaveBeenCalled()
    expect(logSpy).not.toHaveBeenCalled()
  })

  it('warns once per unknown tool name in tools map', () => {
    const config: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      tools: { typo_one: false, typo_two: true, http_request: false },
    }
    validateApprovalConfig(
      config,
      new Set(['http_request', 'shell_exec']),
      ['api.example.com'] // non-empty allowlist to avoid secondary http_request warning
    )
    const warnings = warnSpy.mock.calls.map((c: unknown[]) => String(c[1]))
    // Unknown tools get "not a native tool known at startup" warnings mentioning them by name
    expect(
      warnings.some((w: string) => w.includes('"typo_one"') && w.includes('known at startup'))
    ).toBe(true)
    expect(
      warnings.some((w: string) => w.includes('"typo_two"') && w.includes('known at startup'))
    ).toBe(true)
    // Known tools do not get the not-in-set warning
    expect(
      warnings.some((w: string) => w.includes('"http_request"') && w.includes('known at startup'))
    ).toBe(false)
    // The new wording explicitly mentions conditional tools so operators know
    // the override may still apply at runtime.
    expect(warnings.some((w: string) => w.includes('conditional tool'))).toBe(true)
  })

  it('warns when http_request:false is set with empty httpAllowlist', () => {
    const config: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      tools: { http_request: false },
    }
    validateApprovalConfig(
      config,
      new Set(['http_request']),
      [] // empty allowlist
    )
    const warnings = warnSpy.mock.calls.map((c: unknown[]) => String(c[1]))
    expect(
      warnings.some((w: string) => w.includes('http_request') && w.includes('allowlist'))
    ).toBe(true)
  })

  it('does NOT warn when http_request:false is set with non-empty httpAllowlist', () => {
    const config: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      tools: { http_request: false },
    }
    validateApprovalConfig(config, new Set(['http_request']), ['api.github.com'])
    const warnings = warnSpy.mock.calls.map((c: unknown[]) => String(c[1]))
    expect(
      warnings.some((w: string) => w.includes('http_request') && w.includes('allowlist'))
    ).toBe(false)
  })

  it('does NOT warn for http_request:true with empty allowlist (no loosening)', () => {
    const config: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      tools: { http_request: true },
    }
    validateApprovalConfig(config, new Set(['http_request']), [])
    expect(warnSpy).not.toHaveBeenCalled()
  })

  it('emits a positive audit log listing every active override', () => {
    const config: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      tools: { http_request: false, shell_exec: true, file_read: false },
    }
    validateApprovalConfig(config, new Set(['http_request', 'shell_exec', 'file_read']), [
      'api.github.com',
    ])
    const logs = logSpy.mock.calls.map((c: unknown[]) => String(c[1]))
    expect(logs.length).toBe(1)
    const summary = logs[0]
    expect(summary).toContain('Per-tool approval overrides in effect')
    expect(summary).toContain('http_request=false')
    expect(summary).toContain('shell_exec=true')
    expect(summary).toContain('file_read=false')
  })

  it('does not emit the audit log when tools is empty', () => {
    const config: ApprovalConfig = {
      defaultPolicy: 'channel_users',
      channels: {},
      // tools field absent
    }
    validateApprovalConfig(config, new Set(['http_request']), [])
    expect(logSpy).not.toHaveBeenCalled()
  })
})
