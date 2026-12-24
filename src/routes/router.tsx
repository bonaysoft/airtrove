import type { ReactNode } from 'react'
import { createBrowserRouter, Navigate, type RouteObject, useParams } from 'react-router'
import { AuthenticatedShell } from '@/components/app-shell/authenticated-shell'
import { pageHeaderRoute } from '@/components/app-shell/types'
import { useAuth } from '@/contexts/auth'
import { BackgroundTasksPage } from '@/routes/admin-background-tasks'
import { AdminNotificationsPage } from '@/routes/admin-notifications'
import { AdminOverviewPage } from '@/routes/admin-overview'
import { AdminRequestsPage } from '@/routes/admin-requests'
import { AdminSitePage } from '@/routes/admin-site'
import { AuthGate } from '@/routes/auth-gate'
import { BookAuthorPage } from '@/routes/book-author'
import { BookPage } from '@/routes/book-page'
import { BookReaderPage } from '@/routes/book-reader'
import { BooksLibraryPage, BooksSavedPage } from '@/routes/books'
import { BooksDiscoverPage } from '@/routes/books-discover'
import { CalendarPage } from '@/routes/calendar'
import { CollectionPage, TmdbCollectionPage } from '@/routes/collection-page'
import { DownloadersPage } from '@/routes/downloaders'
import { DownloadsPage } from '@/routes/downloads'
import { FilmsDiscoverPage } from '@/routes/films-discover'
import { FilmsLibraryPage } from '@/routes/films-library'
import { FilmsSavedPage } from '@/routes/films-saved'
import { HomePage } from '@/routes/home'
import { IndexersPage } from '@/routes/indexers'
import { MediaSourcesPage } from '@/routes/media-sources'
import { MusicLibraryPage, MusicSavedPage } from '@/routes/music'
import { MusicAlbumAddress, MusicArtistAddress, MusicEditionAddress, MusicSongAddress } from '@/routes/music-addresses'
import { MusicDiscoverPage } from '@/routes/music-discover'
import { OnboardingPage } from '@/routes/onboarding'
import { PersonCreditsPage } from '@/routes/person-credits'
import { PlaylistPage } from '@/routes/playlist-page'
import { PlaylistsPage } from '@/routes/playlists'
import { RequestsPage } from '@/routes/requests'
import { SeriesTitlePage } from '@/routes/series-page'
import { SettingsPage } from '@/routes/settings'
import { StoragesPage } from '@/routes/storages'
import { MovieTitlePage } from '@/routes/title-page'
import { UsersPage } from '@/routes/users'
import { WatchEpisodePage, WatchMoviePage } from '@/routes/watch'

