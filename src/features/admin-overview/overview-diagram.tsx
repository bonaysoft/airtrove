import { Film, Users } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link } from 'react-router'
import { AdminGlyph } from '@/features/admin/admin-glyphs'
import { fromNow } from '@/features/admin/admin-ui'
import { formatSpeed } from '@/shared/lib/format-size'
import './overview-diagram.css'

type NodeId = 'members' | 'core' | 'metadata' | 'indexers' | 'downloads' | 'storage'
type EdgeId = Exclude<NodeId, 'core'> | 'upload'
type Tone = 'ready' | 'active' | 'error' | 'unknown' | 'setup'

export interface DiagramNode {
  id: NodeId
  title: string
  to: string
  status: { label: ReactNode; tone: Tone }
}

export interface OverviewActivity {
  id: string
  edge: EdgeId
  at: number
  failure: boolean
  label: string
}

const icons: Record<NodeId, ReactNode> = {
  core: null,
  members: <Users />,
  metadata: <Film />,
  indexers: <AdminGlyph name="search" />,
  downloads: <AdminGlyph name="server" />,
  storage: <AdminGlyph name="db" />,
}

const edges = {
  members: ['members', 'core'],
  metadata: ['core', 'metadata'],
  indexers: ['core', 'indexers'],
  downloads: ['downloads', 'core'],
  storage: ['core', 'storage'],
  upload: ['downloads', 'storage'],
} as const satisfies Record<EdgeId, readonly [NodeId, NodeId]>

const paths = {
  wide: {
    members: 'M 180 230 H 485',
    metadata: 'M 485 205 C 640 205 640 90 815 90',
    indexers: 'M 485 230 H 815',
    downloads: 'M 815 370 C 640 370 640 255 485 255',
    storage: 'M 485 230 V 410',
    upload: 'M 815 370 C 815 410 670 410 485 410',
  },
  narrow: {
    members: 'M 250 88 V 218',
    metadata: 'M 250 218 C 250 262 126 216 126 325',
    indexers: 'M 250 218 C 250 262 374 216 374 325',
    downloads: 'M 126 456 V 412 Q 126 384 183 384 H 219 Q 250 384 250 345 V 218',
    storage: 'M 250 218 V 345 Q 250 384 281 384 H 317 Q 374 384 374 412 V 456',
    upload: 'M 126 456 H 374',
  },
} as const

const edgeIds = Object.keys(edges) as EdgeId[]
function startPacket(animation: SVGAnimateMotionElement | null) {
  animation?.beginElement?.()
}

const RECENT_MS = 90_000
const ACTIVITY_WINDOW_MS = 24 * 60 * 60_000

export function OverviewDiagram({
  nodes,
  members,
  activity,
  brand,
  uploadBps,
}: {
  nodes: DiagramNode[]
  members: ReactNode
  activity: OverviewActivity[]
  brand: ReactNode
  uploadBps: number
}) {
  const { t, i18n } = useTranslation()
  const [hovered, setHovered] = useState<NodeId>()
  const [focused, setFocused] = useState<NodeId>()
  const highlight = hovered ?? focused
  const now = Date.now()
  const ordered = activity
    .filter((item) => item.at <= now && item.at >= now - ACTIVITY_WINDOW_MS)
    .sort((a, b) => b.at - a.at)
  const latest = ordered[0]
  const related = new Set<NodeId>(highlight ? [highlight] : [])
  for (const endpoints of Object.values(edges)) {
    if (highlight && endpoints.some((id) => id === highlight)) for (const id of endpoints) related.add(id)
  }

  return (
    <figure aria-label={t('overviewGraphTitle')} className="overview-diagram">
      <div className="overview-board">
        {(['wide', 'narrow'] as const).map((layout) => (
          <svg
            key={layout}
            className={`overview-wires overview-wires--${layout}`}
            viewBox={layout === 'wide' ? '0 0 1000 500' : '0 0 500 520'}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {edgeIds.map((id) => {
              const [from, to] = edges[id]
              const node = nodes.find((entry) => entry.id === (from === 'core' ? to : from))
              const event = ordered.find((item) => item.edge === id)
              const fresh = event && event.at >= now - RECENT_MS ? event : undefined
              const isUploading = id === 'upload' && uploadBps > 0
              const tone = isUploading ? 'active' : id === 'upload' ? 'unknown' : node?.status.tone
              const dimmed = highlight && highlight !== from && highlight !== to
              return (
                <g
                  key={id}
                  data-edge={id}
                  data-tone={tone}
                  data-dimmed={dimmed || undefined}
                  data-uploading={isUploading || undefined}
                  className="overview-edge"
                >
                  <path d={paths[layout][id]} vectorEffect="non-scaling-stroke" />
                  {fresh || isUploading ? (
                    <circle
                      key={fresh ? `${fresh.id}-${fresh.at}` : 'upload'}
                      data-failure={fresh?.failure || undefined}
                      className={isUploading ? 'overview-packet overview-packet--upload' : 'overview-packet'}
                      r={layout === 'wide' ? 4 : 5}
                    >
                      <animateMotion
                        ref={startPacket}
                        begin="indefinite"
                        path={paths[layout][id]}
                        dur={isUploading ? '2.4s' : '1.4s'}
                        repeatCount={isUploading ? 'indefinite' : '1'}
                      />
                    </circle>
                  ) : null}
                </g>
              )
            })}
          </svg>
        ))}

        {nodes.map((node) => (
          <div
            className="overview-node"
            data-node={node.id}
            data-tone={node.status.tone}
            data-highlighted={(highlight && related.has(node.id)) || undefined}
            key={node.id}
            onPointerEnter={() => setHovered(node.id)}
            onPointerLeave={() => setHovered(undefined)}
          >
            <Link
              to={node.to}
              className="overview-node-link"
              onFocus={() => setFocused(node.id)}
              onBlur={() => setFocused(undefined)}
            >
              {node.id === 'core' ? brand : <span className="overview-icon">{icons[node.id]}</span>}
              <span className="min-w-0">
                <b className="overview-node-title">{node.title}</b>
                <span className="overview-node-status">{node.status.label}</span>
              </span>
            </Link>
            {node.id === 'members' ? members : null}
          </div>
        ))}
      </div>
      <figcaption className="overview-caption">
        <span className="overview-activity" aria-live="polite">
          {latest ? (
            <>
              <span className="overview-activity-dot" data-failure={latest.failure || undefined} aria-hidden="true" />
              <span>{latest.label}</span>
              <time dateTime={new Date(latest.at).toISOString()}>{fromNow(latest.at, i18n.language)}</time>
            </>
          ) : (
            <span>{t('overviewGraphQuiet')}</span>
          )}
        </span>
        {uploadBps > 0 ? <span>{t('overviewGraphUpload', { speed: formatSpeed(uploadBps) })}</span> : null}
      </figcaption>
    </figure>
  )
}
