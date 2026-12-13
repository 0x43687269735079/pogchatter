import { type ReactElement, useContext, useEffect, useRef, useState } from 'react'
import { MAX_USER_NOTE_LENGTH, type Platform } from '@shared/model'
import { RenderPrefsContext } from '@renderer/renderPrefs'
import { noteKey } from '@renderer/userNotes'

interface UserNoteEditorProps {
  platform: Platform
  /** The account id the note belongs to. */
  userId: string
  /** The account's current name, stored with the note for a human reading the file. */
  handle: string
}

/**
 * The user card's moderator note: one editable text per account (kept on this computer), saved
 * with an explicit button. The draft follows the saved note until the moderator starts typing;
 * after that, a change saved elsewhere doesn't overwrite what they're writing. A failed save keeps
 * the draft and shows why.
 */
export function UserNoteEditor({ platform, userId, handle }: UserNoteEditorProps): ReactElement {
  const { notes } = useContext(RenderPrefsContext)
  const saved = notes.get(noteKey(platform, userId))?.text ?? ''
  const [draft, setDraft] = useState(saved)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const dirtyRef = useRef(false)

  // A new account starts from its own note; an untouched draft follows the saved one.
  useEffect(() => {
    dirtyRef.current = false
    setError(undefined)
  }, [platform, userId])
  useEffect(() => {
    if (!dirtyRef.current) {
      setDraft(saved)
    }
  }, [saved, platform, userId])

  async function save(text: string): Promise<void> {
    setBusy(true)
    setError(undefined)
    try {
      const result = await window.chat.setUserNote(platform, userId, text, handle)
      if (result.ok) {
        dirtyRef.current = false
        setDraft(text.trim())
      } else {
        setError(result.error)
      }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }

  const changed = draft.trim() !== saved
  const tooLong = draft.trim().length > MAX_USER_NOTE_LENGTH
  return (
    <div className="pc-ua-note">
      <textarea
        className="pc-ua-note-text"
        placeholder="Moderator note — why this user is being watched (kept on this computer only)"
        value={draft}
        rows={2}
        disabled={busy}
        onChange={(event) => {
          dirtyRef.current = true
          setDraft(event.target.value)
        }}
      />
      <div className="pc-ua-note-bar">
        <button
          type="button"
          className="pc-mbtn pri"
          disabled={busy || !changed || tooLong}
          onClick={() => void save(draft)}
        >
          save note
        </button>
        {saved !== '' ? (
          <button
            type="button"
            className="pc-mbtn"
            disabled={busy}
            title="Delete this note"
            onClick={() => void save('')}
          >
            delete
          </button>
        ) : null}
        {tooLong ? (
          <span className="pc-ua-logstatus err">
            {draft.trim().length} / {MAX_USER_NOTE_LENGTH} characters
          </span>
        ) : null}
        {error !== undefined ? (
          <span className="pc-ua-logstatus err">could not save: {error}</span>
        ) : null}
      </div>
    </div>
  )
}
