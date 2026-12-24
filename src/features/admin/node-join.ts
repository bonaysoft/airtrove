import type { DownloaderJoinCode } from '@shared/types/acquisition'

export const NODE_IMAGE = 'ghcr.io/bonaysoft/airtrove-agent:latest'
const CONTAINER = 'downloader'
const VOLUME = 'downloader-data'

export const NODE_INSTALL_METHODS = ['docker', 'compose', 'synology', 'binary'] as const
export type NodeInstallMethod = (typeof NODE_INSTALL_METHODS)[number]

export type NodeJoinTarget = Pick<DownloaderJoinCode, 'instanceUrl' | 'joinCode'>

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function buildNodeInstallCommand(method: NodeInstallMethod, target: NodeJoinTarget): string {
  switch (method) {
    case 'docker':
      return buildNodeDockerRunCommand(target)
    case 'compose':
    case 'synology':
      return [
        'services:',
        `  ${CONTAINER}:`,
        `    image: ${NODE_IMAGE}`,
        `    container_name: ${CONTAINER}`,
        '    restart: unless-stopped',
        '    environment:',
        `      AIRTROVE_URL: ${shellQuote(target.instanceUrl)}`,
        `      NODE_TOKEN: ${shellQuote(target.joinCode)}`,
        '    volumes:',
        `      - ${VOLUME}:/data`,
        'volumes:',
        `  ${VOLUME}:`,
      ].join('\n')
    case 'binary':
      return `AIRTROVE_URL=${shellQuote(target.instanceUrl)} NODE_TOKEN=${shellQuote(target.joinCode)} ./downloader`
  }
}

export function buildNodeDockerRunCommand(target: NodeJoinTarget): string {
  return [
    'docker run -d \\',
    `  --name ${CONTAINER} \\`,
    '  --restart unless-stopped \\',
    `  -e AIRTROVE_URL=${shellQuote(target.instanceUrl)} \\`,
    `  -e NODE_TOKEN=${shellQuote(target.joinCode)} \\`,
    `  -v ${VOLUME}:/data \\`,
    `  ${NODE_IMAGE}`,
  ].join('\n')
}

export function buildNodeUpdateCommand(): string {
  return [
    '# Docker Compose / 群晖',
    'docker compose pull && docker compose up -d',
    '# docker run',
    `docker pull ${NODE_IMAGE} && docker rm -f ${CONTAINER} && \\`,
    `  docker run -d --name ${CONTAINER} --restart unless-stopped -v ${VOLUME}:/data ${NODE_IMAGE}`,
  ].join('\n')
}

export function compareVersions(a: string, b: string): number {
  const parts = (value: string) =>
    value
      .replace(/^v/u, '')
      .split(/[.-]/u)
      .map((part) => Number.parseInt(part, 10) || 0)
  const left = parts(a)
  const right = parts(b)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}
