/**
 * Memory & Skill Board — Hermes desktop plugin.
 *
 * One page for the two stores the agent writes for itself: review staged
 * writes with git-style diffs (read-only; decisions stay on Hermes surfaces
 * via copyable /memory and /skills commands), edit memory entries and skill
 * files through the published tool registry, and browse or restore change
 * history with per-target conflict checks. Talks to its own profile-scoped
 * backend (dashboard/plugin_api.py) through ctx.rest.
 *
 * Plain ESM, loaded uncompiled — UI is jsx() calls, not JSX syntax.
 */

import {
  host, useValue, cn, icons,
  Button, Badge, ConfirmDialog, Dialog, DialogContent,
  DialogFooter, DialogHeader, DialogTitle, EmptyState, ErrorState, Input, Loader,
  SearchField, SegmentedControl, Select, SelectContent, SelectItem, SelectTrigger,
  SelectValue, Separator, Switch, Tabs, TabsList, TabsTrigger, Textarea, Tip,
  usePluginI18n, useQuery, queryClient, relativeTime, fmtDateTime, profileColor,
  ROUTES_AREA, SIDEBAR_NAV_AREA, PALETTE_AREA,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useState, useMemo, useCallback, useEffect, Fragment } from 'react'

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
        // from a replaced ask cannot close the new one.
        onClose: () => setState(cur => (cur === state ? null : cur)),
        title: state.title,
        description: state.description,
        confirmLabel: state.confirmLabel,
        cancelLabel: state.cancelLabel,
        destructive: !!state.destructive,
        onConfirm: async () => {
          const s = state
          await s.onConfirm()
          // Close only if this dialog was not replaced by a follow-up ask.
          setState(cur => (cur === s ? null : cur))
        },
      })
    : null
  return [ask, node]
}

async function copyCommand(cmd, t) {
  if (!cmd) return
  try {
    await navigator.clipboard.writeText(cmd)
    notifyOk(t('copiedToast', cmd))
  } catch (e) {
    notifyErr(errText(e))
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

function OpView({ op, total, subsystem, t }) {
  const actionKey = 'op_' + op.action
  const actionLabel = t(actionKey) === actionKey ? op.action : t(actionKey)
  const head = jsxs('div', {
    className: 'flex min-w-0 items-center gap-2',
    children: [
      jsxs('span', { className: 'shrink-0 font-mono text-[0.65rem] text-(--ui-text-tertiary)', children: t('opLabel', op.index + 1, total) }),
      jsx(Badge, { variant: op.destructive ? 'destructive' : 'muted', size: 'xs', children: actionLabel }),
      jsx('span', { className: 'truncate text-xs text-(--ui-text-secondary)', children: op.gist || op.name || op.target || '' }),
      op.depends_on !== undefined
        ? jsx(Badge, { variant: 'warn', size: 'xs', children: t('dependsOn', op.depends_on + 1) })
        : null,
      op.unpinned ? jsx(Badge, { variant: 'destructive', size: 'xs', children: t('unpinnedBadge') }) : null,
      op.drift === 'changed' ? jsx(Badge, { variant: 'warn', size: 'xs', children: t('driftChanged') }) : null,
      op.drift === 'gone' ? jsx(Badge, { variant: 'destructive', size: 'xs', children: t('driftGone') }) : null,
    ],
  })
  let body = null
  if (subsystem === 'skills') {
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
    className: 'flex flex-col gap-1.5 rounded-[4px] p-2',
    children: [head, driftBlock, body],
  })
}

function RecordRow({ rec, t, sel, onToggle }) {
  const [open, setOpen] = useState(false)
  const originAuto = rec.origin === 'background_review'
  const cmds = rec.commands || {}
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
                  rec.drifted
                    ? jsx(Tip, { label: t('driftHint'), children: jsx(Badge, { variant: 'warn', size: 'xs', children: t('driftBadge') }) })
                    : null,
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
              jsx(Button, {
                variant: sel === 'approve' ? 'secondary' : 'ghost', size: 'icon-xs',
                className: 'text-(--ui-diff-add-foreground) hover:bg-(--ui-diff-add-background)',
                'aria-pressed': sel === 'approve',
                onClick: () => onToggle(rec.id, 'approve'),
                'aria-label': t('addApprove'),
                title: t('addApprove'),
                children: jsx('span', { className: 'text-base font-medium leading-none', children: '+' }),
              }),
              jsx(Button, {
                variant: sel === 'reject' ? 'secondary' : 'ghost', size: 'icon-xs',
                className: 'text-(--ui-diff-remove-foreground) hover:bg-(--ui-diff-remove-background)',
                'aria-pressed': sel === 'reject',
                onClick: () => onToggle(rec.id, 'reject'),
                'aria-label': t('addReject'),
                title: t('addReject'),
                children: jsx('span', { className: 'text-base font-medium leading-none', children: '−' }),
              }),
              jsx(Button, {
                variant: 'ghost', size: 'icon-xs',
                className: 'text-(--ui-diff-add-foreground) hover:bg-(--ui-diff-add-background)',
                onClick: () => copyCommand(cmds.approve, t),
                'aria-label': t('copyApprove'),
                title: t('copyApprove'),
                children: jsx(icons.Check, { className: 'size-4' }),
              }),
              jsx(Button, {
                variant: 'ghost', size: 'icon-xs',
                className: 'text-(--ui-diff-remove-foreground) hover:bg-(--ui-diff-remove-background)',
                onClick: () => copyCommand(cmds.reject, t),
                'aria-label': t('copyReject'),
                title: t('copyReject'),
                children: jsx(icons.X, { className: 'size-4' }),
              }),
            ],
          }),
        ],
      }),
      open
        ? jsxs('div', {
            className: 'ml-6 flex flex-col gap-1 border-l border-(--ui-stroke-secondary)/50 pl-3',
            children: [
              jsx('div', { className: 'text-[0.65rem] text-(--ui-text-tertiary)', children: t('opsReadHint') }),
              ...rec.ops.map(op => jsx(OpView, { op, total: rec.op_count, subsystem: rec.subsystem, t }, op.index)),
            ],
          })
        : null,
    ],
  })
}

