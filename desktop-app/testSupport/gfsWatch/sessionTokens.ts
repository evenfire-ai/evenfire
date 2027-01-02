export const USER_A = '6f1c2a3b-4d5e-4f60-8a7b-1c2d3e4f5a6b'
export const USER_B = '0a9b8c7d-6e5f-4a3b-9c2d-1e0f2a3b4c5d'
export const TEAM_1 = '11111111-2222-4333-8444-555555555555'
export const TEAM_2 = '66666666-7777-4888-9999-aaaaaaaaaaaa'

/** A canonical key for drive `d1` and a hex index. */
export function key(kind: 'file' | 'dir', n: number, drive = 'd1'): string {
  return `${kind}:gfs://${drive}/${n.toString(16).padStart(32, '0')}`
}
