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
  // Until when the view keeps following even outside a reply: just after a send, and as a reply wraps up.
  const pinnedUntil = useRef(0)
  useLayoutEffect(() => {
    if (streamingRef.current && !streaming) pinnedUntil.current = Date.now() + 2000
    streamingRef.current = streaming
  }, [streaming])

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
    // What's in the middle of the view, so a change of width (the side panel opening) keeps your place.
    let width = scroller.clientWidth
    let anchor: { element: Element; top: number } | undefined
    const remember = () => {
      const box = scroller.getBoundingClientRect()
      const element = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      anchor = element && chat.contains(element) ? { element, top: element.getBoundingClientRect().top } : undefined
    }
    const reveal = () => {
      window.clearTimeout(quietTimer)
      window.clearTimeout(deadline)
      settling = false
      if (scroller.scrollTop === lastPosition) follow()
      else following = false
      chat.dataset.opening = 'ready'
      remember()
    }
    const waitForQuiet = () => {
      window.clearTimeout(quietTimer)
      quietTimer = window.setTimeout(reveal, 100)
    }
    const follow = () => {
      if (!following) return
      const destination = bottom()
      if (Math.abs(destination - scroller.scrollTop) > 1) scroller.scrollTop = destination
      lastPosition = scroller.scrollTop
      remember()
    }
    const onScroll = () => {
      const current = scroller.scrollTop
      if (current === lastPosition || settling) return
      lastPosition = current
      following = Math.abs(bottom() - current) <= 48
      remember()
    }
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) following = false
    }
    // Sending a message jumps to it and follows the reply, wherever you had scrolled (like a terminal).
    const onPrompted = () => {
      following = true
      settling = false
      pinnedUntil.current = Date.now() + 4000
      requestAnimationFrame(follow)
    }
    window.addEventListener('bridge:prompted', onPrompted)
    const observer = new ResizeObserver(() => {
      if (settling) { waitForQuiet(); return }
      if (scroller.clientWidth !== width) {
        width = scroller.clientWidth
        if (following) follow()
        else if (anchor?.element.isConnected) {
          scroller.scrollTop += anchor.element.getBoundingClientRect().top - anchor.top
          lastPosition = scroller.scrollTop
          remember()
        }
        return
      }
      if (frame !== undefined || !following || (settleOnOpen && !streamingRef.current && Date.now() > pinnedUntil.current)) return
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
      deadline = window.setTimeout(reveal, 450)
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
      window.removeEventListener('bridge:prompted', onPrompted)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [followOnOpen, settleOnOpen])

  return <section ref={section} className="draft-conversation" aria-label="Local conversation">{children}</section>
}
