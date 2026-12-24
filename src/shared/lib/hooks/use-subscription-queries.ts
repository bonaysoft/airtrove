import type { Subscription, SubscriptionInput, SubscriptionSubject } from '@shared/types/subscriptions'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import {
  changeSubscription,
  followSubject,
  getSubscription,
  listSubscriptions,
  markSubscriptionSeen,
  nextPage,
  pagedItems,
  unfollowSubject,
} from '@/shared/api'
import { queryKeys } from '@/shared/lib/query-keys'

export function useSubscriptions(subject: SubscriptionSubject, enabled = true) {
  return useInfiniteQuery({
    queryKey: queryKeys.subscriptions(subject),
    queryFn: ({ pageParam }) => listSubscriptions(subject, pageParam),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    select: pagedItems,
    enabled,
  })
}

export function useSubscriptionOf(subjectKey: string | null, enabled = true): Subscription | null | undefined {
  const follow = useQuery({
    queryKey: queryKeys.subscription(subjectKey ?? ''),
    queryFn: () => getSubscription(subjectKey ?? ''),
    enabled: enabled && subjectKey !== null,
  })
  return follow.data
}

function useSubscriptionMutation<T, R>(mutationFn: (input: T) => Promise<R>) {
  const client = useQueryClient()
  return useMutation({
    mutationFn,
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['subscriptions'] }),
        client.invalidateQueries({ queryKey: ['music', 'drive', 'page'] }),
        client.invalidateQueries({ queryKey: queryKeys.requests.root }),
        client.invalidateQueries({ queryKey: queryKeys.availability.root }),
      ]),
  })
}

export function useFollow() {
  return useSubscriptionMutation((input: { subjectKey: string } & SubscriptionInput) => {
    const { subjectKey, ...settings } = input
    return followSubject(subjectKey, settings)
  })
}

export function useChangeFollow() {
  return useSubscriptionMutation((input: { subjectKey: string } & SubscriptionInput) => {
    const { subjectKey, ...settings } = input
    return changeSubscription(subjectKey, settings)
  })
}

export function useUnfollow() {
  return useSubscriptionMutation((subjectKey: string) => unfollowSubject(subjectKey))
}

export function useMarkFollowSeen(follow: Pick<Subscription, 'subjectKey' | 'newCount'> | null | undefined) {
  const client = useQueryClient()
  const { mutate } = useMutation({
    mutationFn: markSubscriptionSeen,
    onSuccess: () => client.invalidateQueries({ queryKey: ['subscriptions'] }),
  })
  const subjectKey = follow && follow.newCount > 0 ? follow.subjectKey : null
  useEffect(() => {
    if (subjectKey) mutate(subjectKey)
  }, [subjectKey, mutate])
}
