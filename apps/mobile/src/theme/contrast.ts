/** WCAG 2.1 relative luminance and contrast ratio. Accepts #RGB, #RRGGBB, or rgba(). */

function channel(value: number) {
  const c = value / 255
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function parseColor(input: string): { r: number; g: number; b: number; a: number } {
  const hex = input.trim()
  const short = /^#([0-9a-f]{3})$/i.exec(hex)
  if (short) {
    const [r, g, b] = short[1]!.split('').map((ch) => parseInt(ch + ch, 16))
    return { r: r!, g: g!, b: b!, a: 1 }
  }
  const long = /^#([0-9a-f]{6})$/i.exec(hex)
  if (long) {
    const n = long[1]!
    return { r: parseInt(n.slice(0, 2), 16), g: parseInt(n.slice(2, 4), 16), b: parseInt(n.slice(4, 6), 16), a: 1 }
  }
  const rgba = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(hex)
  if (rgba) return { r: Number(rgba[1]), g: Number(rgba[2]), b: Number(rgba[3]), a: rgba[4] === undefined ? 1 : Number(rgba[4]) }
  throw new Error(`Unrecognised colour: ${input}`)
}

export function composite(fg: string, bg: string): { r: number; g: number; b: number } {
  const f = parseColor(fg)
  const b = parseColor(bg)
  const a = f.a
  return {
    r: f.r * a + b.r * (1 - a),
    g: f.g * a + b.g * (1 - a),
    b: f.b * a + b.b * (1 - a),
  }
}

export function luminance(color: string, over = '#000000'): number {
  const { r, g, b } = color.startsWith('rgba') || color.startsWith('rgb') ? composite(color, over) : parseColor(color)
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

export function contrastRatio(fg: string, bg: string): number {
  const background = bg.startsWith('rgba') || bg.startsWith('rgb') ? composite(bg, '#000000') : parseColor(bg)
  const bgHex = `#${[background.r, background.g, background.b].map((n) => Math.round(n).toString(16).padStart(2, '0')).join('')}`
  const L1 = luminance(fg, bgHex)
  const L2 = luminance(bgHex)
  const [hi, lo] = L1 > L2 ? [L1, L2] : [L2, L1]
  return (hi + 0.05) / (lo + 0.05)
}

export function grade(ratio: number, large = false): 'AAA' | 'AA' | 'fail' {
  if (ratio >= (large ? 4.5 : 7)) return 'AAA'
  if (ratio >= (large ? 3 : 4.5)) return 'AA'
  return 'fail'
}
