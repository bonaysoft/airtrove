import type { MouseEvent } from 'react'
import { useLocation, useNavigate } from 'react-router'

export function useLeaveBack(): (event: MouseEvent<HTMLAnchorElement>) => void {
  const navigate = useNavigate()
  const openedInApp = useLocation().key !== 'default'
  return (event) => {
    if (!openedInApp) return
    event.preventDefault()
    navigate(-1)
  }
}
