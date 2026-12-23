// Runs before the first paint, so the page never flashes in the wrong colours.
try {
  const { theme, mode } = JSON.parse(localStorage.getItem('appearance') || '{}')
  if (theme) document.documentElement.dataset.theme = theme
  if (mode) document.documentElement.dataset.mode = mode
} catch {
  // Storage is blocked, so the default theme applies.
}
