import { expect, test } from './support/test'

test('connects a drive in storage settings and chooses it as the movie destination [spec: cloud-drives/setup]', async ({
  page,
  request,
}) => {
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
  const credential = sheet.getByLabel('Cookie', { exact: true })
  await expect(credential).toHaveAttribute('type', 'password')
  await sheet.getByRole('button', { name: 'Continue' }).click()
  await expect(sheet.getByText('This field is required')).toBeVisible()
  await credential.fill('expired-session')
  await sheet.getByRole('button', { name: 'Continue' }).click()
  await sheet.getByPlaceholder('夸克网盘').fill('Cloud Movies')
  const health = page.waitForResponse(
    (response) => response.url().endsWith('/health') && response.url().includes('/storages/'),
  )
  await sheet.getByRole('button', { name: 'Finish & connect' }).click()
  expect(await (await health).json()).toMatchObject({ status: 'offline' })
  await sheet.getByRole('button', { name: 'Done', exact: true }).click()
  const card = page.getByRole('article', { name: 'Cloud Movies' })
  await card.getByRole('button', { name: /Cloud Movies/ }).click()
  await page.getByRole('menuitem', { name: 'Edit storage' }).click()
  await expect(credential).toHaveValue('')
  await credential.fill('sid=renewed')
  await sheet.getByRole('button', { name: 'Save changes' }).click()
  await expect(sheet).toHaveCount(0)
  await page.getByRole('link', { name: 'Routing rules' }).click()
  await page.getByRole('combobox', { name: 'Movies', exact: true }).click()
  await page.getByRole('option', { name: 'Cloud Movies', exact: true }).click()
  await expect(page.getByText('Routing rules saved')).toBeVisible()
  await expect(page.getByText('Cloud Movies › /Airtrove/Movies/...')).toBeVisible()
  const routing = await (await request.get('/api/storages/routing')).json()
  const target = await request.get(`/api/storages/${routing.routing.movie}`)
  expect(target.status()).toBe(200)
  expect(await target.json()).toMatchObject({
    kind: 'quark',
    name: 'Cloud Movies',
    prefix: 'Airtrove',
    credentialsConfigured: true,
  })
})
