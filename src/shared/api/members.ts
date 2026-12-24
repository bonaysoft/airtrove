import type { MemberInvitation } from '@shared/types/identity'
import type { WeeklyQuotas } from '@shared/types/requests'
import type { MemberDetail, MemberSummary } from '@shared/types/views'
import { apiRequest, mergePatch } from './client'

export interface MemberPatch {
  autoApprove?: boolean
  weeklyQuotas?: Partial<WeeklyQuotas>
  role?: 'admin' | 'user'
}

export async function listMembers(): Promise<MemberSummary[]> {
  return (await apiRequest<{ items: MemberSummary[] }>('/api/members', 'Failed to load the members.')).items
}

export function getMember(userId: string): Promise<MemberDetail> {
  return apiRequest(`/api/members/${encodeURIComponent(userId)}`, 'Failed to load the member.')
}

export function updateMember(userId: string, patch: MemberPatch): Promise<MemberDetail> {
  return apiRequest(`/api/members/${encodeURIComponent(userId)}`, 'Failed to change the member.', mergePatch(patch))
}

export function removeMember(userId: string): Promise<void> {
  return apiRequest(`/api/members/${encodeURIComponent(userId)}`, 'Failed to remove the member.', {
    method: 'DELETE',
  })
}

export function inviteMember(input: { name: string; email: string }): Promise<MemberInvitation> {
  return apiRequest('/api/invitations', 'Failed to send the invitation.', {
    method: 'POST',
    body: JSON.stringify(input),
  })
}

export function cancelInvitation(invitationId: string): Promise<void> {
  return apiRequest(`/api/invitations/${encodeURIComponent(invitationId)}`, 'Failed to cancel the invitation.', {
    method: 'DELETE',
  })
}
