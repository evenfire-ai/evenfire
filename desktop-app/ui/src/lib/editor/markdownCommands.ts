// Keep the upstream command implementation out of the initial renderer graph.
// The editor host must still validate its current mutation authority before use.
export function loadMarkdownCommands() {
  return import('./markdownCommandsCatalog')
}
