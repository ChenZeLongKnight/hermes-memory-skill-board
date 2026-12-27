/**
 * Memory & Skill Board — Hermes desktop plugin.
 *
 * One page for the two stores the agent writes for itself: review staged
 * writes with git-style diffs, approve (check) or reject (cross) per record
 * and per operation, edit memory entries and skill files directly, and
 * browse or restore change history. Talks to its own profile-scoped backend
 * (dashboard/plugin_api.py) through ctx.rest; every write replays the core's
 * own apply path, so the board and the slash commands cannot drift.
 *
 * Plain ESM, loaded uncompiled — UI is jsx() calls, not JSX syntax.
 */

import {
  host, useValue, cn, icons,
  Button, Badge, Checkbox, ConfirmDialog, Dialog, DialogContent, DialogDescription,
  DialogFooter, DialogHeader, DialogTitle, EmptyState, ErrorState, Input, Loader,
  SearchField, SegmentedControl, Select, SelectContent, SelectItem, SelectTrigger,
  SelectValue, Separator, Switch, Tabs, TabsList, TabsTrigger, Textarea, Tip,
  usePluginI18n, useQuery, queryClient, relativeTime, fmtDateTime, profileColor,
  ROUTES_AREA, SIDEBAR_NAV_AREA, PALETTE_AREA,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useState, useMemo, useCallback, Fragment } from 'react'

const ID = 'memory-skill-board'
const ROUTE = '/memory-skill-board'

let CTX = null

// ------------------------------------------------------------------ helpers

function rest(path, opts) {
  if (!CTX) return Promise.reject(new Error('plugin disposed'))
  return CTX.rest(path, opts)
}

function invalidateAll() {
  queryClient.invalidateQueries({ queryKey: [ID] })
}

function errText(e) {
  if (!e) return 'unknown error'
  if (typeof e === 'string') return e
  return e.message || e.detail || e.error || String(e)
}

function isBackendOff(e) {
  const s = errText(e)
  return /404|not found|not enabled/i.test(s)
}

function notifyOk(message) { host.notify({ kind: 'success', message }) }
function notifyErr(message) { host.notify({ kind: 'error', message }) }
function notifyWarn(message) { host.notify({ kind: 'warning', message }) }

function useBoardQuery(profile, key, path, opts) {
  return useQuery({
    queryKey: [ID, profile, ...key],
    queryFn: () => rest(path),
    staleTime: 0,
    retry: 1,
    ...(opts || {}),
  })
}

function useConfirm() {
  const [state, setState] = useState(null)
  const ask = useCallback(opts => setState(opts), [])
  const node = state
    ? jsx(ConfirmDialog, {
        open: true,
        // SDK ConfirmDialog dismisses via onClose (cancel button, Esc, backdrop);
        // it has no onOpenChange prop. Guard on identity so a stale done-timer
        // from a replaced ask (chained force-restore) cannot close the new one.
        onClose: () => setState(cur => (cur === state ? null : cur)),
        title: state.title,
        description: state.description,
        confirmLabel: state.confirmLabel,
        cancelLabel: state.cancelLabel,
        destructive: !!state.destructive,
        onConfirm: async () => {
          const s = state
          await s.onConfirm()
          // Close only if this dialog was not replaced by a follow-up ask
          // (e.g. the force-restore confirmation chained from changed_since).
          setState(cur => (cur === s ? null : cur))
        },
      })
    : null
  return [ask, node]
}

async function decide(decisions) {
  const res = await rest('/pending/decide', { method: 'POST', body: { decisions } })
  invalidateAll()
  return res
}

function summarizeResults(res, t) {
  const results = (res && res.results) || []
  const ok = results.filter(r => r.ok)
  const failed = results.filter(r => !r.ok)
  const approved = ok.filter(r => r.decision !== 'reject').length
  const rejected = ok.filter(r => r.decision === 'reject').length
  if (approved) notifyOk(t('approvedToast', approved))
  if (rejected) notifyOk(t('rejectedToast', rejected))
  const overwrites = []
  for (const r of ok) {
    for (const text of r.replaced || []) overwrites.push(text)
    for (const text of r.removed || []) overwrites.push(text)
  }
  if (overwrites.length) {
    notifyWarn(t('overwroteHint') + '\n' + overwrites.join('\n').slice(0, 600))
  }
}

// ------------------------------------------------------------------ diff view

const DIFF_LINE = 'block min-w-max whitespace-pre border-l-2 px-2.5 py-px'

function DiffView({ text }) {
  const lines = useMemo(() => String(text || '').split('\n'), [text])
  if (!text) return jsx('div', { className: 'px-2.5 py-1 text-xs text-muted-foreground', children: '(empty)' })
  return jsx('div', {
    className: 'overflow-auto rounded-[4px] bg-(--ui-bg-quaternary)/40 font-mono text-[0.72rem] leading-5',
    children: lines.map((line, i) => {
      let cls = 'border-transparent text-(--ui-text-secondary)'
      if (line.startsWith('+++') || line.startsWith('---')) cls = 'border-transparent font-semibold text-(--ui-text-primary)'
      else if (line.startsWith('@@')) cls = 'border-transparent text-(--ui-accent)'
      else if (line.startsWith('+')) cls = 'border-(--ui-diff-add-border) bg-(--ui-diff-add-background) text-(--ui-diff-add-foreground)'
      else if (line.startsWith('-')) cls = 'border-(--ui-diff-remove-border) bg-(--ui-diff-remove-background) text-(--ui-diff-remove-foreground)'
      return jsx('span', { className: cn(DIFF_LINE, cls), children: line || ' ' }, i)
    }),
  })
}

function TintBlock({ kind, label, text }) {
  const cls = kind === 'add'
    ? 'border-(--ui-diff-add-border) bg-(--ui-diff-add-background)'
    : 'border-(--ui-diff-remove-border) bg-(--ui-diff-remove-background)'
  return jsxs('div', {
    className: cn('rounded-[4px] border-l-2 px-2.5 py-1.5', cls),
    children: [
      jsx('div', { className: 'mb-0.5 text-[0.65rem] font-medium text-(--ui-text-tertiary)', children: label }),
      jsx('div', { className: 'whitespace-pre-wrap break-words font-mono text-[0.72rem] leading-5 text-(--ui-text-primary)', children: text }),
    ],
  })
}

// ------------------------------------------------------------------ mini markdown

function inlineMd(text, keyBase) {
  const parts = []
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g
  let last = 0, m, k = 0
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(text.slice(last, m.index))
    const tok = m[0]
    if (tok.startsWith('**')) parts.push(jsx('strong', { className: 'font-semibold text-(--ui-text-primary)', children: tok.slice(2, -2) }, keyBase + '-' + k))
    else parts.push(jsx('code', { className: 'rounded-[2px] bg-(--ui-bg-quaternary) px-1 font-mono text-[0.85em]', children: tok.slice(1, -1) }, keyBase + '-' + k))
    last = m.index + tok.length
    k++
  }
  if (last < text.length) parts.push(text.slice(last))
  return parts
}

