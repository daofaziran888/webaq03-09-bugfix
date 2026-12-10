import type { EntryRow } from './types'

// 交付台账与业务记录分开持久化：分析清单一旦发起交付，就冻结成一份不可改写的快照，
// 之后页面上的筛选输入、登记补填或另一页的更正都只能产生新的交付，不会回写旧交付的领取记录。

export type DeliveryStatus =
  | '待下载'
  | '已交付'
  | '下载中断'
  | '已领取'
  | '待补说明'
  | '已接收'
  | '已失效'

export interface DeliveryCheck {
  id: string
  type: string
  triggerModule: string
  targetModule: string
  summary: string
  detail: string
  ok: boolean
  affectedRowIds: number[]
  affectedCount: number
}

export interface DeliveryRowSnapshot {
  id: number
  fingerprint: string
  sampleNo: string
  analysisNo: string
  row: EntryRow
}

export interface DeliveryEvidenceEntry {
  rowId: number
  analysisNo: string
  sampleNo: string
  /** 本次交付冻结时该记录的明确复核依据 */
  basis: string
  /** 共享检查项 id，对应 Delivery.checks */
  checkIds: string[]
  executed: boolean
  executedAt?: string
}

export interface DeliveryDownloadState {
  state: '未下载' | '已下载' | '中断'
  attempts: number
  updatedAt?: string
  fileDigest?: string
  interruptedReason?: string
}

export interface DeliveryClaim {
  at: string
  by: string
  mode: '领取' | '保留待补'
  sourceDigest: string
  evidenceDigest: string
  fileDigest: string
  rowCount: number
  rowIds: number[]
  sampleNos: string[]
  analysisNos: string[]
}

export interface DeliverySupplement {
  id: string
  analysisNo: string
  note: string
  approved: boolean
  addedAt: string
  addedBy: string
  resolvedAt?: string
  resolutionNote?: string
}

export type ReceiptMode = '直接接收' | '补充后接收' | '冻结快照接收'

export interface DeliveryReceipt {
  id: string
  at: string
  by: string
  mode: ReceiptMode
  sourceDigest: string
  evidenceDigest: string
  fileDigest: string
  rowIds: number[]
  sampleNos: string[]
  analysisNos: string[]
  supplementIds: string[]
  /** 收件时原交付与当前业务记录已有差异，收件依据仍完全取冻结快照 */
  frozenSnapshot: boolean
  staleRowIds: number[]
}

export interface Delivery {
  id: string
  module: string
  entity: string
  fields: string[]
  createdAt: string
  createdBy: string
  filters: Record<string, string>
  queryLabel: string
  rows: DeliveryRowSnapshot[]
  checks: DeliveryCheck[]
  evidence: DeliveryEvidenceEntry[]
  sourceDigest: string
  evidenceDigest: string
  status: DeliveryStatus
  download: DeliveryDownloadState
  claim: DeliveryClaim | null
  receipts: DeliveryReceipt[]
  supplements: DeliverySupplement[]
  /** 最近一次核对时发现的差异行，仅作提示，不改变冻结快照 */
  staleRowIds: number[]
  notes: string[]
  supersededBy?: string
}

export interface DeliveryStaleness {
  changedRowIds: number[]
  missingRowIds: number[]
  stale: boolean
}

// =====================================================
// 持久化
// =====================================================

const STORAGE_KEY = 'lab-analysis-desk:deliveries'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function readStorage(): Delivery[] {
  if (typeof window === 'undefined' || !window.localStorage) {
    return []
  }
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as Delivery[]
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

let cache: Delivery[] | null = null

export function allDeliveries(): Delivery[] {
  if (cache === null) {
    cache = readStorage()
  }
  return cache
}

export function listDeliveries(moduleKey?: string): Delivery[] {
  const rows = allDeliveries()
  const filtered = moduleKey ? rows.filter((item) => item.module === moduleKey) : rows
  return clone(filtered).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export function getDelivery(id: string): Delivery | undefined {
  return allDeliveries().find((item) => item.id === id)
}

export function saveDeliveries(next: Delivery[]): void {
  cache = next
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  }
}

export function persistDelivery(delivery: Delivery): void {
  const rows = allDeliveries()
  const index = rows.findIndex((item) => item.id === delivery.id)
  saveDeliveries(index >= 0 ? rows.map((item) => (item.id === delivery.id ? delivery : item)) : [...rows, delivery])
}

export function resetDeliveries(moduleKey?: string): void {
  if (!moduleKey) {
    saveDeliveries([])
    return
  }
  saveDeliveries(allDeliveries().filter((item) => item.module !== moduleKey))
}

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) cache = null
  })
}

export function deliveryStorageKey(): string {
  return STORAGE_KEY
}

// =====================================================
// 稳定摘要：文件、清单和复核依据都用同一套摘要互相核对
// =====================================================

function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export function stableStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export function digest(value: unknown): string {
  const text = typeof value === 'string' ? value : stableStringify(value)
  return `${fnv1a(text)}${fnv1a(`salt:${text}`)}`
}

export function rowFingerprint(row: EntryRow): string {
  return digest(row)
}
