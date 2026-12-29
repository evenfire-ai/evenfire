export function isTaken(error: Error): boolean {
  return error.message.includes('already exists')
}
