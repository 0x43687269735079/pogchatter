import { type ReactElement, useContext, useEffect, useRef, useState } from 'react'
import { MAX_USER_NOTE_LENGTH, type Platform } from '@shared/model'
import { isAccountId } from '@shared/accountId'
import { type NotesStatus, RenderPrefsContext } from '@renderer/renderPrefs'
import { noteKey } from '@renderer/userNotes'

interface UserNoteEditorProps {
  platform: Platform
  /** The account id the note belongs to. */
  userId: string
  /** The account's current name, stored with the note for a human reading the file. */
  handle: string
  /**
   * Whether the account id comes from a trusted source. A Twitch author seen only in third-party
   * history (recent-messages) whose id no profile lookup has confirmed is not: a note must not be
   * pinned to an id nobody has vouched for.
   */
  verified: boolean
}

/** Why the note can't be edited right now, or undefined when it can. */
export function noteBlockedReason(input: {
  platform: Platform
  userId: string
  verified: boolean
  notesStatus: NotesStatus
}): string | undefined {
  if (!isAccountId(input.platform, input.userId)) {
    return 'This chatter has no account id, so a note can’t be kept for them.'
  }
  if (!input.verified) {
    return 'Seen only in chat history from a third party — wait for a live message to add a note.'
  }
  if (input.notesStatus === 'loading') {
    return 'Loading notes…'
  }
  if (input.notesStatus === 'failed') {
    return 'Notes couldn’t be loaded, so editing is off to avoid overwriting one.'
  }
  return undefined
}

/**
 * The user card's moderator note: one editable text per account (kept on this computer), saved
 * with an explicit button. The draft follows the saved note until the moderator starts typing;
 * after that, a change saved elsewhere doesn't overwrite what they're writing. A failed save keeps
 * the draft and shows why.
 */
export function UserNoteEditor({
  platform,
  userId,
  handle,
  verified
}: UserNoteEditorProps): ReactElement {
  const { notes, notesStatus, notesProblem } = useContext(RenderPrefsContext)
  const blocked = noteBlockedReason({ platform, userId, verified, notesStatus })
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
        disabled={busy || blocked !== undefined}
        onChange={(event) => {
          dirtyRef.current = true
          setDraft(event.target.value)
        }}
      />
      <div className="pc-ua-note-bar">
        <button
          type="button"
          className="pc-mbtn pri"
          disabled={busy || !changed || tooLong || blocked !== undefined}
          onClick={() => void save(draft)}
        >
          save note
        </button>
        {saved !== '' ? (
          <button
            type="button"
            className="pc-mbtn"
            disabled={busy || blocked !== undefined}
            title="Delete this note"
            onClick={() => void save('')}
          >
            delete
          </button>
        ) : null}
        {blocked !== undefined ? <span className="pc-ua-logstatus">{blocked}</span> : null}
        {tooLong ? (
          <span className="pc-ua-logstatus err">
            {draft.trim().length} / {MAX_USER_NOTE_LENGTH} characters
          </span>
        ) : null}
        {error !== undefined ? (
          <span className="pc-ua-logstatus err">could not save: {error}</span>
        ) : null}
        {notesProblem !== undefined ? (
          <span className="pc-ua-logstatus err">{notesProblem}</span>
        ) : null}
      </div>
    </div>
  )
}
