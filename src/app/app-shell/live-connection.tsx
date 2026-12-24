import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { connectLive } from '@/shared/lib/live'

export function LiveConnection({ userId }: { userId: string }) {
  const queryClient = useQueryClient()
  // biome-ignore lint/correctness/useExhaustiveDependencies: the connection belongs to the member signed in.
  useEffect(() => connectLive(queryClient), [queryClient, userId])
  return null
}