function MarkdownView({ text }) {
  const nodes = useMemo(() => {
    const out = []
    const lines = String(text || '').split('\n')
    let i = 0, key = 0
    while (i < lines.length) {
      const line = lines[i]
      if (line.startsWith('```')) {
        const buf = []
        i++
        while (i < lines.length && !lines[i].startsWith('```')) { buf.push(lines[i]); i++ }
        i++
        out.push(jsx('pre', { className: 'my-1.5 overflow-auto rounded-[4px] bg-(--ui-bg-quaternary) p-2.5 font-mono text-[0.72rem] leading-5', children: buf.join('\n') }, key++))
        continue
      }
      const h = /^(#{1,4})\s+(.*)$/.exec(line)
      if (h) {
        const size = h[1].length === 1 ? 'text-base font-semibold' : h[1].length === 2 ? 'text-sm font-semibold' : 'text-xs font-semibold'
        out.push(jsx('div', { className: cn('mt-3 mb-1 text-(--ui-text-primary)', size), children: inlineMd(h[2], 'h' + key) }, key++))
        i++
        continue
      }
      if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
        const items = []
        while (i < lines.length && (/^\s*[-*]\s+/.test(lines[i]) || /^\s*\d+\.\s+/.test(lines[i]))) {
          items.push(jsx('li', { className: 'ml-4 list-disc text-xs leading-5 text-(--ui-text-secondary)', children: inlineMd(lines[i].replace(/^\s*(?:[-*]|\d+\.)\s+/, ''), 'li' + key + '-' + items.length) }, items.length))
          i++
        }
        out.push(jsx('ul', { className: 'my-1', children: items }, key++))
        continue
      }
      if (line.trim() === '') { i++; continue }
      const buf = [line]
      i++
      while (i < lines.length && lines[i].trim() !== '' && !/^(#{1,4}\s|```|\s*[-*]\s|\s*\d+\.\s)/.test(lines[i])) { buf.push(lines[i]); i++ }
      out.push(jsx('p', { className: 'my-1 text-xs leading-5 text-(--ui-text-secondary)', children: inlineMd(buf.join(' '), 'p' + key) }, key++))
    }
    return out
  }, [text])
  return jsx('div', { className: 'px-1', children: nodes })
}

// ------------------------------------------------------------------ pending tab

function OpView({ op, total, subsystem, recId, checked, onToggle, t }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [editErr, setEditErr] = useState('')
  const [saving, setSaving] = useState(false)
  const startEdit = useCallback(() => {
    setDraft(op.edit_value || '')
    setEditErr('')
    setEditing(true)
  }, [op.edit_value])
  const saveEdit = useCallback(async () => {
    setSaving(true)
    setEditErr('')
    try {
      const res = await rest('/pending/edit', {
        method: 'POST',
        body: { id: recId, subsystem, index: op.index, content: draft },
      })
      if (res && res.ok) {
        setEditing(false)
        invalidateAll()
        notifyOk(t('opEdited'))
      } else {
        setEditErr(errText(res && res.error))
      }
    } catch (e) {
      setEditErr(errText(e))
    } finally {
      setSaving(false)
    }
  }, [recId, subsystem, op.index, draft, t])
  const actionKey = 'op_' + op.action
  const actionLabel = t(actionKey) === actionKey ? op.action : t(actionKey)
  const head = jsxs('div', {
    className: 'flex min-w-0 items-center gap-2',
    children: [
      jsx(Checkbox, { checked, onCheckedChange: () => onToggle(op.index), 'aria-label': t('opLabel', op.index + 1, total) }),
      jsxs('span', { className: 'shrink-0 font-mono text-[0.65rem] text-(--ui-text-tertiary)', children: t('opLabel', op.index + 1, total) }),
      jsx(Badge, { variant: op.destructive ? 'destructive' : 'muted', size: 'xs', children: actionLabel }),
      jsx('span', { className: 'truncate text-xs text-(--ui-text-secondary)', children: op.gist || op.name || op.target || '' }),
      op.depends_on !== undefined
        ? jsx(Badge, { variant: 'warn', size: 'xs', children: t('dependsOn', op.depends_on + 1) })
        : null,
      op.unpinned ? jsx(Badge, { variant: 'destructive', size: 'xs', children: t('unpinnedBadge') }) : null,
      op.drift === 'changed' ? jsx(Badge, { variant: 'warn', size: 'xs', children: t('driftChanged') }) : null,
      op.drift === 'gone' ? jsx(Badge, { variant: 'destructive', size: 'xs', children: t('driftGone') }) : null,
      op.editable && !editing
        ? jsx(Tip, {
            label: t('editOp'),
            children: jsx(Button, {
              variant: 'ghost', size: 'icon-xs', onClick: startEdit,
              'aria-label': t('editOp'),
              children: jsx(icons.Pencil, { className: 'size-3.5' }),
            }),
          })
        : null,
    ],
  })
  let body = null
  if (editing) {
    body = jsxs('div', {
      className: 'flex flex-col gap-1.5',
      children: [
        jsx(Textarea, {
          value: draft,
          rows: 12,
          autoFocus: true,
          onChange: e => setDraft(e.target.value),
          className: 'font-mono text-[0.7rem] leading-4',
          'aria-label': t('editOp'),
        }),
        editErr
          ? jsx('div', { className: 'whitespace-pre-wrap text-[0.68rem] leading-4 text-(--ui-diff-remove-foreground)', children: editErr })
          : null,
        jsxs('div', {
          className: 'flex flex-wrap items-center gap-1.5',
          children: [
            jsx(Button, { size: 'xs', disabled: saving, onClick: saveEdit, children: t('saveOp') }),
            jsx(Button, { size: 'xs', variant: 'ghost', disabled: saving, onClick: () => setEditing(false), children: t('cancelEdit') }),
            jsx('span', { className: 'text-[0.65rem] text-(--ui-text-quaternary)', children: t('editPendingHint') }),
          ],
        }),
      ],
    })
  } else if (subsystem === 'skills') {
    body = jsx(DiffView, { text: op.diff })
  } else if (op.action === 'add') {
    body = jsx(TintBlock, { kind: 'add', label: t('entryAfter'), text: op.content || '' })
  } else if (op.action === 'remove') {
    body = jsx(TintBlock, { kind: 'remove', label: t('entryBefore'), text: op.matched_entry || op.old_text || '' })
  } else {
    body = jsxs('div', {
      className: 'flex flex-col gap-1',
      children: [
        jsx(TintBlock, { kind: 'remove', label: t('entryBefore'), text: op.matched_entry || op.old_text || '' }),
        jsx(TintBlock, { kind: 'add', label: t('entryAfter'), text: op.entry_after || op.content || '' }),
      ],
    })
  }
  const driftBlock = subsystem === 'memory' && op.drift === 'changed'
    ? jsx(TintBlock, { kind: 'add', label: t('currentEntry'), text: op.suggest || '' })
    : null
  return jsxs('div', {
    className: cn('flex flex-col gap-1.5 rounded-[4px] p-2', !checked && 'opacity-45'),
    children: [head, driftBlock, body],
  })
}

function RecordRow({ rec, onApprove, onReject, onRebase, busy, t }) {
  const [open, setOpen] = useState(false)
  const [selected, setSelected] = useState(null) // null = all ops
  const allIdx = useMemo(() => rec.ops.map(o => o.index), [rec])
  const effective = selected === null ? allIdx : selected
  const partial = selected !== null && selected.length < rec.ops.length
  const toggleOp = useCallback(idx => {
    setSelected(prev => {
      const cur = prev === null ? allIdx : prev
      return cur.includes(idx) ? cur.filter(i => i !== idx) : [...cur, idx].sort((a, b) => a - b)
    })
  }, [allIdx])
  const originAuto = rec.origin === 'background_review'
  return jsxs('div', {
    className: 'group flex flex-col gap-1.5 px-4 py-2.5 transition-colors hover:bg-(--chrome-action-hover)/50',
    children: [
      jsxs('div', {
        className: 'flex items-start gap-2',
        children: [
          jsx('button', {
            type: 'button',
            className: 'mt-0.5 shrink-0 rounded-[3px] p-0.5 text-(--ui-text-tertiary) hover:text-(--ui-text-primary)',
            onClick: () => setOpen(o => !o),
            'aria-label': t('expand'),
            children: jsx(icons.ChevronRight, { className: cn('size-3.5 transition-transform duration-150', open && 'rotate-90') }),
          }),
          jsxs('div', {
            className: 'flex min-w-0 flex-1 flex-col gap-1',
            children: [
              jsxs('div', {
                className: 'flex flex-wrap items-center gap-1.5',
                children: [
                  jsx(Badge, { variant: rec.subsystem === 'memory' ? 'default' : 'muted', size: 'xs', children: rec.subsystem === 'memory' ? t('filterMemory') : t('filterSkills') }),
                  jsx(Badge, { variant: originAuto ? 'warn' : 'outline', size: 'xs', children: originAuto ? t('originAuto') : t('originForeground') }),
                  rec.destructive ? jsx(Badge, { variant: 'destructive', size: 'xs', children: t('destructiveBadge') }) : null,
                  rec.unpinned ? jsx(Badge, { variant: 'destructive', size: 'xs', children: t('unpinnedBadge') }) : null,
                  rec.edited_at ? jsx(Badge, { variant: 'outline', size: 'xs', children: t('editedBadge') }) : null,
                  rec.drifted ? jsx(Badge, { variant: 'warn', size: 'xs', children: t('driftBadge') }) : null,
                  rec.over_budget ? jsx(Badge, { variant: 'warn', size: 'xs', children: t('budgetBadge') }) : null,
                  jsx('span', { className: 'font-mono text-[0.65rem] text-(--ui-text-quaternary)', children: rec.id }),
                  jsx('span', { className: 'text-[0.65rem] text-(--ui-text-quaternary)', children: relativeTime(rec.created_at * 1000) }),
                ],
              }),
              jsx('div', { className: 'break-words text-xs leading-5 text-(--ui-text-primary)', children: rec.summary || t('opsCount', rec.op_count) }),
            ],
          }),
          jsxs('div', {
            className: 'flex shrink-0 items-center gap-1',
            children: [
              rec.drifted
                ? jsx(Tip, {
                    label: t('rebase'),
                    children: jsx(Button, {
                      variant: 'ghost', size: 'icon-xs', disabled: busy,
                      onClick: () => onRebase(rec),
                      'aria-label': t('rebase'),
                      children: jsx(icons.RefreshCw, { className: 'size-3.5' }),
                    }),
                  })
                : null,
              jsx(Tip, {
                label: t('approve'),
                children: jsx(Button, {
                  variant: 'ghost', size: 'icon-xs', disabled: busy || effective.length === 0,
                  className: 'text-(--ui-diff-add-foreground) hover:bg-(--ui-diff-add-background)',
                  onClick: () => onApprove(rec, selected),
                  'aria-label': t('approve'),
                  children: jsx(icons.Check, { className: 'size-4' }),
                }),
              }),
              jsx(Tip, {
                label: t('reject'),
                children: jsx(Button, {
                  variant: 'ghost', size: 'icon-xs', disabled: busy,
                  className: 'text-(--ui-diff-remove-foreground) hover:bg-(--ui-diff-remove-background)',
                  onClick: () => onReject(rec),
                  'aria-label': t('reject'),
                  children: jsx(icons.X, { className: 'size-4' }),
                }),
              }),
            ],
          }),
        ],
      }),
      open
        ? jsxs('div', {
            className: 'ml-6 flex flex-col gap-1 border-l border-(--ui-stroke-secondary)/50 pl-3',
            children: [
              jsx('div', { className: 'text-[0.65rem] text-(--ui-text-tertiary)', children: t('selectOpsHint') }),
              ...rec.ops.map(op => jsx(OpView, {
                op, total: rec.op_count, subsystem: rec.subsystem, recId: rec.id,
                checked: effective.includes(op.index), onToggle: toggleOp, t,
              }, op.index)),
            ],
          })
        : null,
    ],
  })
}

function PendingTab({ profile, t }) {
  const [filter, setFilter] = useState('all')
  const [busy, setBusy] = useState(false)
  const [ask, confirmNode] = useConfirm()
  const [results, setResults] = useState(null)
  const query = useBoardQuery(profile, ['pending', filter], '/pending?subsystem=' + filter, { refetchInterval: 10000 })
  const records = (query.data && query.data.records) || []

  const runDecide = useCallback(async decisions => {
    setBusy(true)
    try {
      const res = await decide(decisions)
      summarizeResults(res, t)
      const failed = ((res && res.results) || []).filter(r => !r.ok)
      if (failed.length) setResults(res.results)
    } catch (e) {
      notifyErr(errText(e))
    } finally {
      setBusy(false)
    }
  }, [t])

  const onRebase = useCallback(rec => {
    ask({
      title: t('rebaseTitle'),
      confirmLabel: t('rebaseConfirm'),
      description: jsxs('div', {
        className: 'flex flex-col gap-1.5',
        children: [
          jsx('div', { children: rec.summary }),
          jsx('div', { className: 'text-(--ui-text-tertiary)', children: t('rebaseBody') }),
        ],
      }),
      onConfirm: async () => {
        try {
          const res = await rest('/pending/rebase', { method: 'POST', body: { id: rec.id, subsystem: rec.subsystem } })
          invalidateAll()
          if (res && res.ok) notifyOk(t('rebaseOk', (res.rebased || []).length, (res.dropped || []).length))
          else notifyErr(errText(res && res.error))
        } catch (e) {
          notifyErr(errText(e))
        }
      },
    })
  }, [ask, t])

  const onApprove = useCallback((rec, selected) => {
    const ops = selected === null ? null : selected
    const partial = ops !== null && ops.length < rec.ops.length
    const run = () => runDecide([{ id: rec.id, subsystem: rec.subsystem, decision: 'approve', ops }])
    if (rec.destructive || partial || rec.unpinned) {
      ask({
        title: t('confirmApproveTitle'),
        destructive: rec.destructive,
        confirmLabel: t('approve'),
        description: jsxs('div', {
          className: 'flex flex-col gap-1.5',
          children: [
            jsx('div', { children: rec.summary }),
            partial ? jsx('div', { className: 'text-(--ui-diff-remove-foreground)', children: t('partialWarn', ops.length, rec.op_count) }) : null,
            rec.destructive ? jsx('div', { className: 'text-(--ui-text-tertiary)', children: t('destructiveHint') }) : null,
            rec.unpinned ? jsx('div', { className: 'text-(--ui-diff-remove-foreground)', children: t('unpinnedHint') }) : null,
          ],
        }),
        onConfirm: run,
      })
    } else {
      run()
    }
  }, [ask, runDecide, t])

  const onReject = useCallback(rec => {
    ask({
      title: t('confirmRejectTitle'),
      description: rec.summary || rec.id,
      confirmLabel: t('reject'),
      destructive: true,
      onConfirm: () => runDecide([{ id: rec.id, subsystem: rec.subsystem, decision: 'reject' }]),
    })
  }, [ask, runDecide, t])

  const bulk = useCallback(kind => {
    if (!records.length) return
    const destructiveCount = records.filter(r => r.destructive).length
    ask({
      title: kind === 'approve' ? t('confirmBulkApprove', records.length, destructiveCount) : t('confirmBulkReject', records.length),
      destructive: true,
      confirmLabel: kind === 'approve' ? t('approveAll') : t('rejectAll'),
      description: t('bulkDesc'),
      onConfirm: () => runDecide(records.map(r => ({ id: r.id, subsystem: r.subsystem, decision: kind }))),
    })
  }, [records, ask, runDecide, t])

  if (query.isLoading) return jsx('div', { className: 'flex justify-center p-8', children: jsx(Loader, {}) })
  if (query.isError) {
    return jsx(ErrorState, {
      title: isBackendOff(query.error) ? t('backendOff') : t('loadFailed'),
      description: isBackendOff(query.error) ? t('backendOffHint') : errText(query.error),
      children: jsx(Button, { variant: 'secondary', onClick: () => query.refetch(), children: t('refresh') }),
    })
  }
  return jsxs('div', {
    className: 'flex min-h-0 flex-1 flex-col',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center gap-2 px-4 py-2.5',
        children: [
          jsx(SegmentedControl, {
            sizing: 'content',
            value: filter,
            onChange: setFilter,
            options: [
              { id: 'all', label: t('filterAll') },
              { id: 'memory', label: t('filterMemory') },
              { id: 'skills', label: t('filterSkills') },
            ],
          }),
          jsx('div', { className: 'flex-1' }),
          jsx(Button, { variant: 'default', size: 'xs', disabled: busy || !records.length, onClick: () => bulk('approve'), children: t('approveAll') }),
          jsx(Button, { variant: 'destructiveOutline', size: 'xs', disabled: busy || !records.length, onClick: () => bulk('reject'), children: t('rejectAll') }),
          jsx(Button, { variant: 'ghost', size: 'icon-xs', onClick: () => query.refetch(), 'aria-label': t('refresh'), children: jsx(icons.RefreshCw, { className: 'size-3.5' }) }),
        ],
      }),
      jsx(Separator, {}),
      records.length === 0
        ? jsx('div', { className: 'flex flex-1 items-center justify-center p-6', children: jsx(EmptyState, { title: t('pendingEmpty'), description: t('pendingEmptyHint') }) })
        : jsx('div', {
            className: 'min-h-0 flex-1 divide-y divide-(--ui-stroke-secondary)/40 overflow-auto',
            children: records.map(rec => jsx(RecordRow, { rec, onApprove, onReject, onRebase, busy, t }, rec.id)),
          }),
      results
        ? jsx(Dialog, {
            open: true,
            onOpenChange: o => { if (!o) setResults(null) },
            children: jsxs(DialogContent, {
              className: 'max-w-lg',
              children: [
                jsxs(DialogHeader, {
                  children: [
                    jsx(DialogTitle, { children: t('resultsTitle') }),
                    jsx(DialogDescription, { children: t('resultsHint') }),
                  ],
                }),
                jsx('div', {
                  className: 'flex max-h-80 flex-col gap-1.5 overflow-auto',
                  children: results.map(r => jsxs('div', {
                    className: 'flex items-start gap-2 rounded-[4px] bg-(--ui-bg-quaternary)/40 p-2',
                    children: [
                      jsx(r.ok ? icons.Check : icons.X, {
                        className: cn('mt-0.5 size-3.5 shrink-0', r.ok ? 'text-(--ui-diff-add-foreground)' : 'text-(--ui-diff-remove-foreground)'),
                      }),
                      jsxs('div', {
                        className: 'flex min-w-0 flex-1 flex-col gap-0.5',
                        children: [
                          jsxs('div', {
                            className: 'flex items-center gap-1.5',
                            children: [
                              jsx('span', { className: 'font-mono text-[0.65rem] text-(--ui-text-tertiary)', children: r.id }),
                              jsx(Badge, { variant: r.ok ? 'default' : 'destructive', size: 'xs', children: r.decision === 'reject' ? t('reject') : t('approve') }),
                            ],
                          }),
                          r.ok ? null : jsx('div', {
                            className: 'whitespace-pre-wrap break-words text-[0.68rem] leading-4 text-(--ui-diff-remove-foreground)',
                            children: errText(r.error),
                          }),
                        ],
                      }),
                    ],
                  }, r.id)),
                }),
                jsx(DialogFooter, {
                  children: jsx(Button, { variant: 'secondary', onClick: () => setResults(null), children: t('close') }),
                }),
              ],
            }),
          })
        : null,
      confirmNode,
    ],
  })
}

