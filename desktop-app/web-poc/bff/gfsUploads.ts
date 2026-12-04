import fs from 'node:fs/promises'
import type { IncomingMessage } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { DesktopGfsUploadJob, GFS_UPLOAD_V2_PROTOCOL_MAX_BYTES } from '../../src/gfs/upload.js'
import { ApiError, requestJson, withTimeout } from '../../src/httpClient.js'

const jobs = new Map<
  string,
  {
    sid: string
    job: DesktopGfsUploadJob
    input: Record<string, any>
    directory: string
    error?: string
  }
>()
let stagingCount = 0
export async function stopGfsUploads(sid?: string): Promise<void> {
  const entries = [...jobs.entries()].filter(([, rec]) => sid === undefined || rec.sid === sid)
  for (const [id, rec] of entries) {
    jobs.delete(id)
    await rec.job.suspendForAuth()
    await fs.rm(rec.directory, { recursive: true, force: true })
  }
}

export async function stageGfsUpload(
  req: IncomingMessage,
  url: URL,
  context: {
    sid: string
    token: string
    baseUrl: string
    assertCurrent(): void
    authorize(id: string, drive: string): Promise<void>
  }
) {
  const input = Object.fromEntries(url.searchParams)
  const size = Number(input.size)
  if (!Number.isSafeInteger(size) || size < 0 || size > GFS_UPLOAD_V2_PROTOCOL_MAX_BYTES)
    throw new ApiError('File exceeds the upload size limit.', 413, '')
  const drive = input.drive || 'main'
  if (!input.target || !input.name || !['create', 'replace'].includes(input.operation))
    throw new ApiError('Invalid upload target.', 400, '')
  await context.authorize(input.target, drive)
  if (
    stagingCount +
      [...jobs.values()].filter(
        rec => !['completed', 'aborted', 'failed'].includes(rec.job.snapshot().state)
      ).length >=
    2
  )
    throw new ApiError('Two uploads are already active. Please wait.', 429, '')
  stagingCount++
  let directory: string
  try {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'evenfire-web-upload-'))
  } catch (error) {
    stagingCount--
    throw error
  }
  const filePath = path.join(directory, 'source')
  let published = false
  let activeJob: DesktopGfsUploadJob | undefined
  try {
    const file = await fs.open(filePath, 'wx', 0o600)
    let bytes = 0
    try {
      for await (const chunk of req) {
        context.assertCurrent()
        bytes += chunk.length
        if (bytes > size) throw new ApiError('Upload length mismatch.', 400, '')
        await file.writeFile(chunk)
      }
    } finally {
      await file.close()
    }
    if (bytes !== size) throw new ApiError('Upload length mismatch.', 400, '')
    context.assertCurrent()
    const job = new DesktopGfsUploadJob({
      baseUrl: context.baseUrl,
      token: context.token,
      filePath,
      name: input.name,
      drive,
      operation: input.operation as 'create' | 'replace',
      ...(input.operation === 'create'
        ? { parentRid: input.target.replace(/-/g, '') }
        : {
            resourceRid: input.target.replace(/-/g, ''),
            ifMatch: input.ifMatch ? Number(input.ifMatch) : undefined,
          }),
      assertAuthEpoch: context.assertCurrent,
      transport: {
        requestJson,
        requestPart: async (url, token, headers, body, timeoutMs, signal) => {
          const response = await fetch(url, {
            method: 'PUT',
            headers: { authorization: `Bearer ${token}`, ...headers },
            body: body as unknown as BodyInit,
            duplex: 'half',
            signal: withTimeout(signal, timeoutMs),
          } as RequestInit & { duplex: 'half' })
          return {
            status: response.status,
            text: await response.text(),
            retryAfter: response.headers.get('retry-after') || undefined,
          }
        },
      },
    })
    activeJob = job
    const run = job.start()
    // Attach a rejection handler before waitForSession; never leave a failed job unobserved.
    void run.catch(() => {})
    const session = await job.waitForSession()
    context.assertCurrent()
    const id = session.uploadId
    jobs.set(id, { sid: context.sid, job, input: { ...input, drive }, directory })
    published = true
    void run.catch(error => {
      const rec = jobs.get(id)
      if (rec) rec.error = error instanceof Error ? error.message : 'Upload failed.'
    })
    // Bound staged-source lifetime even if a tab pauses an upload and disappears.
    setTimeout(() => {
      const rec = jobs.get(id)
      if (rec) {
        jobs.delete(id)
        void rec.job
          .suspendForAuth()
          .finally(() => fs.rm(directory, { recursive: true, force: true }))
      }
    }, 30 * 60_000).unref()
    void run
      .finally(async () => {
        if (['completed', 'failed', 'aborted', 'suspended_auth'].includes(job.snapshot().state)) {
          await fs.rm(directory, { recursive: true, force: true })
          setTimeout(() => jobs.delete(id), 10 * 60_000).unref()
        }
      })
      .catch(() => {})
    return session
  } finally {
    stagingCount--
    if (!published) {
      await activeJob?.suspendForAuth()
      await fs.rm(directory, { recursive: true, force: true })
    }
  }
}

export async function controlGfsUpload(sid: string, operation: string, input: Record<string, any>) {
  if (operation === 'upload-list')
    return [...jobs.values()]
      .filter(
        rec => rec.sid === sid && !['completed', 'aborted'].includes(rec.job.snapshot().state)
      )
      .map(rec => {
        const snapshot = rec.job.snapshot()
        return {
          uploadId: snapshot.session?.uploadId,
          fileName: rec.input.name,
          fileSize: snapshot.totalBytes,
          name: rec.input.name,
          drive: rec.input.drive,
          status: snapshot.state === 'uploading' ? 'active' : snapshot.state,
          target: {
            operation: rec.input.operation,
            ...(rec.input.operation === 'create'
              ? { parentRid: rec.input.target.replace(/-/g, '') }
              : { resourceRid: rec.input.target.replace(/-/g, '') }),
          },
        }
      })
  const rec = jobs.get(input.uploadId)
  if (!rec || rec.sid !== sid) {
    if (operation === 'upload-snapshot') return null
    throw new ApiError('Upload not found.', 404, '')
  }
  if (operation === 'upload-pause') await rec.job.pause()
  if (operation === 'upload-resume') {
    void rec.job
      .resume()
      .catch(error => {
        rec.error = error instanceof Error ? error.message : 'Upload failed.'
      })
      .finally(async () => {
        if (['completed', 'aborted', 'failed'].includes(rec.job.snapshot().state))
          await fs.rm(rec.directory, { recursive: true, force: true })
      })
  }
  if (operation === 'upload-cancel') {
    await rec.job.cancel()
    await fs.rm(rec.directory, { recursive: true, force: true })
    return { ok: true }
  }
  return { ...rec.job.snapshot(), ...(rec.error ? { error: rec.error } : {}) }
}