function BasketPanel({ kind, members, t, onCopy, onClear, onRemove, onAddAll, addAllEnabled }) {
  const approve = kind === 'approve'
  return jsxs('div', {
    className: 'flex flex-col gap-2 rounded-[6px] border border-(--ui-stroke-secondary)/50 bg-(--ui-bg-quaternary)/30 p-2.5',
    children: [
      jsxs('div', {
        className: 'flex items-center gap-1.5',
        children: [
          jsx(approve ? icons.Check : icons.X, { className: cn('size-3.5', approve ? 'text-(--ui-diff-add-foreground)' : 'text-(--ui-diff-remove-foreground)') }),
          jsx('span', { className: 'text-xs font-medium text-(--ui-text-primary)', children: approve ? t('basketApprove') : t('basketReject') }),
          jsx(Badge, { variant: 'muted', size: 'xs', children: String(members.length) }),
          jsx('div', { className: 'flex-1' }),
          jsx(Button, {
            variant: 'ghost', size: 'icon-xs', disabled: !addAllEnabled, onClick: onAddAll,
            'aria-label': t('addAll'), title: t('addAllHint'),
            children: jsx(icons.Plus, { className: 'size-3.5' }),
          }),
        ],
      }),
      members.length === 0
        ? jsx('div', { className: 'text-[0.65rem] leading-4 text-(--ui-text-tertiary)', children: t('basketEmpty') })
        : jsxs('div', {
            className: 'flex flex-col gap-1',
            children: [
              ...members.map(r => jsxs('div', {
                className: 'flex items-center gap-1',
                children: [
                  jsx(Badge, { variant: r.subsystem === 'memory' ? 'default' : 'muted', size: 'xs', children: r.subsystem === 'memory' ? t('filterMemory') : t('filterSkills') }),
                  jsx('span', { className: 'min-w-0 flex-1 truncate font-mono text-[0.65rem] text-(--ui-text-secondary)', children: r.id }),
                  jsx(Button, { variant: 'ghost', size: 'icon-xs', 'aria-label': t('removeMember'), onClick: () => onRemove(r.id), children: jsx(icons.X, { className: 'size-3' }) }),
                ],
              }, r.id)),
            ],
          }),
      jsxs('div', {
        className: 'flex items-center gap-1',
        children: [
          jsx(Button, { variant: 'secondary', size: 'xs', disabled: members.length === 0, onClick: onCopy, children: t('copyPack') }),
          jsx(Button, { variant: 'ghost', size: 'xs', disabled: members.length === 0, onClick: onClear, children: t('clearBasket') }),
        ],
      }),
    ],
  })
}

