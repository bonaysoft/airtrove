import { useAuth } from '@/app/providers/auth'
import { cn } from '@/shared/lib/utils'
import { Avatar, AvatarFallback } from '@/shared/ui/avatar'

export function UserAvatar({ className }: { className?: string }) {
  const { user } = useAuth()
  const initials =
    user.name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('')
      .slice(0, 2) ||
    user.email?.[0]?.toUpperCase() ||
    'U'
  return (
    <Avatar className={cn('rounded-full', className)}>
      <AvatarFallback className="rounded-full bg-glass-hover font-bold text-[length:inherit] text-ink">
        {initials}
      </AvatarFallback>
    </Avatar>
  )
}
