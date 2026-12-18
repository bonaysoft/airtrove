import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { checkDriveSignIn, listStorageFolders, startDriveSignIn } from '@/lib/api'
import { DriveFields } from './drive-fields'
import { FolderBrowser } from './folder-browser'
import { ProviderGuideCard } from './provider-guide-card'
import { emptyDriveFields, STORAGE_PRESETS } from './storage-presets'

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  startDriveSignIn: vi.fn(),
  checkDriveSignIn: vi.fn(),
  listStorageFolders: vi.fn(),
}))

afterEach(() => {
  vi.useRealTimers()
  vi.resetAllMocks()
})

function Pair({ kind }: { kind: '115' | 'baidu' | 'guangya' | 'mobile' | 'quark' }) {
  const [value, setValue] = useState(emptyDriveFields)
  return (
    <DriveFields kind={kind} value={value} onChange={(patch) => setValue((previous) => ({ ...previous, ...patch }))} />
  )
}

async function signIn() {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Authorize drive' }))
  })
}
async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

it('shows 115 scan and confirmation separately, then invalidates approval on an app change', async () => {
  vi.useFakeTimers()
  vi.mocked(startDriveSignIn).mockResolvedValue({
    scan: 'private',
    qrText: 'qr-content',
    expiresAt: Date.now() + 60000,
    interval: 2,
  })
  vi.mocked(checkDriveSignIn)
    .mockResolvedValueOnce({ status: 'scanned' })
    .mockResolvedValueOnce({ status: 'authorized', authorization: 'granted' })
  render(<Pair kind="115" />)
  expect(screen.getByRole('button', { name: 'Authorize drive' })).toBeDisabled()
  const app = screen.getByLabelText('App ID')
  fireEvent.change(app, { target: { value: '  app  ' } })
  await signIn()
  expect(startDriveSignIn).toHaveBeenCalledWith({ kind: '115', clientId: 'app' })
  expect(screen.getByText('Scan and confirm in the 115 app.', { selector: 'span' })).toBeVisible()
  await advance(2000)
  expect(checkDriveSignIn).toHaveBeenCalledWith('private')
  expect(screen.getByText(/Code scanned/)).toBeVisible()
  await advance(2000)
  expect(screen.getByText('Drive authorized')).toBeVisible()
  expect(document.body.textContent).not.toContain('granted')
  fireEvent.change(app, { target: { value: 'other' } })
  expect(screen.queryByText('Drive authorized')).toBeNull()
  expect(screen.getByRole('button', { name: 'Authorize drive' })).toBeEnabled()
})

it('stops checking the previous Baidu application and offers a retry on expiry', async () => {
  vi.useFakeTimers()
  vi.mocked(startDriveSignIn).mockResolvedValue({
    scan: 'private',
    userCode: 'abcd',
    verificationUrl: 'https://openapi.baidu.com/device',
    expiresAt: Date.now() + 10000,
    interval: 5,
  })
  vi.mocked(checkDriveSignIn).mockResolvedValue({ status: 'waiting' })
  render(<Pair kind="baidu" />)
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'api' } })
  expect(screen.getByRole('button', { name: 'Authorize drive' })).toBeDisabled()
  const appSecret = screen.getByLabelText('Secret Key')
  expect(appSecret).toHaveAttribute('type', 'password')
  fireEvent.change(appSecret, { target: { value: 'secret' } })
  await signIn()
  expect(screen.getByRole('link', { name: /Enter this code|Authorize on/ })).toHaveAttribute(
    'href',
    'https://openapi.baidu.com/device',
  )
  expect(screen.getByText('abcd')).toBeVisible()
  fireEvent.change(appSecret, { target: { value: 'other' } })
  expect(screen.queryByText('abcd')).toBeNull()
  await advance(5000)
  expect(checkDriveSignIn).not.toHaveBeenCalled()
  await signIn()
  await advance(5000)
  expect(screen.getByRole('alert')).toHaveTextContent(/expired/)
  expect(screen.getByRole('button', { name: 'Authorize drive' })).toBeEnabled()
  vi.mocked(startDriveSignIn).mockRejectedValueOnce(new Error('private error'))
  await signIn()
  expect(screen.getByRole('alert')).toHaveTextContent('Could not authorize the drive.')
  expect(document.body.textContent).not.toContain('private error')
})

