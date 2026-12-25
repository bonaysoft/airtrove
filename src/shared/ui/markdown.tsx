import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'

const components: Components = {
  h1: 'h3',
  h2: 'h3',
  h3: 'h4',
  h4: 'h5',
  a: ({ node, ...props }) => <a {...props} target="_blank" rel="noreferrer" />,
}

export default function Markdown({ children }: { children: string }) {
  return (
    <div className="space-y-3 break-words text-[13.5px] text-ink-2 leading-relaxed [&_a:hover]:text-ink [&_a]:underline [&_a]:underline-offset-2 [&_code]:rounded [&_code]:bg-glass-hover [&_code]:px-1 [&_code]:font-mono [&_code]:text-[12px] [&_h3]:font-bold [&_h3]:text-[16px] [&_h3]:text-ink [&_h4]:pt-2 [&_h4]:font-semibold [&_h4]:text-[14px] [&_h4]:text-ink [&_h5]:font-semibold [&_h5]:text-ink [&_li]:pl-1 [&_ol]:list-decimal [&_ol]:space-y-1.5 [&_ol]:pl-5 [&_pre]:overflow-x-auto [&_strong]:font-semibold [&_strong]:text-ink [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {children}
      </ReactMarkdown>
    </div>
  )
}
