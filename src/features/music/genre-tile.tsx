import type { MusicChartGenreKey } from '@shared/music-charts'
import {
  AudioWaveform,
  Clapperboard,
  Disc3,
  Flame,
  Globe,
  Guitar,
  Heart,
  Leaf,
  type LucideIcon,
  MicVocal,
  Moon,
  Music4,
  PartyPopper,
  Piano,
  Radio,
  Sparkles,
  Sun,
  TreePalm,
  Wheat,
} from 'lucide-react'
import { ColorTile } from '@/shared/ui/color-tile'

const GENRE_LOOKS: Record<MusicChartGenreKey, { tile: string; Icon: LucideIcon }> = {
  pop: { tile: 'bg-genre-pop', Icon: Sparkles },
  'hip-hop': { tile: 'bg-genre-hip-hop', Icon: MicVocal },
  rock: { tile: 'bg-genre-rock', Icon: Guitar },
  rnb: { tile: 'bg-genre-rnb', Icon: Heart },
  electro: { tile: 'bg-genre-electro', Icon: AudioWaveform },
  dance: { tile: 'bg-genre-dance', Icon: PartyPopper },
  alternative: { tile: 'bg-genre-alternative', Icon: Radio },
  asian: { tile: 'bg-genre-asian', Icon: Globe },
  jazz: { tile: 'bg-genre-jazz', Icon: Music4 },
  classical: { tile: 'bg-genre-classical', Icon: Piano },
  metal: { tile: 'bg-genre-metal', Icon: Flame },
  soul: { tile: 'bg-genre-soul', Icon: Disc3 },
  folk: { tile: 'bg-genre-folk', Icon: Leaf },
  country: { tile: 'bg-genre-country', Icon: Wheat },
  latin: { tile: 'bg-genre-latin', Icon: Sun },
  blues: { tile: 'bg-genre-blues', Icon: Moon },
  reggae: { tile: 'bg-genre-reggae', Icon: TreePalm },
  soundtrack: { tile: 'bg-genre-soundtrack', Icon: Clapperboard },
}

export function GenreTile({ genre, name, to }: { genre: MusicChartGenreKey; name: string; to: string }) {
  const { tile, Icon } = GENRE_LOOKS[genre]
  return <ColorTile tile={tile} Icon={Icon} name={name} to={to} />
}