// ------------------------------------------------------------------ memory tab

function Gauge({ chars, limit, t }) {
  const pct = limit > 0 ? Math.min(100, Math.round((chars / limit) * 100)) : 0
  const over = chars > limit
  const near = !over && pct >= 90
  return jsxs('div', {
    className: 'flex items-center gap-2',
    children: [
      jsx('div', {
        className: 'h-1.5 w-28 overflow-hidden rounded-full bg-(--ui-bg-quaternary)',
        children: jsx('div', {
          className: cn('h-full rounded-full', over ? 'bg-destructive' : near ? 'bg-(--ui-warm)' : 'bg-primary'),
          style: { width: pct + '%' },
        }),
      }),
      jsx('span', { className: cn('font-mono text-[0.65rem]', over ? 'text-destructive' : 'text-(--ui-text-tertiary)'), children: t('chars', chars, limit) }),
      over ? jsx(Badge, { variant: 'destructive', size: 'xs', children: t('overLimit') }) : null,
    ],
  })
}

function MemorySection({ target, state, t }) {
  const [editing, setEditing] = useState(null) // {index|null, text}
  const [busy, setBusy] = useState(false)
  const [ask, confirmNode] = useConfirm()
  const entries = (state && state.entries) || []

  const save = useCallback(async () => {
    if (!editing || !state) return
    setBusy(true)
    try {
      const body = editing.index === null
        ? { target, base_sha: state.sha, action: 'add', content: editing.text }
        : { target, base_sha: state.sha, action: 'replace', content: editing.text, entry_index: editing.index }
      const res = await rest('/memory/edit', { method: 'POST', body })
      if (!res.ok) {
        if (res.error === 'changed_on_disk') { notifyWarn(t('changedOnDisk')); invalidateAll() }
        else notifyErr(res.error || t('saveFailed'))
        return
      }
      notifyOk(t('savedToast'))
      setEditing(null)
      invalidateAll()
    } catch (e) {
      notifyErr(errText(e))
    } finally {
      setBusy(false)
    }
  }, [editing, state, target, t])

  const removeEntry = useCallback(index => {
    ask({
      title: t('confirmDeleteEntry'),
      description: jsx('div', { className: 'max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[0.7rem]', children: entries[index] }),
      confirmLabel: t('delete'),
      destructive: true,
      onConfirm: async () => {
        const res = await rest('/memory/edit', { method: 'POST', body: { target, base_sha: state.sha, action: 'remove', entry_index: index } })
        if (!res.ok) {
          if (res.error === 'changed_on_disk') { notifyWarn(t('changedOnDisk')); invalidateAll() }
          else notifyErr(res.error || t('saveFailed'))
          return
        }
        notifyOk(t('savedToast'))
        invalidateAll()
      },
    })
  }, [ask, entries, state, target, t])

  const editor = (index, initial) => jsxs('div', {
    className: 'flex flex-col gap-1.5 py-1.5',
    children: [
      jsx(Textarea, {
        value: editing.text,
        rows: 4,
        autoFocus: true,
        placeholder: t('entryPlaceholder'),
        onChange: e => setEditing(prev => ({ ...prev, text: e.target.value })),
        className: 'font-mono text-xs',
      }),
      jsxs('div', {
        className: 'flex items-center gap-1.5',
        children: [
          jsx(Button, { variant: 'default', size: 'xs', disabled: busy || !editing.text.trim(), onClick: save, children: t('save') }),
          jsx(Button, { variant: 'text', size: 'xs', onClick: () => setEditing(null), children: t('cancel') }),
          jsx('span', { className: 'font-mono text-[0.65rem] text-(--ui-text-quaternary)', children: editing.text.length + ' chars' }),
        ],
      }),
    ],
  })

  return jsxs('div', {
    className: 'flex flex-col gap-1 px-4 py-3',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center gap-2',
        children: [
          jsx('span', { className: 'text-sm font-medium text-(--ui-text-primary)', children: target === 'user' ? t('memoryUser') : t('memoryNotes') }),
          jsx('span', { className: 'font-mono text-[0.65rem] text-(--ui-text-quaternary)', children: state ? state.filename : '' }),
          jsx('div', { className: 'flex-1' }),
          state ? jsx(Gauge, { chars: state.chars, limit: state.limit, t }) : null,
          jsx(Button, {
            variant: 'secondary', size: 'xs',
            disabled: !state || !state.enabled || editing !== null,
            onClick: () => setEditing({ index: null, text: '' }),
            children: jsxs(Fragment, { children: [jsx(icons.Plus, { className: 'size-3' }), t('addEntry')] }),
          }),
        ],
      }),
      state && !state.enabled
        ? jsx('div', { className: 'py-2 text-xs text-(--ui-text-tertiary)', children: t('storeDisabled') })
        : null,
      jsx('div', {
        className: 'divide-y divide-(--ui-stroke-secondary)/40',
        children: entries.map((text, i) => {
          if (editing && editing.index === i) return jsx('div', { children: editor(i, text) }, 'e' + i)
          return jsxs('div', {
            className: 'group flex items-start gap-2 py-2',
            children: [
              jsx('div', { className: 'min-w-0 flex-1 whitespace-pre-wrap break-words text-xs leading-5 text-(--ui-text-secondary)', children: text }),
              jsxs('div', {
                className: 'flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100',
                children: [
                  jsx(Button, { variant: 'ghost', size: 'icon-xs', 'aria-label': t('editEntry'), onClick: () => setEditing({ index: i, text }), children: jsx(icons.Pencil, { className: 'size-3' }) }),
                  jsx(Button, { variant: 'ghost', size: 'icon-xs', className: 'hover:text-destructive', 'aria-label': t('deleteEntry'), onClick: () => removeEntry(i), children: jsx(icons.Trash2, { className: 'size-3' }) }),
                ],
              }),
            ],
          }, i)
        }),
      }),
      editing && editing.index === null ? editor(null, '') : null,
      entries.length === 0 && !(editing && editing.index === null)
        ? jsx('div', { className: 'py-3 text-xs text-(--ui-text-quaternary)', children: t('entriesEmpty') })
        : null,
      confirmNode,
    ],
  })
}

