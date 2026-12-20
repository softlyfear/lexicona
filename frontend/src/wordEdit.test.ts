import { expect, it } from 'vitest'
import { verbFormsSpeech } from './wordEdit'

it('splits long verb sequences at form boundaries within the speech API limit', () => {
  const base = 'a'.repeat(81)
  const pastSimple = Array.from({ length: 10 }, (_, i) => `${'b'.repeat(98)}${i}`)
  const pastParticiple = Array.from({ length: 10 }, (_, i) => `${'𐐀'.repeat(98)}${i}`)

  const parts = verbFormsSpeech(base, {
    past_simple: pastSimple,
    past_participle: pastParticiple,
  })

  expect(parts).toEqual([
    [base, ...pastSimple, ...pastParticiple.slice(0, 9)].join(', '),
    pastParticiple[9],
  ])
  expect([...parts[0]!]).toHaveLength(2000)
})
