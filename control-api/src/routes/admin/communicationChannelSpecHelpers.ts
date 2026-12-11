import type { K8sGateway } from '../../k8s.js'

export function extractK8sStatusCode(err: unknown): number | undefined {
  const e = err as {
    statusCode?: number
    code?: number
    response?: { statusCode?: number; status?: number }
  }
  return e.statusCode ?? e.code ?? e.response?.statusCode ?? e.response?.status
}

export function ccCredentialsSecretName(ccName: string): string {
  return `cc-${ccName}-credentials`
}

/**
 * A CommunicationChannel may reference its own credentials Secret only. Returns an
 * error text, or null when the ref is absent or names that Secret. The comparison is
 * exact, without trimming, because Host Context Controller grants the channel reader
 * access by the same exact comparison.
 */
export function communicationChannelCredentialsSecretRefError(
  ccName: string,
  spec: Record<string, unknown>
): string | null {
  const ref = spec.credentialsSecretRef
  if (ref === undefined || ref === null) return null

  const name =
    typeof ref === 'object' && !Array.isArray(ref) ? (ref as { name?: unknown }).name : undefined
  const ownName = ccCredentialsSecretName(ccName)
  if (name === ownName) return null

  const detail =
    typeof name === 'string' ? `names "${name}"` : 'is not an object with a string "name"'
  return (
    `CommunicationChannel "${ccName}" must reference the credentials Secret "${ownName}": ` +
    `"spec.credentialsSecretRef" ${detail}. The channel reader is granted access to no other ` +
    'Secret. Set "spec.credentialsSecretRef" to ' +
    `{"name":"${ownName}"} with a PUT of the channel, after creating that Secret with the ` +
    'provider credentials of the channel, or omit it on create and supply a "credentials" envelope.'
  )
}

function credentialsSecretRefName(spec: Record<string, unknown> | null | undefined): string | null {
  const ref = spec?.credentialsSecretRef
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return null
  const name = (ref as { name?: unknown }).name
  return typeof name === 'string' && name.trim() ? name.trim() : null
}

export async function preserveCommunicationChannelCredentialsSecretRef(
  gateway: K8sGateway,
  name: string,
  ns: string,
  spec: Record<string, unknown>,
  existingSpec?: Record<string, unknown> | null
): Promise<Record<string, unknown>> {
  if (spec.credentialsSecretRef) return spec

  let existingSecretRefName = credentialsSecretRefName(existingSpec)
  if (existingSpec === undefined) {
    try {
      const existing = (await gateway.getResource('communicationchannels', name, ns)) as {
        spec?: Record<string, unknown>
      }
      existingSecretRefName = credentialsSecretRefName(existing.spec)
    } catch (err) {
      if (extractK8sStatusCode(err) !== 404) throw err
    }
  }

  if (existingSecretRefName) {
    return { ...spec, credentialsSecretRef: { name: existingSecretRefName } }
  }

  const defaultSecretName = ccCredentialsSecretName(name)
  try {
    await gateway.getSecret(defaultSecretName, ns)
    return { ...spec, credentialsSecretRef: { name: defaultSecretName } }
  } catch (err) {
    if (extractK8sStatusCode(err) !== 404) throw err
  }

  return spec
}
