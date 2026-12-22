export type ReleaseManifest = {
  releaseId: string
  externalRestApiVersion: string
  rpcProxyVersion: string
  desktopVersion: string
  minimumDesktopVersion: string
}

export const releaseManifest: ReleaseManifest = {
  releaseId: 'v0.14.0',
  externalRestApiVersion: '0.1.222',
  rpcProxyVersion: '0.1.187',
  desktopVersion: '0.14.0',
  minimumDesktopVersion: '0.1.252',
}
