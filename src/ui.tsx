import * as Dialog from '@radix-ui/react-dialog'
import { Fragment, useState, type FormEvent, type ReactNode } from 'react'
import { X } from 'lucide-react'

type Field = { key: string; label: string; value?: string; optional?: boolean; max?: number; placeholder?: string; multiline?: boolean; options?: { value: string; label: string }[]
  /** A checkbox list. The submitted value is the checked values joined by newlines. */
  choices?: { value: string; label: string; hint?: string; checked?: boolean; disabled?: boolean; group?: string }[] }
export type Form = {
  title: string; description?: string; action: string; fields?: Field[]; preview?: string; previewLabel?: string; workingLabel?: string; danger?: boolean;
  submit: (values: Record<string, string>) => Promise<unknown> | unknown
  /** Called when the dialog closes without submitting. */
  cancelled?: () => void
}

export function FormDialog({ form, close: done }: { form: Form; close: () => void }) {
  const close = () => { form.cancelled?.(); done() }
  const [error, setError] = useState('')
  const [working, setWorking] = useState(false)
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const values = Object.fromEntries([...data].map(([key, value]) => [key, String(value).trim()]))
    form.fields?.filter(field => field.choices).forEach(field => { values[field.key] = data.getAll(field.key).map(String).join('\n') })
    if (form.fields?.some(field => field.choices && !field.optional && !values[field.key])) { setError('Choose at least one.'); return }
    if (form.fields?.some(field => !field.optional && !values[field.key])) { setError('Complete all required fields.'); return }
    setWorking(true)
    setError('')
    try { await form.submit(values); done() } catch (error) { setError(String(error)); setWorking(false) }
  }
  return <Dialog.Root open onOpenChange={open => { if (!open && !working) close() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="dialog-overlay" />
      <Dialog.Content className="dialog" aria-describedby={form.description ? 'dialog-description' : undefined}>
        <div className="dialog-heading">
          <Dialog.Title>{form.title}</Dialog.Title>
          <IconButton label="Close dialog" onClick={close} disabled={working}><X size={17} /></IconButton>
        </div>
        {form.description && <Dialog.Description id="dialog-description">{form.description}</Dialog.Description>}
        <form onSubmit={submit}>
          {form.preview && <label className="field">{form.previewLabel ?? 'Prompt'}
            <textarea readOnly value={form.preview} rows={9} onFocus={event => event.currentTarget.select()} />
          </label>}
          {form.fields?.map(field => field.choices ? <fieldset className="field choice-list" key={field.key}><legend>{field.label}</legend>
            {field.choices.map((choice, index) => <Fragment key={choice.value}>
              {choice.group && choice.group !== field.choices![index - 1]?.group && <span className="choice-group">{choice.group}</span>}
              <label className={choice.disabled ? 'choice disabled' : 'choice'}>
                <input type="checkbox" name={field.key} value={choice.value} defaultChecked={choice.checked} disabled={choice.disabled} />
                <span>{choice.label}</span>{choice.hint && <small>{choice.hint}</small>}
              </label>
            </Fragment>)}
          </fieldset> : <label className="field" key={field.key}>{field.label}
            {field.options ? <select name={field.key} defaultValue={field.value} required={!field.optional}>
              {field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select> : field.multiline ? <textarea name={field.key} defaultValue={field.value} placeholder={field.placeholder} maxLength={field.max} required={!field.optional} rows={5} /> : <input name={field.key} defaultValue={field.value} placeholder={field.placeholder} maxLength={field.max} required={!field.optional} />}
          </label>)}
          {error && <p className="error" role="alert">{error}</p>}
          <div className="dialog-actions">
            <button type="button" className="button subtle" onClick={close} disabled={working}>Cancel</button>
            <button className={form.danger ? 'button danger' : 'button primary'} disabled={working}>{working ? (form.workingLabel ?? 'Saving…') : form.action}</button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

export function IconButton({ label, onClick, children, disabled, active }: {
  label: string; onClick: () => void; children: ReactNode; disabled?: boolean; active?: boolean
}) {
  return <button type="button" aria-label={label} title={label} onClick={onClick} disabled={disabled} className={`icon-button${active ? ' active' : ''}`}>{children}</button>
}
