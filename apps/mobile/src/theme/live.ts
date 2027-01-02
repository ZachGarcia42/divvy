import { registerThemeBinder } from './ThemeProvider'
import { DARK, uiFrom, type Tokens, type Ui } from './tokens'

/** A live palette object that screens can close over; ThemeProvider mutates it and re-renders subscribers. */
export function liveUi(): Ui {
  const ui = { ...uiFrom(DARK) }
  registerThemeBinder((tokens: Tokens) => { Object.assign(ui, uiFrom(tokens)) })
  return ui
}
