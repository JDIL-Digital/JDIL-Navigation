import { useEffect, useRef } from 'react'

/**
 * Calls `fn` silently on a fixed interval while the component is mounted — for
 * background data refresh that must NEVER blank the UI. The caller's `fn` should
 * fetch WITHOUT toggling a full-page loading spinner (e.g. load({ silent: true })).
 *
 * - Does not fire immediately: the page's own initial load already fetched once.
 * - Only fires while the tab is visible, so a backgrounded tab doesn't refresh.
 * - Stores `fn` in a ref, so a new `fn` identity each render never resets the timer.
 *
 * @param {() => void} fn          Silent refresh callback.
 * @param {number}     intervalMs  Interval in ms. Falsy disables the poll.
 */
export default function useSilentRefresh(fn, intervalMs) {
  const fnRef = useRef(fn)
  fnRef.current = fn

  useEffect(() => {
    if (!intervalMs) return
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      fnRef.current?.()
    }, intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
}
