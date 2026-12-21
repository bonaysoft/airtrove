import type { ShareTransfersRepo } from '../ports'

/** [spec: requests/share-passcode-sealed] */
export async function sealStoredSharePasscodes(deps: {
  shareTransfersRepo?: Pick<ShareTransfersRepo, 'sealUnsealedPasscodes'>
}): Promise<number> {
  return (await deps.shareTransfersRepo?.sealUnsealedPasscodes?.()) ?? 0
}
