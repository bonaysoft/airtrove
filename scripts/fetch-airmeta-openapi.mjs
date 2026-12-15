import { writeFile } from 'node:fs/promises'

const source = 'https://airmeta.tftt.cc/api/docs/openapi.json'
const target = new URL('../server/modules/metadata/gateways/airmeta-openapi.json', import.meta.url)

const response = await fetch(source, { headers: { Accept: 'application/json' } })
if (!response.ok) throw new Error(`${source} answered ${response.status}`)
await writeFile(target, `${JSON.stringify(await response.json(), null, 2)}\n`)
