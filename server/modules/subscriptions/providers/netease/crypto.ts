import { constants, createCipheriv, createHash, publicEncrypt } from 'node:crypto'

const WEAPI_IV = '0102030405060708'
const WEAPI_PRESET_KEY = '0CoJUm6Qyw8W8jud'
const EAPI_KEY = 'e82ckenh8dichen8'
const WEAPI_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ37BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvaklV8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44oncaTWz7OBGLbCiK45wIDAQAB
-----END PUBLIC KEY-----`
const SECRET_CHARACTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

export function encryptEapi(path: string, data: Record<string, unknown>): string {
  const text = JSON.stringify(data)
  const digest = createHash('md5').update(`nobody${path}use${text}md5forencrypt`).digest('hex')
  const plaintext = `${path}-36cd479b6b5-${text}-36cd479b6b5-${digest}`
  const cipher = createCipheriv('aes-128-ecb', EAPI_KEY, new Uint8Array(0))
  return Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    .toString('hex')
    .toUpperCase()
}

export async function encryptWeapi(data: Record<string, unknown>): Promise<{ params: string; encSecKey: string }> {
  const secretKey = randomSecret()
  const firstPass = await aesCbcEncrypt(JSON.stringify(data), WEAPI_PRESET_KEY)
  const params = await aesCbcEncrypt(firstPass, secretKey)
  const reversed = new TextEncoder().encode([...secretKey].reverse().join(''))
  const padded = new Uint8Array(128)
  padded.set(reversed, padded.length - reversed.length)
  const encSecKey = publicEncrypt({ key: WEAPI_PUBLIC_KEY, padding: constants.RSA_NO_PADDING }, padded).toString('hex')
  return { params, encSecKey }
}

export function randomHex(length: number): string {
  return [...crypto.getRandomValues(new Uint8Array(length))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function aesCbcEncrypt(value: string, keyValue: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(keyValue), 'AES-CBC', false, ['encrypt'])
  const encrypted = await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv: new TextEncoder().encode(WEAPI_IV) },
    key,
    new TextEncoder().encode(value),
  )
  return toBase64(new Uint8Array(encrypted))
}

function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return [...bytes].map((byte) => SECRET_CHARACTERS[byte % SECRET_CHARACTERS.length]).join('')
}

function toBase64(value: Uint8Array): string {
  let binary = ''
  for (const byte of value) binary += String.fromCharCode(byte)
  return btoa(binary)
}
