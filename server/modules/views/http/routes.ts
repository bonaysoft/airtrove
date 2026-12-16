import { Hono } from 'hono'
import { registerAvailabilityRoutes } from './availability'
import { registerBookCoverRoutes, registerBookRoutes } from './books'
import { registerResourceApiRoutes } from './catalog-items'
import { registerChartRoutes } from './charts'
import {
  registerBookPageRoutes,
  registerCalendarRoutes,
  registerMusicPageRoutes,
  registerPlaylistPageRoutes,
} from './composed-pages'
import { registerDownloadListRoutes } from './downloads'
import { registerEditionRoutes } from './edition'
import type { ViewsEnv } from './env'
import { registerMediaRoutes } from './media'
import { registerMemberRoutes } from './members'
import { registerMusicRoutes } from './music'
import { registerNodeTaskRoutes } from './node-tasks'
import { registerOnboardingRoutes } from './onboarding'
import { registerSearchRoutes } from './search'
import { registerStremioAddonRoutes, registerStremioSettingsRoutes } from './stremio'

function routesOf(register: (routes: Hono<ViewsEnv>) => void): Hono<ViewsEnv> {
  const routes = new Hono<ViewsEnv>()
  register(routes)
  return routes
}

export const catalogRoutes = routesOf((routes) => {
  registerResourceApiRoutes(routes)
  registerMediaRoutes(routes)
  registerBookRoutes(routes)
  registerMusicRoutes(routes)
})
export const searchRoutes = routesOf(registerSearchRoutes)
export const chartRoutes = routesOf(registerChartRoutes)
export const musicPageRoutes = routesOf(registerMusicPageRoutes)
export const bookPageRoutes = routesOf(registerBookPageRoutes)
export const playlistPageRoutes = routesOf(registerPlaylistPageRoutes)
export const bookCoverRoutes = routesOf(registerBookCoverRoutes)
export const calendarRoutes = routesOf(registerCalendarRoutes)
export const availabilityRoutes = routesOf(registerAvailabilityRoutes)
export const nodeTaskRoutes = routesOf(registerNodeTaskRoutes)
export const downloadListRoutes = routesOf(registerDownloadListRoutes)
export const memberRoutes = routesOf(registerMemberRoutes)
export const editionRoutes = routesOf(registerEditionRoutes)
export const onboardingRoutes = routesOf(registerOnboardingRoutes)
export const stremioSettingsRoutes = routesOf(registerStremioSettingsRoutes)
export const stremioAddonRoutes = routesOf(registerStremioAddonRoutes)