function MemoryTab({ profile, t }) {
  const query = useBoardQuery(profile, ['memory'], '/memory')
  if (query.isLoading) return jsx('div', { className: 'flex justify-center p-8', children: jsx(Loader, {}) })
  if (query.isError) {
    return jsx(ErrorState, {
      title: isBackendOff(query.error) ? t('backendOff') : t('loadFailed'),
      description: isBackendOff(query.error) ? t('backendOffHint') : errText(query.error),
      children: jsx(Button, { variant: 'secondary', onClick: () => query.refetch(), children: t('refresh') }),
    })
  }
  const targets = (query.data && query.data.targets) || {}
  return jsxs('div', {
    className: 'min-h-0 flex-1 divide-y divide-(--ui-stroke-secondary)/40 overflow-auto',
    children: [
      jsx(MemorySection, { target: 'memory', state: targets.memory, t }),
      jsx(MemorySection, { target: 'user', state: targets.user, t }),
    ],
  })
}

// ------------------------------------------------------------------ skills tab

const SKILL_TEMPLATE = '---\nname: {name}\ndescription: \n---\n\n# {name}\n\n'

function provenanceBadge(skill, t) {
  if (skill.archived) return jsx(Badge, { variant: 'outline', size: 'xs', children: t('archivedBadge') })
  if (skill.created_by === 'agent' || skill.created_by === 'learn') return jsx(Badge, { variant: 'warn', size: 'xs', children: t('provenanceAgent') })
  return jsx(Badge, { variant: 'muted', size: 'xs', children: t('provenanceUser') })
}

function SkillDetail({ skill, t, onChanged }) {
  const [file, setFile] = useState('SKILL.md')
  const [mode, setMode] = useState('source') // source | preview | edit
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [ask, confirmNode] = useConfirm()
  const fileQuery = useBoardQuery(skill.name, ['skill-file', skill.name, file],
    '/skills/file?name=' + encodeURIComponent(skill.name) + '&path=' + encodeURIComponent(file))
  const fileData = fileQuery.data

  const startEdit = useCallback(() => {
    setDraft((fileData && fileData.content) || '')
    setMode('edit')
  }, [fileData])

  const saveFile = useCallback(async () => {
    if (!fileData) return
    setBusy(true)
    try {
      const res = await rest('/skills/edit', {
        method: 'POST',
        body: { name: skill.name, file_path: file, content: draft, base_sha: fileData.sha },
      })
      if (!res.ok) {
        if (res.error === 'changed_on_disk') { notifyWarn(t('changedOnDisk')); invalidateAll() }
        else notifyErr(res.error || t('saveFailed'))
        return
      }
      notifyOk(t('savedToast'))
      setMode('source')
      invalidateAll()
    } catch (e) {
      notifyErr(errText(e))
    } finally {
      setBusy(false)
    }
  }, [fileData, skill.name, file, draft, t])

  const skillAction = useCallback((action, opts) => {
    ask({
      title: opts.title,
      description: opts.description,
      confirmLabel: opts.confirmLabel,
      destructive: !!opts.destructive,
      onConfirm: async () => {
        const res = await rest('/skills/' + action, { method: 'POST', body: { name: skill.name } })
        if (!res.ok) { notifyErr(res.error || res.message || t('saveFailed')); return }
        notifyOk(t('savedToast'))
        invalidateAll()
        onChanged && onChanged()
      },
    })
  }, [ask, skill.name, t, onChanged])

  const files = skill.files || []
  return jsxs('div', {
    className: 'flex min-h-0 min-w-0 flex-1 flex-col',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center gap-2 px-4 py-2.5',
        children: [
          jsxs('div', {
            className: 'flex min-w-0 flex-1 flex-col',
            children: [
              jsxs('div', {
                className: 'flex items-center gap-1.5',
                children: [
                  jsx('span', { className: 'truncate text-sm font-medium text-(--ui-text-primary)', children: skill.name }),
                  provenanceBadge(skill, t),
                  skill.pinned ? jsx(icons.Star, { className: 'size-3 text-(--ui-warm)' }) : null,
                ],
              }),
              skill.description
                ? jsx('div', { className: 'truncate text-[0.7rem] text-(--ui-text-tertiary)', children: skill.description })
                : null,
            ],
          }),
          skill.archived
            ? jsx(Button, { variant: 'secondary', size: 'xs', onClick: () => skillAction('restore', { title: t('confirmRestoreSkill', skill.name), confirmLabel: t('restore') }), children: t('restore') })
            : jsxs(Fragment, {
                children: [
                  jsx(Button, { variant: 'secondary', size: 'xs', onClick: () => skillAction('archive', { title: t('confirmArchive', skill.name), confirmLabel: t('archive') }), children: t('archive') }),
                  jsx(Button, {
                    variant: 'destructiveOutline', size: 'xs',
                    onClick: () => skillAction('delete', { title: t('confirmDeleteSkill', skill.name), description: t('deleteSkillHint'), confirmLabel: t('delete'), destructive: true }),
                    children: t('delete'),
                  }),
                ],
              }),
        ],
      }),
      jsx(Separator, {}),
      jsxs('div', {
        className: 'flex min-h-0 flex-1',
        children: [
          jsxs('div', {
            className: 'flex w-52 shrink-0 flex-col gap-0.5 overflow-auto border-r border-(--ui-stroke-secondary)/40 p-2',
            children: [
              jsx('div', { className: 'px-1.5 pb-1 text-[0.65rem] font-medium text-(--ui-text-tertiary)', children: t('files') }),
              ...files.map(f => jsx('button', {
                type: 'button',
                className: cn(
                  'truncate rounded-[3px] px-1.5 py-1 text-left font-mono text-[0.68rem] transition-colors',
                  f.path === file ? 'bg-primary/10 text-primary' : 'text-(--ui-text-secondary) hover:bg-(--chrome-action-hover)',
                ),
                onClick: () => { setFile(f.path); setMode('source') },
                children: f.path,
              }, f.path)),
            ],
          }),
          jsxs('div', {
            className: 'flex min-h-0 min-w-0 flex-1 flex-col',
            children: [
              jsxs('div', {
                className: 'flex items-center gap-1.5 px-3 py-1.5',
                children: [
                  jsx('span', { className: 'truncate font-mono text-[0.68rem] text-(--ui-text-tertiary)', children: file }),
                  jsx('div', { className: 'flex-1' }),
                  mode !== 'edit'
                    ? jsxs(Fragment, {
                        children: [
                          jsx(SegmentedControl, {
                            sizing: 'content', value: mode, onChange: setMode,
                            options: [{ id: 'source', label: t('sourceView') }, { id: 'preview', label: t('previewView') }],
                          }),
                          jsx(Button, { variant: 'secondary', size: 'xs', disabled: !fileData || !fileData.ok, onClick: startEdit, children: t('editFile') }),
                        ],
                      })
                    : jsxs(Fragment, {
                        children: [
                          jsx(Button, { variant: 'default', size: 'xs', disabled: busy, onClick: saveFile, children: t('save') }),
                          jsx(Button, { variant: 'text', size: 'xs', onClick: () => setMode('source'), children: t('cancel') }),
                        ],
                      }),
                ],
              }),
              jsx('div', {
                className: 'min-h-0 flex-1 overflow-auto px-3 pb-3',
                children: fileQuery.isLoading
                  ? jsx('div', { className: 'flex justify-center p-6', children: jsx(Loader, {}) })
                  : fileQuery.isError || !fileData || !fileData.ok
                    ? jsx('div', { className: 'p-3 text-xs text-(--ui-text-tertiary)', children: (fileData && fileData.error) || errText(fileQuery.error) })
                    : mode === 'edit'
                      ? jsx(Textarea, {
                          value: draft,
                          onChange: e => setDraft(e.target.value),
                          className: 'h-full min-h-64 w-full resize-none font-mono text-xs leading-5',
                        })
                      : mode === 'preview' && file.endsWith('.md')
                        ? jsx(MarkdownView, { text: fileData.content })
                        : jsx('pre', { className: 'whitespace-pre-wrap break-words font-mono text-[0.72rem] leading-5 text-(--ui-text-secondary)', children: fileData.content }),
              }),
            ],
          }),
        ],
      }),
      confirmNode,
    ],
  })
}

