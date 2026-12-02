import { useLayoutEffect, useRef, type ReactNode } from 'react'

/** Follow the latest reply until the reader scrolls away from it. */
export function ConversationScroll({ followOnOpen, settleOnOpen = false, streaming = false, children }: {
  followOnOpen: boolean
  settleOnOpen?: boolean
  streaming?: boolean
  children: ReactNode
}) {
  const section = useRef<HTMLElement>(null)
  const streamingRef = useRef(streaming)
  useLayoutEffect(() => { streamingRef.current = streaming }, [streaming])

  useLayoutEffect(() => {
    const chat = section.current
    const scroller = chat?.closest<HTMLElement>('.inspector-scroll, .floating-draft, .bridge-chat-scroll')
    if (!chat || !scroller) return

    const bottom = () => Math.max(0, Math.min(
      scroller.scrollHeight - scroller.clientHeight,
      scroller.scrollTop + chat.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom + 12,
    ))
    let following = followOnOpen
    let lastPosition = scroller.scrollTop
    let frame: number | undefined
    let settling = settleOnOpen
    let quietTimer: number | undefined
    let deadline: number | undefined
    const reveal = () => {
      window.clearTimeout(quietTimer)
      window.clearTimeout(deadline)
      settling = false
      if (scroller.scrollTop === lastPosition) follow()
      else following = false
      chat.dataset.opening = 'ready'
    }
    const waitForQuiet = () => {
      window.clearTimeout(quietTimer)
      quietTimer = window.setTimeout(reveal, 250)
    }
    const follow = () => {
      if (!following) return
      const destination = bottom()
      if (Math.abs(destination - scroller.scrollTop) > 1) scroller.scrollTop = destination
      lastPosition = scroller.scrollTop
    }
    const onScroll = () => {
      const current = scroller.scrollTop
      if (current === lastPosition || settling) return
      lastPosition = current
      following = Math.abs(bottom() - current) <= 48
    }
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) following = false
    }
    const observer = new ResizeObserver(() => {
      if (settling) { waitForQuiet(); return }
      if (frame !== undefined || !following || (settleOnOpen && !streamingRef.current)) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        follow()
      })
    })
    observer.observe(chat)
    observer.observe(scroller)
    if (chat.parentElement && chat.parentElement !== scroller) observer.observe(chat.parentElement)
    if (settling) {
      chat.dataset.opening = 'settling'
      waitForQuiet()
      deadline = window.setTimeout(reveal, 1500)
    } else {
      follow()
    }
    scroller.addEventListener('wheel', onWheel, { passive: true })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      observer.disconnect()
      window.clearTimeout(quietTimer)
      window.clearTimeout(deadline)
      delete chat.dataset.opening
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('scroll', onScroll)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [followOnOpen, settleOnOpen])

  return <section ref={section} className="draft-conversation" aria-label="Local conversation">{children}</section>
}
