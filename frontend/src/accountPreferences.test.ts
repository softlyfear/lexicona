import { afterEach, describe, expect, it } from 'vitest'
import {
  cancelTrainingSync,
  parseTrainingPreferences,
  speechFromAccount,
  speechToDto,
} from './accountPreferences'
import type { SpeechPreferences } from './speech'

afterEach(() => {
  cancelTrainingSync()
})

const speech: SpeechPreferences = {
  enLocale: 'en-AU',
  enVoiceURI: null,
  enUSVoiceURI: 'browser-us',
  enGBVoiceURI: 'browser-gb',
  ruVoiceURI: 'ru',
  rate: 1,
  autoPrompt: false,
  speakEn: true,
  speakRu: false,
  engineEn: 'server',
  engineEnUS: 'browser',
  engineEnGB: 'auto',
  engineRu: 'browser',
  serverEnUS: 'en_US-lessac-high',
  serverEnGB: null,
  serverRu: null,
}

describe('настройки аккаунта', () => {
  it('принимает полную тренировку и отбрасывает direction en_en и matching вне EN→RU', () => {
    const training = {
      mode: 'input',
      direction: 'ru_en',
      purpose: 'scheduled',
      include_new: false,
      size: 25,
      tag_ids: ['b', 'a', 'a'],
      progress_min: 0,
      progress_max: 100,
      order: 'created_asc',
      shuffle: true,
    }
    expect(parseTrainingPreferences(training)?.tag_ids).toEqual(['a', 'b'])
    expect(parseTrainingPreferences(training)?.include_learned).toBe(false)
    expect(parseTrainingPreferences({ ...training, include_learned: true })?.include_learned).toBe(
      true,
    )
    expect(parseTrainingPreferences({ ...training, include_learned: 'yes' })).toBeNull()
    expect(parseTrainingPreferences({ ...training, direction: 'en_en' })).toBeNull()
    expect(parseTrainingPreferences({ ...training, mode: 'matching' })).toBeNull()
    expect(parseTrainingPreferences({ ...training, size: 0 })).toBeNull()
    expect(parseTrainingPreferences({ ...training, progress_max: 1, progress_min: 2 })).toBeNull()
  })

  it('переводит озвучивание в поля API и обратно', () => {
    const dto = speechToDto(speech)
    expect(dto.en_locale).toBe('en-AU')
    expect(dto.en_us_voice_uri).toBe('browser-us')
    expect(dto.en_gb_voice_uri).toBe('browser-gb')
    expect(dto.engine_en_us).toBe('browser')
    expect(dto.engine_en_gb).toBe('auto')
    expect(dto.rate).toBe(1)
    expect(speechFromAccount(dto)).toEqual(speech)
    expect(speechFromAccount({ ...dto, en_locale: 'fr-FR' })).toBeNull()
    expect(speechFromAccount({ ...dto, en_voice_uri: '' })).toBeNull()
    expect(speechFromAccount({ ...dto, rate: 2 })).toBeNull()
    expect(speechFromAccount({ ...dto, engine_en_gb: null })).toBeNull()
  })

  it('применяет старый источник EN только к отсутствующим региональным полям', () => {
    const legacy = speechToDto(speech)
    delete legacy.engine_en_us
    delete legacy.engine_en_gb
    expect(speechFromAccount(legacy)).toMatchObject({
      engineEnUS: 'server',
      engineEnGB: 'server',
    })
    expect(speechFromAccount({ ...legacy, engine_en_gb: 'browser' })).toMatchObject({
      engineEnUS: 'server',
      engineEnGB: 'browser',
    })
  })

  it.each(['US', 'GB', 'AU'])(
    'переносит старый голос по en-%s только в отсутствующее поле',
    (region) => {
      const legacy = speechToDto({ ...speech, enLocale: `en-${region}`, enVoiceURI: 'old' })
      delete legacy.en_us_voice_uri
      delete legacy.en_gb_voice_uri
      expect(speechFromAccount(legacy)).toMatchObject({
        enVoiceURI: 'old',
        enUSVoiceURI: region === 'US' ? 'old' : null,
        enGBVoiceURI: region === 'GB' ? 'old' : null,
      })
      expect(
        speechFromAccount({ ...legacy, en_us_voice_uri: null, en_gb_voice_uri: null }),
      ).toMatchObject({
        enUSVoiceURI: null,
        enGBVoiceURI: null,
      })
      expect(speechFromAccount({ ...legacy, en_gb_voice_uri: '' })).toBeNull()
    },
  )
})
