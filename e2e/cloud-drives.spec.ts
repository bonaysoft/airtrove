import { expect, test } from './support/test'

test('connects a drive in storage settings and chooses it as the movie destination [spec: cloud-drives/setup]', async ({
  page,
  request,
}) => {
  const routes = '/api/storages/routing'
  const { routing: original } = await (await request.get(routes)).json()
  await page.setViewportSize({ width: 320, height: 720 })
  await page.goto('/admin/storages')
  await page.getByRole('button', { name: 'Add storage', exact: true }).click()
  const sheet = page.getByRole('dialog')
  for (const provider of [
    'Quark Drive',
    '115 Drive',
    'Baidu Netdisk',
    'Aliyun Drive',
    '123 Pan',
    'Tianyi Cloud',
    'China Mobile Cloud',
    'UC Drive',
    'Xunlei Drive',
    'PikPak',
    'Guangya Drive',
  ]) {
    await expect(sheet.getByText(provider, { exact: true })).toBeVisible()
  }
  await sheet.getByRole('button', { name: /Quark Drive/ }).click()
  const next = sheet.getByRole('button', { name: 'Continue' })
  await expect(next).toBeInViewport({ ratio: 1 })
  const credential = sheet.getByLabel('Cookie', { exact: true })
  await expect(credential).toHaveAttribute('type', 'password')
  await next.click()
  await expect(sheet.getByText('This field is required')).toBeVisible()
  await credential.fill('expired-session')
  await next.click()
  await sheet.getByPlaceholder('Quark Drive').fill('Cloud Movies')
  const health = page.waitForResponse(
    (response) => response.url().endsWith('/health') && response.url().includes('/storages/'),
  )
  await sheet.getByRole('button', { name: 'Finish & connect' }).click()
  const checked = await health
  const storage = new URL(checked.url()).pathname.replace(/\/health$/u, '')
  try {
    expect(await checked.json()).toMatchObject({ status: 'offline' })
    await expect(sheet.getByText('Reauthorization required')).toBeVisible()
    await sheet.getByRole('button', { name: 'Done', exact: true }).click()
    const card = page.getByRole('article', { name: 'Cloud Movies' })
    await expect(card.getByText('Reauthorization required')).toBeVisible()
    await card.getByRole('button', { name: /Cloud Movies/ }).click()
    await page.getByRole('menuitem', { name: 'Edit storage' }).click()
    await expect(sheet.getByText('Reauthorization required')).toBeVisible()
    await expect(credential).toHaveValue('')
    await credential.fill('sid=renewed')
    await sheet.getByRole('button', { name: 'Save changes' }).click()
    await expect(sheet).toHaveCount(0)
    await page.getByRole('link', { name: 'Routing rules' }).click()
    await page.getByRole('combobox', { name: 'Movies', exact: true }).click()
    await page.getByRole('option', { name: 'Cloud Movies', exact: true }).click()
    await expect(page.getByText('Routing rules saved')).toBeVisible()
    await expect(page.getByText('Cloud Movies › /Airtrove/Movies/...')).toBeVisible()
    const { routing } = await (await request.get(routes)).json()
    expect(`/api/storages/${routing.movie}`).toBe(storage)
    const target = await request.get(storage)
    expect(target.status()).toBe(200)
    expect(await target.json()).toMatchObject({
      kind: 'quark',
      name: 'Cloud Movies',
      prefix: 'Airtrove',
      credentialsConfigured: true,
    })
  } finally {
    expect((await request.put(routes, { data: { routing: original } })).status()).toBe(200)
    expect((await request.delete(storage)).status()).toBe(204)
  }
})
