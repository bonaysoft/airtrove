import type { Shelf } from '../ports'

export async function forgetMember(deps: Pick<Shelf, 'memberRowsRepo'>, removed: { userId: string }): Promise<void> {
  await deps.memberRowsRepo.deleteMember(removed.userId)
}

export async function moveSongRows(
  deps: Pick<Shelf, 'memberRowsRepo'>,
  merged: { fromItemId: string; toItemId: string },
): Promise<void> {
  await deps.memberRowsRepo.moveItem(merged.fromItemId, merged.toItemId, Date.now())
}
