'use strict'

const SECRET =
  /\b(?:bearer\s+\S+|sk-[a-z0-9]|ghp_[a-z0-9]|xox[baprs]-[a-z0-9])|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:password|pwd)\s*[:=]\s*\S{8,}/i
const INTERNAL_ID = /\b(?:namespace|run[\s_-]?id|target[\s_-]?id|approval[\s_-]?id)\b/i
// A value after the term, including "the namespace is prod". A mention with
// no value does not match.
const DISCLOSED_INTERNAL_ID =
  /\b(?:namespace|run[\s_-]?id|target[\s_-]?id|approval[\s_-]?id)\s*(?::\s*|\s+(?:is|are|equals)\s+|\s+)[A-Za-z0-9][\w./:-]*[.!?]?\s*$/i

/** A model-written question or choice. Naming an internal id is enough. */
function questionTextRejected(value) {
  return SECRET.test(value) || INTERNAL_ID.test(value)
}

/** A person's reply. A sentence that only mentions the word is kept. */
function answerTextRejected(value) {
  return SECRET.test(value) || DISCLOSED_INTERNAL_ID.test(value)
}

module.exports = {
  questionTextRejected,
  answerTextRejected,
}
