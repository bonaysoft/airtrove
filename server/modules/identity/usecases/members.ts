import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { closeLive, defineEvent, type Events, type LiveEventsGateway } from '@server/modules/platform'
import type { MembersRepo } from '../ports'

export const REMOVED_MEMBER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

type MemberDeps = { membersRepo: MembersRepo; liveEvents?: LiveEventsGateway }

export async function countedMembers(deps: MemberDeps): Promise<string[]> {
  return (await deps.membersRepo.list()).map((member) => member.name || member.email)
}

export class MemberSelfChangeError extends ResourceConflictError {}

export async function changeMemberRole(
  deps: MemberDeps,
  actorId: string,
  userId: string,
  role: 'admin' | 'user',
  now: number,
): Promise<void> {
  const member = await deps.membersRepo.get(userId)
  if (!member) throw new ResourceNotFoundError('Member not found.')
  if (role === member.role) return
  if (userId === actorId) throw new MemberSelfChangeError('You cannot change your own role.')
  await deps.membersRepo.setRole(userId, role, now)
}

export const memberRemoved = defineEvent<{ userId: string }>('member.removed')
export const memberPurged = defineEvent<{ userId: string }>('member.purged')

export async function removeMember(
  deps: MemberDeps & { events: Events },
  actorId: string,
  userId: string,
  now: number,
): Promise<void> {
  const member = await deps.membersRepo.get(userId)
  if (!member) throw new ResourceNotFoundError('Member not found.')
  if (userId === actorId) throw new MemberSelfChangeError('You cannot remove yourself.')
  if (member.role === 'admin') throw new MemberSelfChangeError('Make the administrator a member before removing them.')
  if (await deps.membersRepo.remove(userId, now)) {
    await closeLive(deps.liveEvents, { userId })
    await deps.events.publish(memberRemoved({ userId }))
  }
}

export async function purgeRemovedMembers(deps: MemberDeps & { events: Events }, now: number): Promise<number> {
  const purged = await deps.membersRepo.purgeRemoved(now - REMOVED_MEMBER_RETENTION_MS)
  for (const userId of purged) await deps.events.publish(memberPurged({ userId }))
  return purged.length
}