function PendingTab({ profile, t }) {
  const [filter, setFilter] = useState('all')
  const [sel, setSel] = useState({})
  const query = useBoardQuery(profile, ['pending', 'all'], '/pending?subsystem=all', { refetchInterval: 10000 })
  const allRecords = (query.data && query.data.records) || []
  const records = useMemo(
    () => (filter === 'all' ? allRecords : allRecords.filter(r => r.subsystem === filter)),
    [allRecords, filter],
  )
  useEffect(() => {
    setSel(prev => {
      const ids = new Set(allRecords.map(r => r.id))
      const next = {}
      let changed = false
      for (const k of Object.keys(prev)) {
        if (ids.has(k)) next[k] = prev[k]
        else changed = true
      }
      return changed ? next : prev
    })
  }, [allRecords])
  const toggle = useCallback((id, kind) => {
    setSel(prev => {
      const next = { ...prev }
      if (next[id] === kind) delete next[id]
      else next[id] = kind
      return next
    })
  }, [])
  const clearKind = useCallback(kind => {
    setSel(prev => {
      const next = { ...prev }
      for (const k of Object.keys(next)) if (next[k] === kind) delete next[k]
      return next
    })
  }, [])
  const addAll = useCallback(kind => {
    setSel(prev => {
      const next = { ...prev }
      for (const r of records) next[r.id] = kind
      return next
    })
  }, [records])
  const canAddAll = useMemo(() => ({
    approve: records.some(r => sel[r.id] !== 'approve'),
    reject: records.some(r => sel[r.id] !== 'reject'),
  }), [records, sel])
  const basket = useCallback(kind => allRecords.filter(r => sel[r.id] === kind), [allRecords, sel])
  const copyPack = useCallback(kind => {
    const members = basket(kind)
    if (!members.length) return
    const verb = kind === 'approve' ? 'approve' : 'reject'
    const cmds = []
    for (const sub of ['memory', 'skills']) {
      const ids = members.filter(r => r.subsystem === sub).map(r => r.id)
      cmds.push(...ids.map(id => `/${sub} ${verb} ${id}`))
    }
    navigator.clipboard.writeText(cmds.join('\n')).then(() => {
      if (cmds.length === 1) notifyOk(t('copiedToast', cmds[0]))
      else notifyOk(t('packToast', cmds.length))
    }).catch(e => notifyErr(errText(e)))
  }, [basket, t])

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
          jsx(Button, { variant: 'ghost', size: 'icon-xs', onClick: () => query.refetch(), 'aria-label': t('refresh'), children: jsx(icons.RefreshCw, { className: 'size-3.5' }) }),
        ],
      }),
      jsx('div', {
        className: 'px-4 pb-2 text-[0.65rem] leading-4 text-(--ui-text-quaternary)',
        children: t('decideHint'),
      }),
      jsx(Separator, {}),
      jsxs('div', {
        className: 'flex min-h-0 flex-1',
        children: [
          records.length === 0
            ? jsx('div', { className: 'flex flex-1 items-center justify-center p-6', children: jsx(EmptyState, { title: t('pendingEmpty'), description: t('pendingEmptyHint') }) })
            : jsx('div', {
                className: 'min-h-0 min-w-0 flex-1 divide-y divide-(--ui-stroke-secondary)/40 overflow-auto',
                children: records.map(rec => jsx(RecordRow, { rec, t, sel: sel[rec.id] || null, onToggle: toggle }, rec.id)),
              }),
          jsxs('div', {
            className: 'flex w-[248px] shrink-0 flex-col gap-3 overflow-auto border-l border-(--ui-stroke-secondary)/40 p-3',
            children: [
              jsx(BasketPanel, {
                kind: 'approve', members: basket('approve'), t,
                onCopy: () => copyPack('approve'), onClear: () => clearKind('approve'), onRemove: id => toggle(id, 'approve'),
                onAddAll: () => addAll('approve'), addAllEnabled: canAddAll.approve,
              }),
              jsx(BasketPanel, {
                kind: 'reject', members: basket('reject'), t,
                onCopy: () => copyPack('reject'), onClear: () => clearKind('reject'), onRemove: id => toggle(id, 'reject'),
                onAddAll: () => addAll('reject'), addAllEnabled: canAddAll.reject,
              }),
            ],
          }),
        ],
      }),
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
      if (res.staged) notifyWarn(t('stagedToast', res.pending_id))
      else notifyOk(t('savedToast'))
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
        if (res.staged) notifyWarn(t('stagedToast', res.pending_id))
        else notifyOk(t('savedToast'))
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

