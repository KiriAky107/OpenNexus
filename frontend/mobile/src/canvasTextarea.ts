// Textareas expose LF and count UTF-16 units. Skip the extra unit of each CRLF.
function rawOffset(source: string, offset: number) {
  let pair = source.indexOf('\r\n')
  while (pair >= 0 && pair < offset) {
    offset++
    pair = source.indexOf('\r\n', pair + 2)
  }
  return offset
}

function join(left: string, right: string) {
  // Deleting the text between a lone CR and LF must leave two visible breaks.
  return left.endsWith('\r') && right.startsWith('\n') ? left + '\r' + right : left + right
}

export function textareaDisplay(source: string) {
  return source.replace(/\r\n?/g, '\n')
}

/** Splice a single textarea edit into node content or raw JSON without rewriting surrounding lines. */
export function applyTextareaEdit(source: string, before: string, after: string, caret: number) {
  if (before === after) return source
  if (!source.includes('\r')) return after

  // Match the tail beyond the caret first to disambiguate repeated blank lines.
  const limit = Math.min(before.length, after.length)
  const sameTail = (n: number) => before[before.length - n - 1] === after[after.length - n - 1]
  let tail = 0, start = 0
  while (tail < limit && tail < after.length - caret && sameTail(tail)) tail++
  while (start < limit - tail && before[start] === after[start]) start++
  // Some input methods move the caret to the end even for a local replacement.
  while (tail < limit - start && sameTail(tail)) tail++

  const preferred = source.match(/\r\n?|\n/)![0]
  const inserted = after.slice(start, after.length - tail).replaceAll('\n', preferred)
  const prefix = source.slice(0, rawOffset(source, start))
  const suffix = source.slice(rawOffset(source, before.length - tail))
  return join(join(prefix, inserted), suffix)
}