export const appRoutes: RouteObject[] = [
  {
    path: '/',
    element: <AuthGate />,
    children: [
      { path: 'login', element: null },
      { path: 'forgot-password', element: null },
      { path: 'reset-password', element: null },
      { path: 'join', element: null },
      {
        path: 'onboarding',
        element: (
          <AdminRoute>
            <OnboardingPage />
          </AdminRoute>
        ),
      },
      {
        path: 'watch/movie/:id',
        element: <WatchMoviePage />,
      },
      {
        path: 'watch/tv/:id/:season/:episode',
        element: <WatchEpisodePage />,
      },
      {
        element: <AuthenticatedShell />,
        children: [
          {
            index: true,
            handle: pageHeaderRoute,
            element: <HomePage />,
          },
          {
            path: 'films',
            handle: pageHeaderRoute,
            element: <FilmsLibraryPage />,
          },
          {
            path: 'films/discover',
            handle: pageHeaderRoute,
            element: <FilmsDiscoverPage />,
          },
          {
            path: 'films/saved',
            handle: pageHeaderRoute,
            element: <FilmsSavedPage />,
          },
          {
            path: 'movies',
            element: <Navigate to="/films/discover?kind=movie" replace />,
          },
          {
            path: 'movies/:id',
            handle: pageHeaderRoute,
            element: <MovieTitlePage />,
          },
          {
            path: 'series',
            element: <Navigate to="/films/discover?kind=tv" replace />,
          },
          {
            path: 'animations',
            element: <Navigate to="/films/discover?kind=anime" replace />,
          },
          {
            path: 'music',
            handle: pageHeaderRoute,
            element: <MusicLibraryPage />,
          },
          {
            path: 'music/discover',
            handle: pageHeaderRoute,
            element: <MusicDiscoverPage />,
          },
          {
            path: 'music/saved',
            handle: pageHeaderRoute,
            element: <MusicSavedPage />,
          },
          {
            path: 'music/albums/:id',
            handle: pageHeaderRoute,
            element: <MusicAlbumAddress />,
          },
          {
            path: 'music/songs/:id',
            handle: pageHeaderRoute,
            element: <MusicSongAddress />,
          },
          {
            path: 'music/artists/:id',
            handle: pageHeaderRoute,
            element: <MusicArtistAddress />,
          },
          {
            path: 'music/editions/:id',
            handle: pageHeaderRoute,
            element: <MusicEditionAddress />,
          },
          {
            path: 'books',
            handle: pageHeaderRoute,
            element: <BooksLibraryPage />,
          },
          {
            path: 'books/discover',
            handle: pageHeaderRoute,
            element: <BooksDiscoverPage />,
          },
          {
            path: 'books/saved',
            handle: pageHeaderRoute,
            element: <BooksSavedPage />,
          },
          {
            path: 'books/authors/:id',
            handle: pageHeaderRoute,
            element: <BookAuthorPage />,
          },
          {
            path: 'books/:key',
            handle: pageHeaderRoute,
            element: <BookPage />,
          },
          {
            path: 'books/:key/read',
            handle: pageHeaderRoute,
            element: <BookReaderPage />,
          },
          {
            path: 'series/:id',
            handle: pageHeaderRoute,
            element: <SeriesTitlePage />,
          },
          {
            path: 'series/:id/seasons/:seasonNumber',
            element: <SeasonRedirect />,
          },
          {
            path: 'people/:id',
            handle: pageHeaderRoute,
            element: <PersonCreditsPage />,
          },
          {
            path: 'library',
            element: <Navigate to="/library/media" replace />,
          },
          {
            path: 'library/media',
            element: <Navigate to="/films/saved" replace />,
          },
          {
            path: 'library/books',
            element: <Navigate to="/books/saved" replace />,
          },
          {
            path: 'library/music',
            element: <Navigate to="/music/saved" replace />,
          },
          {
            path: 'library/music/playlists',
            element: <Navigate to="/playlists" replace />,
          },
          {
            path: 'library/music/playlists/:collectionId',
            element: <PlaylistRedirect />,
          },
          {
            path: 'library/music/albums',
            element: <Navigate to="/music/saved" replace />,
          },
          {
            path: 'collections/tmdb/:tmdbId',
            handle: pageHeaderRoute,
            element: <TmdbCollectionPage />,
          },
          {
            path: 'collections/:id',
            handle: pageHeaderRoute,
            element: <CollectionPage />,
          },
          {
            path: 'playlists',
            handle: pageHeaderRoute,
            element: <PlaylistsPage />,
          },
          {
            path: 'playlists/:id',
            handle: pageHeaderRoute,
            element: <PlaylistPage />,
          },
          {
            path: 'calendar',
            handle: pageHeaderRoute,
            element: <CalendarPage />,
          },
          {
            path: 'requests',
            handle: pageHeaderRoute,
            element: <RequestsPage />,
          },
          {
            path: 'downloads',
            handle: pageHeaderRoute,
            element: <DownloadsPage />,
          },
          {
            path: 'settings',
            handle: pageHeaderRoute,
            element: <SettingsPage />,
          },
          {
            path: 'admin',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <AdminOverviewPage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/downloaders',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <DownloadersPage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/storages',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <StoragesPage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/media-sources',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <MediaSourcesPage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/requests',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <AdminRequestsPage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/indexers',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <IndexersPage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/notifications',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <AdminNotificationsPage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/background-tasks',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <BackgroundTasksPage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/site',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <AdminSitePage />
              </AdminRoute>
            ),
          },
          {
            path: 'admin/users',
            handle: pageHeaderRoute,
            element: (
              <AdminRoute>
                <UsersPage />
              </AdminRoute>
            ),
          },
          {
            path: '*',
            element: <Navigate to="/" replace />,
          },
        ],
      },
    ],
  },
]

export const router = createBrowserRouter(appRoutes)

function PlaylistRedirect() {
  const { collectionId = '' } = useParams()
  return <Navigate to={`/playlists/${encodeURIComponent(collectionId)}`} replace />
}

function SeasonRedirect() {
  const { id, seasonNumber } = useParams()
  return <Navigate to={`/series/${id}?s=${seasonNumber}`} replace />
}

function AdminRoute({ children }: { children: ReactNode }) {
  const { isAdmin } = useAuth()
  if (!isAdmin) return <Navigate to="/" replace />

  return children
}