function SkillsTab({ profile, t }) {
  const [search, setSearch] = useState('')
  const [showArchived, setShowArchived] = useState(false)
  const [selected, setSelected] = useState(null)
  const [createOpen, setCreateOpen] = useState(false)
  const [createForm, setCreateForm] = useState({ name: '', category: '', content: '' })
  const [busy, setBusy] = useState(false)
  const query = useBoardQuery(profile, ['skills', showArchived], '/skills?archived=' + (showArchived ? 1 : 0))
  const skills = (query.data && query.data.skills) || []
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return skills
    return skills.filter(s => (s.name + ' ' + s.category + ' ' + s.description).toLowerCase().includes(q))
  }, [skills, search])
  const current = useMemo(() => filtered.find(s => s.name === selected) || filtered[0] || null, [filtered, selected])
  const categories = useMemo(() => Array.from(new Set(skills.map(s => s.category).filter(Boolean))).sort(), [skills])

  const createSkill = useCallback(async () => {
    setBusy(true)
    try {
      const content = createForm.content || SKILL_TEMPLATE.replaceAll('{name}', createForm.name)
      const res = await rest('/skills/create', {
        method: 'POST',
        body: { name: createForm.name, category: createForm.category || null, content },
      })
      if (!res.ok) { notifyErr(res.error || t('saveFailed')); return }
      notifyOk(t('savedToast'))
      setCreateOpen(false)
      setCreateForm({ name: '', category: '', content: '' })
      setSelected(createForm.name)
      invalidateAll()
    } catch (e) {
      notifyErr(errText(e))
    } finally {
      setBusy(false)
    }
  }, [createForm, t])

  if (query.isLoading) return jsx('div', { className: 'flex justify-center p-8', children: jsx(Loader, {}) })
  if (query.isError) {
    return jsx(ErrorState, {
      title: isBackendOff(query.error) ? t('backendOff') : t('loadFailed'),
      description: isBackendOff(query.error) ? t('backendOffHint') : errText(query.error),
      children: jsx(Button, { variant: 'secondary', onClick: () => query.refetch(), children: t('refresh') }),
    })
  }
  return jsxs('div', {
    className: 'flex min-h-0 flex-1',
    children: [
      jsxs('div', {
        className: 'flex w-64 shrink-0 flex-col border-r border-(--ui-stroke-secondary)/40',
        children: [
          jsxs('div', {
            className: 'flex flex-col gap-1.5 p-2.5',
            children: [
              jsx(SearchField, { placeholder: t('searchSkills'), value: search, onChange: setSearch }),
              jsxs('div', {
                className: 'flex items-center gap-2',
                children: [
                  jsx(Switch, { size: 'xs', checked: showArchived, onCheckedChange: setShowArchived, 'aria-label': t('showArchived') }),
                  jsx('span', { className: 'text-[0.68rem] text-(--ui-text-tertiary)', children: t('showArchived') }),
                  jsx('div', { className: 'flex-1' }),
                  jsx(Button, { variant: 'secondary', size: 'xs', onClick: () => setCreateOpen(true), children: jsxs(Fragment, { children: [jsx(icons.Plus, { className: 'size-3' }), t('newSkill')] }) }),
                ],
              }),
            ],
          }),
          jsx('div', {
            className: 'min-h-0 flex-1 overflow-auto',
            children: filtered.length === 0
              ? jsx('div', { className: 'p-4 text-xs text-(--ui-text-quaternary)', children: t('skillsEmpty') })
              : filtered.map(s => jsxs('button', {
                  type: 'button',
                  className: cn(
                    'flex w-full flex-col gap-0.5 px-3 py-2 text-left transition-colors',
                    current && current.name === s.name ? 'bg-primary/8' : 'hover:bg-(--chrome-action-hover)/60',
                  ),
                  onClick: () => setSelected(s.name),
                  children: [
                    jsxs('div', {
                      className: 'flex items-center gap-1.5',
                      children: [
                        jsx('span', { className: cn('truncate text-xs font-medium', current && current.name === s.name ? 'text-primary' : 'text-(--ui-text-primary)'), children: s.name }),
                        s.pinned ? jsx(icons.Star, { className: 'size-2.5 shrink-0 text-(--ui-warm)' }) : null,
                      ],
                    }),
                    jsxs('div', {
                      className: 'flex items-center gap-1.5',
                      children: [
                        provenanceBadge(s, t),
                        s.category ? jsx('span', { className: 'truncate text-[0.62rem] text-(--ui-text-quaternary)', children: s.category }) : null,
                        jsx('span', { className: 'font-mono text-[0.62rem] text-(--ui-text-quaternary)', children: String(s.use_count || 0) + ' uses' }),
                      ],
                    }),
                  ],
                }, s.name + (s.archived ? '-a' : ''))),
          }),
        ],
      }),
      current
        ? jsx(SkillDetail, { skill: current, t, onChanged: () => setSelected(null) }, current.name)
        : jsx('div', { className: 'flex flex-1 items-center justify-center', children: jsx(EmptyState, { title: t('skillsEmpty') }) }),
      jsx(Dialog, {
        open: createOpen,
        onOpenChange: o => { if (!o) setCreateOpen(false) },
        children: jsxs(DialogContent, {
          className: 'max-w-lg',
          children: [
            jsx(DialogHeader, { children: jsx(DialogTitle, { children: t('newSkill') }) }),
            jsxs('div', {
              className: 'flex flex-col gap-2.5 py-1',
              children: [
                jsxs('div', {
                  className: 'flex flex-col gap-1',
                  children: [
                    jsx('span', { className: 'text-xs text-(--ui-text-secondary)', children: t('skillName') }),
                    jsx(Input, { value: createForm.name, placeholder: t('namePlaceholder'), onChange: e => setCreateForm(f => ({ ...f, name: e.target.value })) }),
                  ],
                }),
                jsxs('div', {
                  className: 'flex flex-col gap-1',
                  children: [
                    jsx('span', { className: 'text-xs text-(--ui-text-secondary)', children: t('skillCategory') }),
                    jsxs(Select, {
                      value: createForm.category || '__none__',
                      onValueChange: v => setCreateForm(f => ({ ...f, category: v === '__none__' ? '' : v })),
                      children: [
                        jsx(SelectTrigger, { children: jsx(SelectValue, {}) }),
                        jsxs(SelectContent, {
                          children: [
                            jsx(SelectItem, { value: '__none__', children: t('categoryNone') }),
                            ...categories.map(c => jsx(SelectItem, { value: c, children: c }, c)),
                          ],
                        }),
                      ],
                    }),
                  ],
                }),
                jsxs('div', {
                  className: 'flex flex-col gap-1',
                  children: [
                    jsx('span', { className: 'text-xs text-(--ui-text-secondary)', children: t('skillContent') }),
                    jsx(Textarea, {
                      rows: 8,
                      value: createForm.content,
                      placeholder: SKILL_TEMPLATE.replaceAll('{name}', createForm.name || 'my-skill'),
                      onChange: e => setCreateForm(f => ({ ...f, content: e.target.value })),
                      className: 'font-mono text-xs',
                    }),
                  ],
                }),
              ],
            }),
            jsxs(DialogFooter, {
              children: [
                jsx(Button, { variant: 'text', onClick: () => setCreateOpen(false), children: t('cancel') }),
                jsx(Button, { variant: 'default', disabled: busy || !createForm.name.trim(), onClick: createSkill, children: t('save') }),
              ],
            }),
          ],
        }),
      }),
    ],
  })
}

