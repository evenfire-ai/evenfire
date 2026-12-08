export type ReleaseManifest = {
  releaseId: string
  externalRestApiVersion: string
  rpcProxyVersion: string
  desktopVersion: string
  minimumDesktopVersion: string
}

export const releaseManifest: ReleaseManifest = {
  releaseId: 'v0.13.0',
  externalRestApiVersion: '0.1.222',
  rpcProxyVersion: '0.1.185',
  desktopVersion: '0.13.0',
  minimumDesktopVersion: '0.1.252',
}
