import { useId, type ReactNode } from 'react'

export function Section({ title, children, className, testId }: { title: string; children: ReactNode; className?: string; testId?: string }) {
  const id = useId()
  return (
    <section className={`insp-section ${className ?? ''}`} aria-labelledby={id} data-testid={testId}>
      <h3 id={id}>{title}</h3>
      {children}
    </section>
  )
}
