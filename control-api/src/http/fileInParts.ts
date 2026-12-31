const PART_BYTES = 64 * 1024

/**
 * A file that is in memory already, for RunningTransfer.send. As a single part it
 * would not move for as long as a slow client reads it, and hit the idle limit.
 */
export function fileInParts(file: Buffer): ReadableStream<Uint8Array> {
  let begin = 0
  return new ReadableStream({
    pull(controller) {
      const part = file.subarray(begin, begin + PART_BYTES)
      begin += PART_BYTES
      if (part.length > 0) controller.enqueue(part)
      else controller.close()
    },
  })
}
