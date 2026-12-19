export function translationSpeechParts(translations: readonly string[]) {
  const parts: string[] = []
  for (const translation of translations) {
    const previous = parts.at(-1)
    const joined = previous ? `${previous}; ${translation}` : translation
    // Keep each request within the existing length of a single translation.
    if (previous && [...joined].length <= 200) parts[parts.length - 1] = joined
    else parts.push(translation)
  }
  return parts
}
