import type { FileEntrySortDirection, FileEntrySortKey } from './file-entry-sort.js'

export function FileSortColumn({ label, sortKey, current, onSort }: {
  label: string
  sortKey: FileEntrySortKey
  current: { key: FileEntrySortKey; direction: FileEntrySortDirection }
  onSort(key: FileEntrySortKey): void
}): JSX.Element {
  const active = current.key === sortKey
  return <span className="dsh-ssh-file-sort-column" role="columnheader" aria-sort={active ? (current.direction === 'asc' ? 'ascending' : 'descending') : 'none'}><button type="button" onClick={() => onSort(sortKey)}>{label}<svg className={active ? 'is-active' : ''} viewBox="0 0 12 12" aria-hidden="true"><path d="m3.5 5 2.5 2.5L8.5 5" transform={current.direction === 'desc' ? undefined : 'rotate(180 6 6)'} /></svg></button></span>
}