it('separates folder results when an account changes and keeps its session out of the query key', async () => {
  const client = new QueryClient()
  const select = vi.fn()
  vi.mocked(listStorageFolders)
    .mockResolvedValueOnce({ items: [{ name: 'Account A films', locator: 'films' }] })
    .mockResolvedValueOnce({ items: [{ name: 'Account B videos', locator: 'videos' }] })
  const form = (authorization: string) => (
    <QueryClientProvider client={client}>
      <FolderBrowser
        kind="115"
        endpoint="https://115.com"
        credentials={{ authorization }}
        bucket=""
        value=""
        onSelect={select}
      />
    </QueryClientProvider>
  )
  const { rerender } = render(form('first-secret'))
  expect(await screen.findByText('Account A films')).toBeVisible()
  rerender(form('first-secret'))
  expect(listStorageFolders).toHaveBeenCalledOnce()
  rerender(form('next-secret'))
  expect(await screen.findByText('Account B videos')).toBeVisible()
  expect(screen.queryByText('Account A films')).toBeNull()
  expect(listStorageFolders).toHaveBeenLastCalledWith(
    expect.objectContaining({ credentials: { authorization: 'next-secret' } }),
  )
  expect(
    JSON.stringify(
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.queryKey),
    ),
  ).not.toContain('secret')
})

it('keeps a single account grant for Guangya with no secondary web credential', async () => {
  vi.useFakeTimers()
  vi.mocked(startDriveSignIn).mockResolvedValue({
    scan: 'sealed',
    qrText: 'qr',
    interval: 2,
    expiresAt: Date.now() + 60000,
  })
  vi.mocked(checkDriveSignIn).mockResolvedValue({ status: 'authorized', authorization: 'approved' })
  render(<Pair kind="guangya" />)
  expect(screen.queryByLabelText(/Cookie|Authorization|captcha_token|device_id/)).toBeNull()
  fireEvent.change(screen.getByLabelText('Client ID'), { target: { value: 'user-app' } })
  await signIn()
  expect(screen.getByText('Scan and confirm in the Guangya app.', { selector: 'span' })).toBeVisible()
  await advance(2000)
  expect(screen.getByText('Drive authorized')).toBeVisible()
})

it('opens the official Mobile consent page and redeems only after the owner returns', async () => {
  const verificationUrl = 'https://miniapp.yun.139.com/middle/index.html#/middlePage?uuid=123'
  vi.mocked(startDriveSignIn).mockResolvedValue({
    scan: 'sealed',
    verificationUrl,
    interval: 5,
    expiresAt: Date.now() + 600000,
  })
  vi.mocked(checkDriveSignIn).mockResolvedValue({ status: 'authorized', authorization: 'approved' })
  render(<Pair kind="mobile" />)
  for (const [label, value] of [
    ['App ID', 'own'],
    ['App Key', 'public'],
    ['Secret Key', 'private'],
  ])
    fireEvent.change(screen.getByLabelText(label), { target: { value } })
  await signIn()
  expect(startDriveSignIn).toHaveBeenCalledWith({
    kind: 'mobile',
    clientId: 'own',
    appKey: 'public',
    clientSecret: 'private',
  })
  expect(screen.getByRole('link', { name: /Enter this code|Authorize on/ })).toHaveAttribute('href', verificationUrl)
  expect(checkDriveSignIn).not.toHaveBeenCalled()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'I have approved access' }))
  })
  expect(checkDriveSignIn).toHaveBeenCalledWith('sealed')
  expect(screen.queryByRole('link', { name: /Authorize on/ })).toBeNull()
})