function SkillDetail({ skill, profile, t, onChanged }) {
  const [file, setFile] = useState('SKILL.md')
  const [mode, setMode] = useState('source') // source | preview | edit
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [ask, confirmNode] = useConfirm()
  const fileQuery = useBoardQuery(profile, ['skill-file', skill.name, file],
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
      if (res.staged) notifyWarn(t('stagedToast', res.pending_id))
      else notifyOk(t('savedToast'))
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
        if (res.staged) notifyWarn(t('stagedToast', res.pending_id))
        else notifyOk(t('savedToast'))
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
          !skill.archived
            ? jsx(Button, {
                variant: 'destructiveOutline', size: 'xs',
                onClick: () => skillAction('delete', { title: t('confirmDeleteSkill', skill.name), description: t('deleteSkillHint'), confirmLabel: t('delete'), destructive: true }),
                children: t('delete'),
              })
            : null,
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
      if (res.staged) notifyWarn(t('stagedToast', res.pending_id))
      else notifyOk(t('savedToast'))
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
        ? jsx(SkillDetail, { skill: current, profile, t, onChanged: () => setSelected(null) }, current.name)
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

  const doRestore = useCallback(() => {
    if (!selected) return
    return async () => {
      const res = await rest('/history/restore', { method: 'POST', body: { source: selected.source, id: selected.id } })
      if (!res.ok) {
        if (res.error === 'changed_since' || res.error === 'missing_after_state' || res.error === 'incompatible_restore') notifyWarn(t('incompatibleRestore'))
        else notifyErr(res.error || res.message || t('saveFailed'))
        invalidateAll()
        return
      }
      if (res.staged) notifyWarn(t('stagedToast', res.pending_id))
      else notifyOk(t('restoredToast'))
      invalidateAll()
    }
  }, [selected, t])

  const onRestore = useCallback(() => {
    ask({
      title: t('confirmRestore'),
      description: t('restoreHint'),
      confirmLabel: t('restoreVersion'),
      destructive: true,
      onConfirm: doRestore(),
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
                      (diff.restore_blockers || []).length
                        ? jsx('div', {
                            className: 'px-4 pb-2 text-[0.68rem] text-(--ui-text-tertiary)',
                            children: t('restoreBlocked') + ' ' + diff.restore_blockers.join('; '),
                          })
                        : null,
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

function GateRow({ label, hint, on, command, t }) {
  return jsx(Tip, {
    label: hint,
    children: jsxs('div', {
      className: 'flex items-center gap-1.5',
      children: [
        jsx(Badge, { variant: on ? 'default' : 'muted', size: 'xs', children: on ? t('gateOn') : t('gateOff') }),
        jsx('span', { className: 'text-[0.68rem] text-(--ui-text-secondary)', children: label }),
        jsx(Button, { variant: 'ghost', size: 'xs', 'aria-label': t('copyGateCmd'), onClick: () => copyCommand(command, t), children: t('copyCmd') }),
      ],
    }),
  })
}

function BoardHeader({ profile, overview, pendingTotal, onPending, t }) {
  const gates = (overview && overview.gates) || {}
  const reviewOn = !!(overview && overview.background_review)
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
        ],
      }),
      // The window controls sit fixed over the top-right corner, so right-aligned actions stay off the first row.
      jsxs('div', {
        className: 'flex flex-wrap items-center gap-4',
        children: [
          jsx(GateRow, { label: t('gateMemory'), hint: t('gateHint'), on: !!gates.memory, command: gates.memory ? '/memory approval off' : '/memory approval on', t }),
          jsx(GateRow, { label: t('gateSkills'), hint: t('gateHint'), on: !!gates.skills, command: gates.skills ? '/skills approval off' : '/skills approval on', t }),
          jsx(GateRow, { label: t('gateReview'), hint: t('gateReviewHint'), on: reviewOn, command: 'hermes config set auxiliary.background_review.enabled ' + (reviewOn ? 'false' : 'true'), t }),
          jsx('div', { className: 'flex-1' }),
          pendingTotal > 0 ? jsx(Button, {
            variant: 'ghost', size: 'xs', onClick: onPending,
            className: 'gap-1.5 text-(--ui-diff-remove-foreground)',
            'aria-label': t('pendingBadgeHint', pendingTotal), title: t('pendingBadgeHint', pendingTotal),
            children: jsxs(Fragment, { children: [
              jsx('span', { className: 'size-1.5 rounded-full bg-(--ui-diff-remove-foreground)' }),
              jsxs('span', { className: 'text-[0.68rem] font-medium', children: [String(pendingTotal), ' ', t('pendingBadge')] }),
            ] }),
          }) : null,
          jsx(Button, { variant: 'ghost', size: 'icon-xs', onClick: () => invalidateAll(), 'aria-label': t('refresh'), children: jsx(icons.RefreshCw, { className: 'size-3.5' }) }),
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
      jsx(BoardHeader, { profile, overview: overview.data, pendingTotal, onPending: () => switchTab('pending'), t }),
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
  return jsx('button', {
    type: 'button',
    title: t('pendingTotal', n),
    className: cn('inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] transition-colors', n > 0 ? 'text-(--ui-warm)' : 'text-(--ui-text-tertiary)'),
    onClick: () => host.navigate(ROUTE),
    children: jsxs(Fragment, { children: [jsx(icons.Brain, { className: 'size-3' }), String(n)] }),
  })
}

// ------------------------------------------------------------------ strings

const ZH = {
  navLabel: '记忆与技能',
  pageTitle: '记忆与技能看板',
  tabPending: '待批准',
  tabMemory: '记忆',
  tabSkills: '技能',
  tabHistory: '历史',
  gateMemory: '记忆门禁',
  gateSkills: '技能门禁',
  gateReview: '后台学习',
  gateHint: '开启后代理写入先暂存；决定在聊天用命令完成，复制命令可切换门禁',
  gateReviewHint: '回合结束后的自动记忆与技能整理',
  gateOn: '开',
  gateOff: '关',
  copyCmd: '复制命令',
  copyGateCmd: '复制切换门禁的命令',
  refresh: '刷新',
  expand: '展开',
  pendingEmpty: '没有待批准的写入',
  pendingEmptyHint: '开启门禁后，代理的记忆与技能写入会出现在这里',
  filterAll: '全部',
  filterMemory: '记忆',
  filterSkills: '技能',
  driftChanged: '条目已变化',
  driftGone: '目标已不存在',
  driftBadge: '与当前不符',
  driftHint: '锚定原文与当前记忆不符：建议在聊天拒绝该记录，让代理重做',
  budgetBadge: '超字符预算',
  currentEntry: '当前实际条目',
  decideHint: '审批决定在 Hermes 聊天或命令行完成：勾选入篮、一键复制命令包后粘贴发送；看板只负责审查与编辑。',
  copyApprove: '复制批准命令',
  copyReject: '复制拒绝命令',
  addApprove: '放入批准篮',
  addReject: '放入拒绝篮',
  addAll: '全部入篮',
  addAllHint: '把当前列表的全部记录放入此篮；命令仍由你粘贴发送',
  basketApprove: '批准篮',
  basketReject: '拒绝篮',
  basketEmpty: '在记录上勾选，放入此篮',
  copyPack: '复制命令包',
  clearBasket: '清空',
  removeMember: '移出篮子',
  packToast: n => `已复制 ${n} 条命令：粘贴到聊天后逐条发送`,
  pendingBadge: '待批准',
  pendingBadgeHint: n => `${n} 条记忆或技能写入待批准：点开待批准页审查，复制命令后逐条发送`,
  copiedToast: cmd => `已复制：${cmd}`,
  stagedToast: id => `门禁开启：已暂存为待批 ${id}，请在聊天用对应 approve 命令批准`,
  opsReadHint: '只读审查：操作明细与 diff',
  originAuto: '后台自动',
  originForeground: '前台',
  destructiveBadge: '含删除',
  unpinnedBadge: '目标失锚',
  opsCount: n => `${n} 个操作`,
  opLabel: (i, n) => `操作 ${i}/${n}`,
  dependsOn: n => `依赖操作 ${n} 的新建`,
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
  delete: '删除',
  files: '文件',
  sourceView: '源码',
  previewView: '预览',
  editFile: '编辑文件',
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
  restoreBlocked: '不可恢复：',
  confirmRestore: '按快照重建涉及的目标，确定？',
  restoreHint: '把涉及目标还原到变更前快照；此后已有新变更则拒绝恢复。门禁开启时先暂存待批',
  incompatibleRestore: '与当前状态不兼容：快照之后已有新变更、删除或无法精确恢复的成员，整单恢复被拒绝',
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
  tabPending: 'Pending',
  tabMemory: 'Memory',
  tabSkills: 'Skills',
  tabHistory: 'History',
  gateMemory: 'Memory gate',
  gateSkills: 'Skill gate',
  gateReview: 'Background review',
  gateHint: 'When on, agent writes stage first; decide in chat with commands. Copy a command to flip the gate',
  gateReviewHint: 'End-of-turn automatic memory and skill review',
  gateOn: 'on',
  gateOff: 'off',
  copyCmd: 'Copy cmd',
  copyGateCmd: 'Copy the command that flips this gate',
  refresh: 'Refresh',
  expand: 'Expand',
  pendingEmpty: 'No pending writes',
  pendingEmptyHint: 'With a gate on, agent memory and skill writes appear here',
  filterAll: 'All',
  filterMemory: 'Memory',
  filterSkills: 'Skills',
  driftChanged: 'entry changed',
  driftGone: 'target gone',
  driftBadge: 'incompatible',
  driftHint: 'Pinned text no longer matches live memory: reject it in chat and let the agent redo.',
  budgetBadge: 'over char budget',
  currentEntry: 'current live entry',
  decideHint: 'Decisions stay on Hermes surfaces: tick records into a basket, copy the pack, paste and send in chat or CLI. The board only reviews and edits.',
  copyApprove: 'Copy approve command',
  copyReject: 'Copy reject command',
  addApprove: 'Add to approve basket',
  addReject: 'Add to reject basket',
  addAll: 'Add all',
  addAllHint: 'Put every record in the current list into this basket; you still paste and send the commands',
  basketApprove: 'Approve basket',
  basketReject: 'Reject basket',
  basketEmpty: 'Tick records to add them here',
  copyPack: 'Copy command pack',
  clearBasket: 'Clear',
  removeMember: 'Remove from basket',
  packToast: n => `Copied ${n} commands: paste in chat and send one by one`,
  pendingBadge: 'pending',
  pendingBadgeHint: n => `${n} memory or skill writes await approval: open the Pending tab, review, then copy and send one command per message`,
  copiedToast: cmd => `Copied: ${cmd}`,
  stagedToast: id => `Gate on: staged as pending ${id}; approve it in chat with the matching approve command`,
  opsReadHint: 'Read-only review: operations and diffs',
  originAuto: 'Auto',
  originForeground: 'Foreground',
  destructiveBadge: 'Destructive',
  unpinnedBadge: 'Unpinned',
  opsCount: n => `${n} ops`,
  opLabel: (i, n) => `Op ${i}/${n}`,
  dependsOn: n => `Depends on op ${n} create`,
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
  delete: 'Delete',
  files: 'Files',
  sourceView: 'Source',
  previewView: 'Preview',
  editFile: 'Edit file',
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
  restoreBlocked: 'Not restorable: ',
  confirmRestore: 'Rebuild the touched targets from the snapshot. Continue?',
  restoreHint: 'Touched targets go back to their before snapshot; newer changes refuse the restore. With a gate on it stages first',
  incompatibleRestore: 'Incompatible record: newer changes, deletions, or members that cannot be restored exactly exist; the whole restore is refused',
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
  description: 'Review staged writes, edit via published tool paths, restore with conflict checks',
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
        id: 'chip',
        area: 'statusBar.right',
        order: 125,
        render: () => jsx(StatusChip, {}),
      },
    ])

    // Nav and palette labels are read at registration time: re-register them
    // whenever the app locale changes so they never strand in one language.
    const registerLabels = () => ctx.registerMany([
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
    ])
    let disposeLabels = registerLabels()
    ctx.i18n.onLocaleChange(() => {
      disposeLabels()
      disposeLabels = registerLabels()
    })

    // End of a turn is when background review stages writes: refresh then.
    ctx.onEvent('message.complete', () => invalidateAll())
    ctx.onDispose(() => { CTX = null })
  },
}