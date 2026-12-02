import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'
import { useEffect, useState } from 'react'

type Readiness = { git: boolean; tools: string[] }

/**
 * What a new Mac still needs, shown on the start screen only when something is missing: Git (Apple's free command
 * line tools, a few minutes, no Xcode) and one AI tool. It checks again when Bridge comes back to the front.
 */
export function SetupCheck() {
  const [ready, setReady] = useState<Readiness>()
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    const check = () => void invoke<Readiness>('setup_check').then(setReady).catch(() => undefined)
    check()
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [])
  if (!ready || (ready.git && ready.tools.length)) return null
  return <section className="setup-check" aria-label="Before you start">
    <strong>Before you start</strong>
    {!ready.git && <p>
      <span>Bridge saves versions with Git. Apple installs it for free in a few minutes; you don’t need Xcode.</span>
      <button type="button" className="button subtle" disabled={asked} onClick={() => { setAsked(true); void invoke('install_git').catch(() => setAsked(false)) }}>
        {asked ? 'Follow Apple’s installer' : 'Install Git'}</button>
    </p>}
    {!ready.tools.length && <p>
      <span>Bridge works with the AI coding tool you already use. Install Claude Code, Codex or Gemini CLI and sign in once.</span>
      <button type="button" className="button subtle" onClick={() => void openUrl('https://github.com/jviani5/bridge#install-in-under-two-minutes')}>How</button>
    </p>}
  </section>
}
