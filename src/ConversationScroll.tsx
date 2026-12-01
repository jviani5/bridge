import { useLayoutEffect, useRef, type ReactNode } from 'react'

/** Follow the latest reply until the reader scrolls away from it. */
export function ConversationScroll({ followOnOpen, children }: { followOnOpen: boolean; children: ReactNode }) {
  const section = useRef<HTMLElement>(null)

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
    const follow = () => {
      if (!following) return
      const destination = bottom()
      if (Math.abs(destination - scroller.scrollTop) > 1) scroller.scrollTop = destination
      lastPosition = scroller.scrollTop
    }
    const onScroll = () => {
      const current = scroller.scrollTop
      if (current === lastPosition) return
      lastPosition = current
      following = Math.abs(bottom() - current) <= 48
    }
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) following = false
    }
    const observer = new ResizeObserver(() => {
      if (frame !== undefined || !following) return
      frame = requestAnimationFrame(() => {
        frame = undefined
        follow()
      })
    })
    observer.observe(chat)
    observer.observe(scroller)
    if (chat.parentElement && chat.parentElement !== scroller) observer.observe(chat.parentElement)
    follow()
    scroller.addEventListener('wheel', onWheel, { passive: true })
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      observer.disconnect()
      scroller.removeEventListener('wheel', onWheel)
      scroller.removeEventListener('scroll', onScroll)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [followOnOpen])

  return <section ref={section} className="draft-conversation" aria-label="Local conversation">{children}</section>
}
