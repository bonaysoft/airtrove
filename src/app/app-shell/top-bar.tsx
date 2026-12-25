import { createContext, type ReactNode, useContext } from 'react'
import { createPortal } from 'react-dom'

export const TopBarPlace = createContext<HTMLElement | null>(null)

export function TopBar({ children }: { children: ReactNode }) {
  const place = useContext(TopBarPlace)
  return place ? createPortal(children, place) : null
}
