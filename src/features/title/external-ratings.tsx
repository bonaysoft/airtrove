import type { MediaExternalRating } from '@shared/types/metadata'
import { useTranslation } from 'react-i18next'

const LABEL_KEYS: Record<MediaExternalRating['source'], string> = {
  imdb: 'titleRatingImdb',
  rottenTomatoes: 'titleRatingRottenTomatoes',
  metacritic: 'titleRatingMetacritic',
  letterboxd: 'titleRatingLetterboxd',
  trakt: 'titleRatingTrakt',
  bangumi: 'titleRatingBangumi',
}

export function ExternalRatings({ ratings }: { ratings: MediaExternalRating[] | undefined }) {
  const { t } = useTranslation()
  if (!ratings?.length) return null
  return ratings.map((rating) => {
    const content = (
      <>
        <span className="text-ink-3">{t(LABEL_KEYS[rating.source])}</span>{' '}
        <span className="text-ink">{rating.value}</span>
      </>
    )
    return rating.url ? (
      <a key={rating.source} href={rating.url} target="_blank" rel="noreferrer" className="hover:underline">
        {content}
      </a>
    ) : (
      <span key={rating.source}>{content}</span>
    )
  })
}
