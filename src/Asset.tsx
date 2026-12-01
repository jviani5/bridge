import * as Dialog from '@radix-ui/react-dialog'
import { Download, FileText, Image as ImageIcon, Maximize2, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { api, type Attachment } from './model'
import { IconButton } from './ui'

/** An attached file: an image preview you can expand, or a download link. */
const imageType: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' }
export function Asset({ workspace, file, remove }: { workspace: string; file: Attachment; remove?: () => void }) {
  const [url, setUrl] = useState('')
  const [missing, setMissing] = useState(false)
  const [dimensions, setDimensions] = useState('')
  const [imageError, setImageError] = useState(false)
  const [actualSize, setActualSize] = useState(false)
  const mime = Object.hasOwn(imageType, file.name.split('.').at(-1)?.toLowerCase() ?? '') ? imageType[file.name.split('.').at(-1)!.toLowerCase()] : undefined
  useEffect(() => {
    let active = true
    let objectUrl = ''
    void api.asset(workspace, file.id).then(bytes => {
      if (!active) return
      objectUrl = URL.createObjectURL(new Blob([bytes], { type: mime ?? 'application/octet-stream' }))
      setUrl(objectUrl)
    }).catch(() => { if (active) setMissing(true) })
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl) }
  }, [workspace, file.id, mime])
  const format = file.name.split('.').length > 1 ? file.name.split('.').at(-1)?.toUpperCase() : undefined
  const canPreview = !!(mime && url && !imageError)
  return <article className="asset">
    <Dialog.Root onOpenChange={open => { if (!open) setActualSize(false) }}>
      <header className="asset-header">
        {mime ? <ImageIcon size={19} /> : <FileText size={19} />}
        <div className="asset-name">
          <h3>{file.name}</h3>
          <p>{missing ? 'File unavailable' : !url ? 'Loading file…' : [format ?? 'File', dimensions].filter(Boolean).join(' · ')}</p>
        </div>
        <div className="asset-actions">
          {canPreview && <Dialog.Trigger asChild><button className="button subtle" type="button"><Maximize2 size={14} /> Expand</button></Dialog.Trigger>}
          {url && <a className="icon-button" href={url} download={file.name} aria-label={`Download ${file.name}`} title="Download file"><Download size={17} /></a>}
          {remove && <IconButton label={`Remove ${file.name}`} onClick={remove}><Trash2 size={16} /></IconButton>}
        </div>
      </header>
      {canPreview && <>
        <Dialog.Trigger asChild>
          <button className="asset-image-preview" type="button" aria-label={`Expand ${file.name}`}>
            <img src={url} alt={file.name} onLoad={event => {
              const image = event.currentTarget
              setDimensions(`${image.naturalWidth} × ${image.naturalHeight} px`)
            }} onError={() => setImageError(true)} />
          </button>
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay image-overlay" />
          <Dialog.Content className="image-viewer" aria-describedby={undefined}>
            <header className="asset-header">
              <Dialog.Title>{file.name}</Dialog.Title>
              <div className="asset-actions">
                <button className="button subtle" type="button" onClick={() => setActualSize(current => !current)}>{actualSize ? 'Fit to window' : 'Actual size'}</button>
                <a className="icon-button" href={url} download={file.name} aria-label={`Download ${file.name}`} title="Download file"><Download size={17} /></a>
                <Dialog.Close asChild><button type="button" className="icon-button" aria-label="Close image"><X size={19} /></button></Dialog.Close>
              </div>
            </header>
            <div className={`image-viewer-body${actualSize ? ' actual-size' : ''}`}><img src={url} alt={file.name} /></div>
          </Dialog.Content>
        </Dialog.Portal>
      </>}
      {imageError && <p className="asset-error">Preview unavailable. Download the file to open it.</p>}
    </Dialog.Root>
  </article>
}
