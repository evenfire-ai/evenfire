/** In a module of its own because no test can replace `location.reload`. */
export function reloadPage(): void {
  window.location.reload()
}
