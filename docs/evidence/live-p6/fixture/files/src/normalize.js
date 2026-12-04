/**
 * Arithmetic mean of a list of numbers.
 * @param {number[]} values
 * @returns {number}
 */
export function average(values) {
  let sum = 0
  for (const value of values) sum += value
  return sum / values.length
}

/**
 * Scale counts to fractions of their total.
 * @param {number[]} counts
 * @returns {number[]}
 */
export function normalizeCounts(counts) {
  const total = counts.reduce((acc, count) => acc + count, 0)
  return counts.map((count) => count / total)
}
