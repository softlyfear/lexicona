import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import {
  api,
  errorMessage,
  type ResumedItem,
  type TrainingItem,
  type Word,
  type WordInput,
} from '../api'
import { isWordEditConflict } from '../wordEdit'
import { WordForm } from './WordForm'
import ui from './ui.module.css'
import css from '../pages/pages.module.css'

export function EditWordButton({
  name,
  disabled,
  onEdit,
}: {
  name: string
  disabled?: boolean
  onEdit: () => void
}) {
  return (
    <button
      type="button"
      className={css.editWord}
      aria-label={`Редактировать слово «${name}»`}
      title="Редактировать слово"
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation()
        onEdit()
      }}
    >
      <span aria-hidden="true">✎</span>
    </button>
  )
}

type EditorProps = {
  wordId: string
  item?: Pick<TrainingItem, 'id' | 'snapshot_revision'>
  onClose: () => void
  onSaved: (before: Word, saved: Word, refreshed?: ResumedItem) => void
}

export function TrainingWordEditor(props: EditorProps) {
  return <TrainingWordDraft key={props.wordId} {...props} />
}

function TrainingWordDraft({ wordId, item, onClose, onSaved }: EditorProps) {
  const queryClient = useQueryClient()
  const tags = useQuery({ queryKey: ['tags'], queryFn: api.listTags })
  const word = useQuery({
    queryKey: ['word', wordId],
    queryFn: () => api.getWord(wordId),
    refetchOnMount: 'always',
  })
  const [snapshot, setSnapshot] = useState<Word>()
  if (!snapshot && word.isFetchedAfterMount && word.isSuccess) setSnapshot(word.data)
  const save = useMutation({
    mutationFn: async ({ input, before }: { input: WordInput; before: Word }) =>
      item
        ? api.updateTrainingWord(item.id, before, input, item.snapshot_revision)
        : { word: await api.updateWord(before.id, input, before.edit_revision), item: undefined },
    onError: (error) => {
      if (isWordEditConflict(error)) {
        void queryClient.invalidateQueries({ queryKey: ['words'] })
        void queryClient.invalidateQueries({ queryKey: ['word', wordId] })
      }
    },
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['words'] }),
        queryClient.invalidateQueries({ queryKey: ['tags'] }),
        queryClient.invalidateQueries({ queryKey: ['word', wordId] }),
      ]),
  })
  return (
    <section className={css.stack}>
      <h1 className={css.title}>Редактировать слово</h1>
      {!snapshot && !word.isError && (
        <p role="status" className={ui.muted}>
          Загружаем слово…
        </p>
      )}
      {!snapshot && word.isError && (
        <>
          <p role="alert" className={ui.error}>
            {errorMessage(word.error)}
          </p>
          <div className={css.actions}>
            <button type="button" className={ui.button} onClick={onClose}>
              Вернуться к заданию
            </button>
          </div>
        </>
      )}
      {snapshot && (
        <WordForm
          word={snapshot}
          pending={save.isPending}
          blockCancelWhileSaving={item !== undefined}
          saveBlocked={isWordEditConflict(save.error)}
          error={save.isError ? errorMessage(save.error) : null}
          onSubmit={(input) =>
            save.mutate(
              { input, before: snapshot },
              { onSuccess: (saved) => onSaved(snapshot, saved.word, saved.item) },
            )
          }
          onCancel={onClose}
          availableTags={tags.data ?? []}
          tagsLoading={tags.isLoading}
          tagsError={tags.isError ? errorMessage(tags.error) : null}
        />
      )}
    </section>
  )
}
