export type ReleaseManifest = {
  releaseId: string
  externalRestApiVersion: string
  rpcProxyVersion: string
  desktopVersion: string
  minimumDesktopVersion: string
}

export const releaseManifest: ReleaseManifest = {
  releaseId: 'v0.12.2',
  externalRestApiVersion: '0.1.223',
  rpcProxyVersion: '0.1.185',
  desktopVersion: '0.12.2',
  minimumDesktopVersion: '0.1.252',
}