// ------------------------------------------------------------------ history tab

const ACTION_KEYS = ['patch', 'edit', 'create', 'delete', 'write_file', 'remove_file', 'archive', 'restore', 'approve', 'reject', 'gate', 'pre-rollback', 'add', 'remove', 'replace', 'batch']

function actionLabel(action, t) {
  const key = 'act_' + action.replace(/-/g, '_')
  const label = t(key)
  return label === key ? action : label
}

function actorLabel(actor, t) {
  if (actor === 'user-gui') return t('actorUser')
  if (actor === 'agent') return t('actorAgent')
  if (actor === 'curator') return t('actorCurator')
  if (actor === 'background_review') return t('actorBackground')
  return actor || t('actorUnknown')
}

function HistoryTab({ profile, t }) {
  const [filter, setFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState(null) // {source, id}
  const [ask, confirmNode] = useConfirm()
  const listQuery = useBoardQuery(profile, ['history', filter, search],
    '/history?subsystem=' + filter + '&q=' + encodeURIComponent(search) + '&limit=150')
  const rows = (listQuery.data && listQuery.data.rows) || []
  const diffQuery = useQuery({
    queryKey: [ID, profile, 'history-diff', selected && selected.source, selected && selected.id],
    queryFn: () => rest('/history/diff?source=' + selected.source + '&id=' + selected.id),
    enabled: !!selected,
    retry: 1,
  })
  const diff = diffQuery.data

  const doRestore = useCallback(force => {
    if (!selected) return
    return async () => {
      const res = await rest('/history/restore', { method: 'POST', body: { source: selected.source, id: selected.id, force } })
      if (!res.ok) {
        if (res.error === 'changed_since' && !force) {
          ask({
            title: t('changedSince'),
            description: res.message || t('changedSinceHint'),
            confirmLabel: t('forceRestore'),
            destructive: true,
            onConfirm: doRestore(true),
          })
          return
        }
        notifyErr(res.error || res.message || t('saveFailed'))
        return
      }
      notifyOk(t('restoredToast'))
      invalidateAll()
    }
  }, [selected, ask, t])

  const onRestore = useCallback(() => {
    ask({
      title: t('confirmRestore'),
      description: t('restoreHint'),
      confirmLabel: t('restoreVersion'),
      destructive: true,
      onConfirm: doRestore(false),
    })
  }, [ask, doRestore, t])

  return jsxs('div', {
    className: 'flex min-h-0 flex-1',
    children: [
      jsxs('div', {
        className: 'flex w-[26rem] max-w-[45%] shrink-0 flex-col border-r border-(--ui-stroke-secondary)/40',
        children: [
          jsxs('div', {
            className: 'flex flex-col gap-1.5 p-2.5',
            children: [
              jsx(SegmentedControl, {
                sizing: 'content', value: filter, onChange: setFilter,
                options: [{ id: 'all', label: t('filterAll') }, { id: 'memory', label: t('filterMemory') }, { id: 'skills', label: t('filterSkills') }],
              }),
              jsx(SearchField, { placeholder: t('searchHistory'), value: search, onChange: setSearch }),
            ],
          }),
          jsx('div', {
            className: 'min-h-0 flex-1 divide-y divide-(--ui-stroke-secondary)/40 overflow-auto',
            children: listQuery.isLoading
              ? jsx('div', { className: 'flex justify-center p-6', children: jsx(Loader, {}) })
              : listQuery.isError
                ? jsx('div', { className: 'p-4 text-xs text-(--ui-text-tertiary)', children: isBackendOff(listQuery.error) ? t('backendOffHint') : errText(listQuery.error) })
                : rows.length === 0
                  ? jsx('div', { className: 'p-4', children: jsx(EmptyState, { title: t('historyEmpty') }) })
                  : rows.map(r => jsxs('button', {
                      type: 'button',
                      className: cn(
                        'flex w-full flex-col gap-0.5 px-3 py-2 text-left transition-colors',
                        selected && selected.id === r.id ? 'bg-primary/8' : 'hover:bg-(--chrome-action-hover)/60',
                      ),
                      onClick: () => setSelected({ source: r.source, id: r.id }),
                      children: [
                        jsxs('div', {
                          className: 'flex items-center gap-1.5',
                          children: [
                            jsx(Badge, { variant: r.subsystem === 'memory' ? 'default' : 'muted', size: 'xs', children: r.subsystem === 'memory' ? t('filterMemory') : t('filterSkills') }),
                            jsx('span', { className: 'text-[0.68rem] font-medium text-(--ui-text-primary)', children: actionLabel(r.action, t) }),
                            jsx('span', { className: 'truncate font-mono text-[0.65rem] text-(--ui-text-secondary)', children: r.subject }),
                          ],
                        }),
                        jsxs('div', {
                          className: 'flex items-center gap-1.5 text-[0.62rem] text-(--ui-text-quaternary)',
                          children: [
                            jsx('span', { children: fmtDateTime.format(new Date(r.ts)) }),
                            jsx(Badge, { variant: 'outline', size: 'xs', children: actorLabel(r.actor, t) }),
                            r.source === 'ledger' ? jsx('span', { className: 'font-mono', children: r.id }) : null,
                          ],
                        }),
                      ],
                    }, r.source + ':' + r.id)),
          }),
        ],
      }),
      jsxs('div', {
        className: 'flex min-h-0 min-w-0 flex-1 flex-col',
        children: [
          !selected
            ? jsx('div', { className: 'flex flex-1 items-center justify-center p-6', children: jsx(EmptyState, { title: t('historyPick'), description: t('historyPickHint') }) })
            : diffQuery.isLoading
              ? jsx('div', { className: 'flex flex-1 items-center justify-center', children: jsx(Loader, {}) })
              : diffQuery.isError || !diff || !diff.ok
                ? jsx('div', { className: 'p-4 text-xs text-(--ui-text-tertiary)', children: (diff && diff.error) || errText(diffQuery.error) })
                : jsxs(Fragment, {
                    children: [
                      jsxs('div', {
                        className: 'flex items-center gap-2 px-4 py-2.5',
                        children: [
                          jsx('span', { className: 'truncate font-mono text-xs text-(--ui-text-primary)', children: diff.subject || selected.id }),
                          jsx('div', { className: 'flex-1' }),
                          diff.restorable
                            ? jsx(Button, { variant: 'secondary', size: 'xs', onClick: onRestore, children: jsxs(Fragment, { children: [jsx(icons.RefreshCw, { className: 'size-3' }), t('restoreVersion')] }) })
                            : null,
                        ],
                      }),
                      jsx(Separator, {}),
                      jsx('div', {
                        className: 'min-h-0 flex-1 overflow-auto p-3',
                        children: diff.kind === 'decision'
                          ? jsx('pre', { className: 'whitespace-pre-wrap font-mono text-[0.72rem] leading-5 text-(--ui-text-secondary)', children: diff.diff })
                          : jsx(DiffView, { text: diff.diff }),
                      }),
                    ],
                  }),
        ],
      }),
      confirmNode,
    ],
  })
}

// ------------------------------------------------------------------ page chrome

function GateSwitch({ label, hint, checked, onChange, disabled }) {
  return jsx(Tip, {
    label: hint,
    children: jsxs('div', {
      className: 'flex items-center gap-1.5',
      children: [
        jsx(Switch, { size: 'xs', checked, onCheckedChange: onChange, disabled, 'aria-label': label }),
        jsx('span', { className: 'text-[0.68rem] text-(--ui-text-secondary)', children: label }),
      ],
    }),
  })
}

function BoardHeader({ profile, overview, t }) {
  const [busy, setBusy] = useState(false)
  const setGate = useCallback(async (subsystem, enabled) => {
    setBusy(true)
    try {
      const res = await rest('/gates', { method: 'POST', body: { subsystem, enabled } })
      if (!res.ok) notifyErr(res.error || t('saveFailed'))
      else notifyOk(t('savedToast'))
      invalidateAll()
    } catch (e) {
      notifyErr(errText(e))
    } finally {
      setBusy(false)
    }
  }, [t])
  const gates = (overview && overview.gates) || {}
  return jsxs('div', {
    className: 'flex flex-col gap-2 px-5 pt-4 pb-3',
    children: [
      jsxs('div', {
        className: 'flex flex-wrap items-center gap-2.5',
        children: [
          jsx('h1', {
            className: 'text-lg font-light tracking-wide text-(--ui-text-primary)',
            style: { fontFamily: 'var(--portal-font-display, inherit)' },
            children: t('pageTitle'),
          }),
          jsxs('span', {
            className: 'flex items-center gap-1.5 rounded-[3px] bg-(--ui-bg-quaternary) px-2 py-0.5 text-[0.68rem] text-(--ui-text-secondary)',
            children: [
              jsx('span', { className: 'size-2 rounded-full', style: { background: profileColor(profile || 'default') } }),
              profile || 'default',
            ],
          }),
          jsx('div', { className: 'flex-1' }),
          jsx(Button, { variant: 'ghost', size: 'icon-xs', onClick: () => invalidateAll(), 'aria-label': t('refresh'), children: jsx(icons.RefreshCw, { className: 'size-3.5' }) }),
        ],
      }),
      jsxs('div', {
        className: 'flex flex-wrap items-center gap-4',
        children: [
          jsx(GateSwitch, { label: t('gateMemory'), hint: t('gateHint'), checked: !!gates.memory, disabled: busy || !overview, onChange: v => setGate('memory', v) }),
          jsx(GateSwitch, { label: t('gateSkills'), hint: t('gateHint'), checked: !!gates.skills, disabled: busy || !overview, onChange: v => setGate('skills', v) }),
          jsx(GateSwitch, { label: t('gateReview'), hint: t('gateReviewHint'), checked: !!(overview && overview.background_review), disabled: busy || !overview, onChange: v => setGate('background_review', v) }),
          jsx('span', { className: 'text-[0.65rem] text-(--ui-text-quaternary)', children: t('pageSub') }),
        ],
      }),
    ],
  })
}

function BoardPage() {
  const t = usePluginI18n(ID)
  const profile = useValue(host.state.profile)
  const [tab, setTab] = useState(() => (CTX && CTX.storage.get('lastTab', 'pending')) || 'pending')
  const overview = useBoardQuery(profile, ['overview'], '/overview', { refetchInterval: 8000 })
  const pendingTotal = overview.data ? (overview.data.pending.memory + overview.data.pending.skills) : 0
  const switchTab = useCallback(v => {
    setTab(v)
    CTX && CTX.storage.set('lastTab', v)
  }, [])
  return jsxs('div', {
    className: 'flex h-full min-h-0 flex-col',
    children: [
      jsx(BoardHeader, { profile, overview: overview.data, t }),
      jsx(Separator, {}),
      jsxs(Tabs, {
        value: tab,
        onValueChange: switchTab,
        className: 'flex min-h-0 flex-1 flex-col',
        children: [
          jsxs(TabsList, {
            className: 'mx-4 mt-2 w-fit',
            children: [
              jsx(TabsTrigger, { value: 'pending', className: 'gap-1.5', children: jsxs(Fragment, { children: [t('tabPending'), pendingTotal > 0 ? jsx(Badge, { variant: 'solid', size: 'xs', children: String(pendingTotal) }) : null] }) }),
              jsx(TabsTrigger, { value: 'memory', children: t('tabMemory') }),
              jsx(TabsTrigger, { value: 'skills', children: t('tabSkills') }),
              jsx(TabsTrigger, { value: 'history', children: t('tabHistory') }),
            ],
          }),
          jsxs('div', {
            className: 'flex min-h-0 flex-1 flex-col',
            children: [
              tab === 'pending' ? jsx(PendingTab, { profile, t }) : null,
              tab === 'memory' ? jsx(MemoryTab, { profile, t }) : null,
              tab === 'skills' ? jsx(SkillsTab, { profile, t }) : null,
              tab === 'history' ? jsx(HistoryTab, { profile, t }) : null,
            ],
          }),
        ],
      }),
    ],
  })
}

function StatusChip() {
  const t = usePluginI18n(ID)
  const profile = useValue(host.state.profile)
  const overview = useBoardQuery(profile, ['overview'], '/overview', { refetchInterval: 15000 })
  const n = overview.data ? (overview.data.pending.memory + overview.data.pending.skills) : 0
  return jsx(Tip, {
    label: t('pendingTotal', n),
    children: jsx('button', {
      type: 'button',
      className: cn('inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] transition-colors', n > 0 ? 'text-(--ui-warm)' : 'text-(--ui-text-tertiary)'),
      onClick: () => host.navigate(ROUTE),
      children: jsxs(Fragment, { children: [jsx(icons.Brain, { className: 'size-3' }), String(n)] }),
    }),
  })
}

// ------------------------------------------------------------------ strings

const ZH = {
  navLabel: '记忆与技能',
  pageTitle: '记忆与技能看板',
  pageSub: '查看变更，逐项批准，直接编辑',
  tabPending: '待批准',
  tabMemory: '记忆',
  tabSkills: '技能',
  tabHistory: '历史',
  gateMemory: '记忆门禁',
  gateSkills: '技能门禁',
  gateReview: '后台学习',
  gateHint: '开启后，代理写入先入待批队列，由你决定',
  gateReviewHint: '回合结束后的自动记忆与技能整理',
  refresh: '刷新',
  expand: '展开',
  pendingEmpty: '没有待批准的写入',
  pendingEmptyHint: '开启门禁后，代理的记忆与技能写入会出现在这里',
  filterAll: '全部',
  filterMemory: '记忆',
  filterSkills: '技能',
  driftChanged: '条目已变化',
  driftGone: '目标已不存在',
  driftBadge: '需重对齐',
  budgetBadge: '超字符预算',
  currentEntry: '当前实际条目',
  rebase: '重对齐到当前记忆',
  rebaseTitle: '重对齐这条待批',
  rebaseBody: '把已变化条目的定位更新为当前记忆原文，目标已被删除的 remove 操作会被丢弃。无法重对齐的操作保留，可编辑或拒绝。记录 ID 不变。',
  rebaseConfirm: '重对齐',
  rebaseOk: '重对齐完成：更新 {0} 项，丢弃 {1} 项',
  resultsTitle: '逐条结果',
  resultsHint: '失败的记录保留在队列。按提示重对齐、编辑或拒绝后，再批准其余记录。',
  close: '关闭',
  approveAll: '全部批准',
  rejectAll: '全部拒绝',
  approve: '批准',
  reject: '拒绝',
  originAuto: '后台自动',
  originForeground: '前台',
  destructiveBadge: '含删除',
  unpinnedBadge: '目标失锚',
  opsCount: n => `${n} 个操作`,
  opLabel: (i, n) => `操作 ${i}/${n}`,
  dependsOn: n => `依赖操作 ${n} 的新建`,
  unpinnedHint: '这条删除无法定位目标条目，批准会被核心拒绝，建议拒绝后让代理重做',
  destructiveHint: '含删除或整条覆盖，请看清下方原文再批准',
  selectOpsHint: '勾选要应用的操作，未勾选的会在批准时一并丢弃',
  partialWarn: (a, b) => `只应用 ${a}/${b} 个操作，其余操作将被丢弃`,
  confirmApproveTitle: '批准这条写入？',
  confirmRejectTitle: '拒绝这条写入？',
  confirmBulkApprove: (n, d) => `批准全部 ${n} 条待批写入${d ? `，其中 ${d} 条含删除或覆盖` : ''}？`,
  confirmBulkReject: n => `拒绝全部 ${n} 条待批写入？`,
  bulkDesc: '暂存内容被拒绝后不会写入，也无法找回',
  approvedToast: n => `已批准 ${n} 条写入`,
  rejectedToast: n => `已拒绝 ${n} 条写入`,
  failedToast: (n, e) => `${n} 条失败：${e}`,
  overwroteHint: '以下原条目被整条覆盖或删除，需要的话请手动补回',
  memoryNotes: '代理笔记',
  memoryUser: '用户资料',
  chars: (c, l) => `${c} / ${l} 字符`,
  overLimit: '超出预算',
  storeDisabled: '此存储已在配置中停用',
  addEntry: '添加条目',
  editEntry: '编辑',
  deleteEntry: '删除',
  save: '保存',
  cancel: '取消',
  entryPlaceholder: '一条紧凑、长期有效的事实',
  entriesEmpty: '还没有条目',
  confirmDeleteEntry: '删除这条记忆？',
  changedOnDisk: '文件刚被其他写入修改，已刷新最新内容，请重试',
  savedToast: '已保存',
  saveFailed: '保存失败',
  loadFailed: '加载失败',
  skillsEmpty: '没有技能',
  searchSkills: '搜索技能',
  showArchived: '显示已归档',
  provenanceAgent: '自学',
  provenanceUser: '用户',
  archivedBadge: '已归档',
  newSkill: '新建技能',
  archive: '归档',
  restore: '恢复',
  delete: '删除',
  files: '文件',
  sourceView: '源码',
  previewView: '预览',
  editFile: '编辑文件',
  confirmArchive: name => `归档技能 ${name}？可随时恢复。`,
  confirmRestoreSkill: name => `恢复技能 ${name}？`,
  confirmDeleteSkill: name => `永久删除技能 ${name}？`,
  deleteSkillHint: '此操作不可恢复，建议先归档',
  skillName: '名称',
  skillCategory: '分类',
  categoryNone: '不指定',
  skillContent: 'SKILL.md 内容',
  namePlaceholder: '小写字母、数字、连字符',
  historyEmpty: '还没有变更记录',
  historyPick: '选一条变更记录',
  historyPickHint: '左侧时间线点开即可查看前后 diff',
  searchHistory: '搜索技能或主题',
  restoreVersion: '恢复到此变更前',
  confirmRestore: '恢复将覆盖当前内容，确定？',
  restoreHint: '会把这条变更涉及的文件还原到变更前的状态',
  changedSince: '此后又有新变更',
  changedSinceHint: '强制恢复会覆盖这些新内容',
  forceRestore: '强制恢复',
  restoredToast: '已恢复',
  actorUser: '面板',
  actorAgent: '代理',
  actorCurator: '整理器',
  actorBackground: '后台',
  actorUnknown: '其他',
  backendOff: '后端未启用',
  backendOffHint: '在当前 profile 的 config.yaml plugins.enabled 中加入 memory-skill-board，然后重启网关',
  pendingTotal: n => `待批 ${n} 条`,
  paletteOpen: '打开记忆与技能看板',
  entryBefore: '原条目',
  entryAfter: '新条目',
  op_add: '新增',
  op_patch: '修改',
  op_remove: '删除',
  op_replace: '覆盖',
  op_create: '新建',
  op_edit: '重写',
  op_write_file: '写文件',
  op_remove_file: '删文件',
  op_delete: '删除技能',
  op_batch: '批量',
  act_patch: '修改',
  act_edit: '重写',
  act_create: '新建',
  act_delete: '删除',
  act_write_file: '写文件',
  act_remove_file: '删文件',
  act_archive: '归档',
  act_restore: '恢复',
  act_approve: '批准',
  act_reject: '拒绝',
  act_edit_pending: '改待批',
  editOp: '编辑内容',
  saveOp: '保存',
  cancelEdit: '取消',
  opEdited: '已保存，diff 已刷新',
  editPendingHint: '保存即重新暂存，批准时写入修改后的内容',
  editedBadge: '已编辑',
  act_gate: '门禁',
  act_pre_rollback: '回滚快照',
  act_add: '新增',
  act_remove: '删除',
  act_replace: '覆盖',
  act_batch: '批量',
}

const EN = {
  navLabel: 'Memory & Skills',
  pageTitle: 'Memory & Skill Board',
  pageSub: 'Review changes, approve per item, edit directly',
  tabPending: 'Pending',
  tabMemory: 'Memory',
  tabSkills: 'Skills',
  tabHistory: 'History',
  gateMemory: 'Memory gate',
  gateSkills: 'Skill gate',
  gateReview: 'Background review',
  gateHint: 'When on, agent writes wait here for your decision',
  gateReviewHint: 'End-of-turn automatic memory and skill review',
  refresh: 'Refresh',
  expand: 'Expand',
  pendingEmpty: 'No pending writes',
  pendingEmptyHint: 'With a gate on, agent memory and skill writes appear here',
  filterAll: 'All',
  filterMemory: 'Memory',
  filterSkills: 'Skills',
  driftChanged: 'entry changed',
  driftGone: 'target gone',
  driftBadge: 'needs rebase',
  budgetBadge: 'over char budget',
  currentEntry: 'current live entry',
  rebase: 'Rebase onto current memory',
  rebaseTitle: 'Rebase this pending record',
  rebaseBody: 'Re-pin changed entries to the current memory text. Removes whose target already vanished are dropped. Ops that cannot be re-pinned stay for edit or reject. The record id is kept.',
  rebaseConfirm: 'Rebase',
  rebaseOk: 'Rebased: {0} re-pinned, {1} dropped',
  resultsTitle: 'Per record results',
  resultsHint: 'Failed records stay in the queue. Rebase, edit, or reject them as hinted, then approve the rest.',
  close: 'Close',
  approveAll: 'Approve all',
  rejectAll: 'Reject all',
  approve: 'Approve',
  reject: 'Reject',
  originAuto: 'Auto',
  originForeground: 'Foreground',
  destructiveBadge: 'Destructive',
  unpinnedBadge: 'Unpinned',
  opsCount: n => `${n} ops`,
  opLabel: (i, n) => `Op ${i}/${n}`,
  dependsOn: n => `Depends on op ${n} create`,
  unpinnedHint: 'This removal has no pinned target entry; the core will refuse it. Reject and let the agent redo.',
  destructiveHint: 'Contains removals or whole-entry overwrites. Read the text below before approving.',
  selectOpsHint: 'Check the ops to apply; unchecked ones are discarded on approve',
  partialWarn: (a, b) => `Only ${a}/${b} ops will apply; the rest are discarded`,
  confirmApproveTitle: 'Approve this write?',
  confirmRejectTitle: 'Reject this write?',
  confirmBulkApprove: (n, d) => `Approve all ${n} pending writes${d ? `, ${d} destructive` : ''}?`,
  confirmBulkReject: n => `Reject all ${n} pending writes?`,
  bulkDesc: 'Rejected staged content is never written and cannot be recovered',
  approvedToast: n => `Approved ${n} write(s)`,
  rejectedToast: n => `Rejected ${n} write(s)`,
  failedToast: (n, e) => `${n} failed: ${e}`,
  overwroteHint: 'These previous entries were overwritten or removed; re-add anything you still need',
  memoryNotes: 'Agent notes',
  memoryUser: 'User profile',
  chars: (c, l) => `${c} / ${l} chars`,
  overLimit: 'Over budget',
  storeDisabled: 'This store is disabled in config',
  addEntry: 'Add entry',
  editEntry: 'Edit',
  deleteEntry: 'Delete',
  save: 'Save',
  cancel: 'Cancel',
  entryPlaceholder: 'One compact durable fact',
  entriesEmpty: 'No entries yet',
  confirmDeleteEntry: 'Delete this memory entry?',
  changedOnDisk: 'The file changed on disk; refreshed to the latest content, please retry',
  savedToast: 'Saved',
  saveFailed: 'Save failed',
  loadFailed: 'Load failed',
  skillsEmpty: 'No skills',
  searchSkills: 'Search skills',
  showArchived: 'Show archived',
  provenanceAgent: 'Learned',
  provenanceUser: 'User',
  archivedBadge: 'Archived',
  newSkill: 'New skill',
  archive: 'Archive',
  restore: 'Restore',
  delete: 'Delete',
  files: 'Files',
  sourceView: 'Source',
  previewView: 'Preview',
  editFile: 'Edit file',
  confirmArchive: name => `Archive skill ${name}? You can restore it anytime.`,
  confirmRestoreSkill: name => `Restore skill ${name}?`,
  confirmDeleteSkill: name => `Permanently delete skill ${name}?`,
  deleteSkillHint: 'This cannot be undone; consider archiving first',
  skillName: 'Name',
  skillCategory: 'Category',
  categoryNone: 'None',
  skillContent: 'SKILL.md content',
  namePlaceholder: 'lowercase letters, digits, hyphens',
  historyEmpty: 'No changes recorded yet',
  historyPick: 'Pick a change',
  historyPickHint: 'Open a timeline row to see its before/after diff',
  searchHistory: 'Search skill or subject',
  restoreVersion: 'Restore to before this change',
  confirmRestore: 'Restoring overwrites current content. Continue?',
  restoreHint: 'Files touched by this change go back to their before state',
  changedSince: 'Newer changes exist',
  changedSinceHint: 'Forcing the restore overwrites them',
  forceRestore: 'Force restore',
  restoredToast: 'Restored',
  actorUser: 'Board',
  actorAgent: 'Agent',
  actorCurator: 'Curator',
  actorBackground: 'Background',
  actorUnknown: 'Other',
  backendOff: 'Backend not enabled',
  backendOffHint: 'Add memory-skill-board to plugins.enabled in this profile\'s config.yaml, then restart the gateway',
  pendingTotal: n => `${n} pending`,
  paletteOpen: 'Open Memory & Skill Board',
  entryBefore: 'Previous entry',
  entryAfter: 'New entry',
  op_add: 'add',
  op_patch: 'patch',
  op_remove: 'remove',
  op_replace: 'replace',
  op_create: 'create',
  op_edit: 'rewrite',
  op_write_file: 'write file',
  op_remove_file: 'remove file',
  op_delete: 'delete skill',
  op_batch: 'batch',
  act_patch: 'patch',
  act_edit: 'rewrite',
  act_create: 'create',
  act_delete: 'delete',
  act_write_file: 'write file',
  act_remove_file: 'remove file',
  act_archive: 'archive',
  act_restore: 'restore',
  act_approve: 'approve',
  act_reject: 'reject',
  act_edit_pending: 'edit staged',
  editOp: 'Edit content',
  saveOp: 'Save',
  cancelEdit: 'Cancel',
  opEdited: 'Saved. Diff refreshed.',
  editPendingHint: 'Saving re-stages the record; approval writes the edited content.',
  editedBadge: 'edited',
  act_gate: 'gate',
  act_pre_rollback: 'pre-rollback',
  act_add: 'add',
  act_remove: 'remove',
  act_replace: 'replace',
  act_batch: 'batch',
}

// ------------------------------------------------------------------ register

export default {
  id: ID,
  name: 'Memory & Skill Board',
  description: 'Review, approve, edit and restore memory and skill changes',
  defaultEnabled: true,
  register(ctx) {
    CTX = ctx
    ctx.i18n.register({ zh: ZH, en: EN })
    const t = key => (ctx.i18n.t ? ctx.i18n.t(key) : key)

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: ROUTE },
        render: () => jsx(BoardPage, {}),
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        data: { path: ROUTE, label: t('navLabel'), codicon: 'checklist' },
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: 'open-board',
          label: t('paletteOpen'),
          icon: icons.Brain,
          keywords: ['memory', 'skill', 'approve', '记忆', '技能', '批准'],
          run: () => host.navigate(ROUTE),
        },
      },
      {
        id: 'chip',
        area: 'statusBar.right',
        order: 125,
        render: () => jsx(StatusChip, {}),
      },
    ])

    // End of a turn is when background review stages writes: refresh then.
    ctx.onEvent('message.complete', () => invalidateAll())
    ctx.onDispose(() => { CTX = null })
  },
}