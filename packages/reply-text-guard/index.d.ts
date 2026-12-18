/** A model-written question or choice. Naming an internal id is enough. */
export function questionTextRejected(value: string): boolean

/** A person's reply. A sentence that only mentions the word is kept. */
export function answerTextRejected(value: string): boolean
