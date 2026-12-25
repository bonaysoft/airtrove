import { QueryClientProvider } from '@tanstack/react-query'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'
import relativeTime from 'dayjs/plugin/relativeTime'
import { RouterProvider } from 'react-router'
import { Toaster } from 'sonner'
import { router } from '@/app/router'
import { queryClient } from '@/shared/lib/query-client'
import { TooltipProvider } from '@/shared/ui/tooltip'

dayjs.extend(relativeTime)

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <RouterProvider router={router} />
        <Toaster
          richColors
          offset={{ bottom: 'calc(24px + var(--tab-bar))' }}
          mobileOffset={{ bottom: 'calc(16px + var(--tab-bar))' }}
        />
      </TooltipProvider>
    </QueryClientProvider>
  )
}