it('opens Quark approval and polls without asking for account tokens', async () => {
  vi.useFakeTimers()
  const verificationUrl = 'https://pan.quark.cn/authorize'
  vi.mocked(startDriveSignIn).mockResolvedValue({
    scan: 'sealed',
    verificationUrl,
    expiresAt: Date.now() + 60000,
    interval: 3,
  })
  vi.mocked(checkDriveSignIn).mockResolvedValue({ status: 'authorized', authorization: 'approved' })
  render(<Pair kind="quark" />)
  for (const label of ['Client ID', 'Sign Key'])
    fireEvent.change(screen.getByLabelText(label), { target: { value: label } })
  expect(screen.getByLabelText('Sign Key')).toHaveAttribute('type', 'password')
  await signIn()
  expect(startDriveSignIn).toHaveBeenCalledWith({
    kind: 'quark',
    clientId: 'Client ID',
    clientSecret: 'Sign Key',
  })
  expect(screen.getByRole('link', { name: /Enter this code|Authorize on/ })).toHaveAttribute('href', verificationUrl)
  await advance(3000)
  expect(screen.getByText('Drive authorized')).toBeVisible()
})

it.each(STORAGE_PRESETS.filter((p) => p.group === 'drive'))('guides $id users to the provider before authorization', ({
  id,
  consoleUrl,
}) => {
  const { container } = render(<ProviderGuideCard id={id} />)
  const links = screen.getAllByRole('link')
  expect(links[0]).toHaveAttribute('href', consoleUrl)
  for (const link of links) {
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noreferrer')
    expect(link.getAttribute('href')).toMatch(/^https:\/\//)
  }
  expect(screen.getAllByRole('listitem')).toHaveLength(3)
  expect(container.textContent).not.toContain('storageWizard')
  const path = {
    mobile: '/admin/storages',
    google_drive: '/api/storages/google-drive/callback',
    onedrive: '/api/storages/onedrive/callback',
    aliyundrive: '/api/storages/aliyundrive/callback',
  }
  expect(container.querySelector('code')?.textContent).toBe(
    id in path ? window.location.origin + path[id as keyof typeof path] : undefined,
  )
})

it('keeps Quark registration limits visible when reconnecting', () => {
  render(<DriveFields kind="quark" value={emptyDriveFields} onChange={() => {}} editing />)
  expect(screen.getByText(/Public app registration remains unconfirmed/)).toBeVisible()
  expect(screen.getByRole('link', { name: 'Quark authorization overview' })).toHaveAttribute(
    'href',
    'https://github.com/quark-clouddrive/quarkclouddrive_offical',
  )
})

it('verifies both OpenList tokens with the signing app and clears them after approval', async () => {
  vi.mocked(checkDriveSignIn).mockResolvedValue({ status: 'authorized', authorization: 'sealed' })
  render(<Pair kind="quark" />)
  expect(screen.getByRole('link', { name: 'OpenList authorization' })).toHaveAttribute(
    'href',
    'https://api.oplist.org/',
  )
  fireEvent.click(screen.getByLabelText('Import from OpenList'))
  const submit = screen.getByRole('button', { name: 'Verify and import' })
  for (const label of ['App ID', 'Sign Key', 'Access Token', 'Refresh Token']) {
    expect(submit).toBeDisabled()
    const field = screen.getByLabelText(label)
    if (label !== 'App ID') expect(field).toHaveAttribute('type', 'password')
    fireEvent.change(field, { target: { value: label } })
  }
  await act(async () => {
    fireEvent.click(submit)
  })
  expect(checkDriveSignIn).toHaveBeenCalledWith({
    kind: 'quark',
    source: 'openlist',
    clientId: 'App ID',
    clientSecret: 'Sign Key',
    accessToken: 'Access Token',
    refreshToken: 'Refresh Token',
  })
  expect(screen.getByText('Drive authorized')).toBeVisible()
  fireEvent.change(screen.getByLabelText('App ID'), { target: { value: 'changed' } })
  expect(screen.getByLabelText('Refresh Token')).toHaveValue('')
  expect(screen.getByLabelText('Access Token')).toHaveValue('')
})
