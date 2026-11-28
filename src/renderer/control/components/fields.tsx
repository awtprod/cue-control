// Small form controls that commit on Enter or blur, revert on Escape, and accept lenient input.

import { useId, useRef, useState, type ReactNode } from 'react'
import { clamp, formatSecondsField, parseTime } from '../model/format'

interface DraftInputProps {
  id?: string
  value: string
  placeholder?: string
  disabled?: boolean
  className?: string
  ariaLabel?: string
  testId?: string
  /** Return false to reject the text (the field reverts and is flagged). */
  onCommit: (text: string) => boolean | void
  inputMode?: 'decimal' | 'text' | 'numeric'
  width?: number
  autoFocus?: boolean
  /** Every keystroke, for callers that react before the value is committed (e.g. enabling a button). */
  onInput?: (text: string) => void
}

/** A text input that edits a draft and commits once (Enter, Tab, blur). Escape reverts. */
export function DraftInput({ id, value, placeholder, disabled, className, ariaLabel, testId, onCommit, inputMode, width, autoFocus, onInput }: DraftInputProps) {
  const [draft, setDraftState] = useState<string | null>(null)
  // The draft also lives in a ref: Enter commits and then blurs, and the blur handler of the same
  // event would still see the old state and commit a second time.
  const draftRef = useRef<string | null>(null)
  const setDraft = (v: string | null) => {
    draftRef.current = v
    setDraftState(v)
  }
  const [invalid, setInvalid] = useState(false)
  const commit = () => {
    const d = draftRef.current
    if (d === null) return
    draftRef.current = null
    const ok = d === value || onCommit(d) !== false
    setInvalid(!ok)
    setDraft(null)
  }
  return (
    <input
      id={id}
      className={`field ${className ?? ''}`}
      value={draft ?? value}
      placeholder={placeholder}
      disabled={disabled}
      aria-label={ariaLabel}
      aria-invalid={invalid || undefined}
      data-testid={testId}
      inputMode={inputMode}
      spellCheck={false}
      style={width ? { width } : undefined}
      autoFocus={autoFocus}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => {
        setInvalid(false)
        setDraft(e.target.value)
        onInput?.(e.target.value)
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          // Enter finishes the field and hands the keyboard back to the show: the next Space is GO.
          commit()
          e.currentTarget.blur()
        } else if (e.key === 'Escape' && !e.shiftKey && draft !== null && draft !== value) {
          // The first Escape cancels the edit; with nothing to cancel it reaches the window (fade all, close dialog).
          e.stopPropagation()
          e.preventDefault()
          setDraft(null)
          setInvalid(false)
        }
      }}
    />
  )
}

interface TimeFieldProps {
  label: ReactNode
  valueMs: number | null
  onCommit: (ms: number | null) => void
  /** When set, an empty field means null and shows this hint. */
  nullText?: string
  mixed?: boolean
  disabled?: boolean
  testId?: string
  hint?: ReactNode
}

/** Seconds field: "1.5", "1500ms", "1:30". */
export function TimeField({ label, valueMs, onCommit, nullText, mixed, disabled, testId, hint }: TimeFieldProps) {
  const id = useId()
  return (
    <div className="labelled">
      <label htmlFor={id}>{label}</label>
      <span className="with-unit">
        <DraftInput
          id={id}
          testId={testId}
          inputMode="decimal"
          disabled={disabled}
          value={mixed ? '' : valueMs === null ? '' : formatSecondsField(valueMs)}
          placeholder={mixed ? 'Mixed' : (nullText ?? '0')}
          onCommit={(text) => {
            if (text.trim() === '') {
              if (nullText !== undefined) {
                onCommit(null)
                return true
              }
              return false
            }
            const ms = parseTime(text)
            if (ms === null) return false
            onCommit(ms)
            return true
          }}
        />
        <span className="unit">s</span>
      </span>
      {hint !== undefined && <span className="hint">{hint}</span>}
    </div>
  )
}

interface NumberFieldProps {
  label: ReactNode
  value: number | null
  min: number
  max: number
  step?: number
  unit?: string
  decimals?: number
  onCommit: (v: number) => void
  mixed?: boolean
  disabled?: boolean
  testId?: string
  width?: number
  className?: string
}

export function NumberField({ label, value, min, max, unit, decimals = 0, onCommit, mixed, disabled, testId, width, className }: NumberFieldProps) {
  const id = useId()
  const shown = value === null || mixed ? '' : String(Number(value.toFixed(decimals)))
  return (
    <div className={`labelled ${className ?? ''}`}>
      <label htmlFor={id}>{label}</label>
      <span className="with-unit">
        <DraftInput
          id={id}
          testId={testId}
          width={width}
          inputMode="decimal"
          disabled={disabled}
          value={shown}
          placeholder={mixed ? 'Mixed' : ''}
          onCommit={(text) => {
            const n = Number(text.trim().replace(',', '.').replace('−', '-').replace(/^\+/, ''))
            if (text.trim() === '' || !Number.isFinite(n)) return false
            onCommit(clamp(n, min, max))
            return true
          }}
        />
        {unit !== undefined && <span className="unit">{unit}</span>}
      </span>
    </div>
  )
}

interface ToggleProps {
  label: ReactNode
  checked: boolean
  onChange: (v: boolean) => void
  disabled?: boolean
  mixed?: boolean
  testId?: string
  hint?: ReactNode
}

export function Toggle({ label, checked, onChange, disabled, mixed, testId, hint }: ToggleProps) {
  const id = useId()
  return (
    <div className="toggle-row">
      <input
        id={id}
        type="checkbox"
        className="switch"
        checked={checked}
        disabled={disabled}
        data-testid={testId}
        ref={(el) => {
          if (el) el.indeterminate = mixed === true
        }}
        onChange={(e) => onChange(e.target.checked)}
      />
      <label htmlFor={id}>
        {label}
        {hint !== undefined && <span className="hint"> {hint}</span>}
      </label>
    </div>
  )
}

interface SelectProps<T extends string> {
  label: ReactNode
  value: T | ''
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean }>
  onChange: (v: T) => void
  disabled?: boolean
  testId?: string
  mixed?: boolean
  className?: string
}

export function Select<T extends string>({ label, value, options, onChange, disabled, testId, mixed, className }: SelectProps<T>) {
  const id = useId()
  return (
    <div className={`labelled ${className ?? ''}`}>
      <label htmlFor={id}>{label}</label>
      <select id={id} className="field" value={mixed ? '' : value} disabled={disabled} data-testid={testId} onChange={(e) => onChange(e.target.value as T)}>
        {(mixed || value === '') && (
          <option value="" disabled>
            {mixed ? 'Mixed' : 'Choose…'}
          </option>
        )}
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  )
}

interface SliderProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  onChange: (v: number) => void
  format: (v: number) => string
  disabled?: boolean
  testId?: string
  className?: string
  /** Hide the readout when a number field next to the slider already shows the value. */
  showValue?: boolean
}

/** A range input with a live readout. Keep `onChange` cheap: it fires on every movement. */
export function Slider({ label, value, min, max, step, onChange, format, disabled, testId, className, showValue = true }: SliderProps) {
  const id = useId()
  return (
    <div className={`slider ${className ?? ''}`}>
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        data-testid={testId}
        aria-valuetext={format(value)}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      {showValue && <output htmlFor={id}>{format(value)}</output>}
    </div>
  )
}
