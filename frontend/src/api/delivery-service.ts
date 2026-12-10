/**
 * 分析清单交付与复核收件
 *
 * 一套材料 = 分析清单（本次查询命中的记录）+ 随附的复核依据（本次执行的跨模块检查）。
 * 成套交付一旦发起，清单范围、记录快照和复核依据全部冻结：
 * - 页面上的筛选输入、登记补填只影响下一次查询，不会回写已交付材料；
 * - 下载的文件由冻结快照生成，并用摘要与清单、依据互相核对；
 * - 出件席（复核席）只能凭原交付登记收件，收件事实同时记录文件摘要与依据摘要；
 * - 领取后另一页新增的复核说明不改变原说明和分析，接收方可以按原领件直接收件，
 *   也可以保留领件待办、等补说明核对后再收件；等待期间不能推进到已接收。
 */

import { listRows } from '@/data/local-store'
import {
  type Delivery,
  type DeliveryCheck,
  type DeliveryClaim,
  type DeliveryEvidenceEntry,
  type DeliveryRowSnapshot,
  type DeliverySupplement,
  type ReceiptMode,
  digest,
  getDelivery,
  persistDelivery,
  rowFingerprint,
} from '@/data/delivery'
import { moduleMeta } from '@/data/modules'
import { runAllChecks } from '@/domain/cross-module'
import type { EntryRow } from '@/data/types'
import type { RowSource } from '@/domain/cross-module'

export interface ServiceResult {
  ok: boolean
  message: string
  delivery?: Delivery
}

const DEFAULT_OPERATOR = '质量员'
const REVIEW_OPERATOR = '复核席'

function now(): string {
  return new Date().toISOString()
}

function newId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1000)
    .toString(16)
    .padStart(2, '0')}`
}

function rowMatches(row: EntryRow, filters: Record<string, string>): boolean {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  return pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim()))
}

function queryLabel(filters: Record<string, string>): string {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (!pairs.length) return '全部记录'
  return pairs.map(([field, value]) => `${field}=${value.trim()}`).join(' · ')
}

function basisForRow(
  row: EntryRow,
  checks: DeliveryCheck[],
  checkIds: string[],
): string {
  const analysisNo = String(row['方法编号'] ?? `#${row.id}`)
  const sampleNo = String(row['样品编号'] ?? '')
  const linked = checks.filter((check) => checkIds.includes(check.id))
  const failed = linked.filter((check) => !check.ok)
  const abnormal = Boolean(row.abnormal)

  const parts: string[] = [`记录 ${analysisNo}`]
  if (sampleNo) parts.push(`样品 ${sampleNo}`)
  parts.push(`检测值 ${String(row['检测值'] ?? '—')}`)
  parts.push(`状态 ${String(row.status)}`)
  if (abnormal && failed.length) {
    parts.push(`异常：${failed.map((check) => check.summary).join('；')}`)
  } else if (failed.length) {
    parts.push(`跨模块检查：${failed.map((check) => check.summary).join('；')}`)
  } else if (linked.length) {
    parts.push('跨模块检查通过')
  } else {
    parts.push('随原记录一并复核')
  }
  return parts.join(' | ')
}

function checkEvidence(
  checks: DeliveryCheck[],
  snapshot: DeliveryRowSnapshot[],
): DeliveryEvidenceEntry[] {
  const analyses = snapshot.map((item) => item.row)
  const analysisSamples = new Set(analyses.map((row) => String(row['样品编号'] ?? '')))
  const analysisNos = new Set(analyses.map((row) => String(row['方法编号'] ?? '')))

  const evidence: DeliveryEvidenceEntry[] = analyses.map((row) => {
    const analysisNo = String(row['方法编号'] ?? `#${row.id}`)
    const sampleNo = String(row['样品编号'] ?? '')
    const linked = checks.filter((check) => {
      if (check.targetModule === 'analysis') {
        return check.affectedRowIds.includes(Number(row.id))
      }
      if (check.triggerModule === 'qc') {
        return analysisNos.has(analysisNo) || analysisSamples.has(sampleNo)
      }
      return false
    })
    return {
      rowId: Number(row.id),
      analysisNo,
      sampleNo,
      basis: '',
      checkIds: linked.map((check) => check.id),
      executed: true,
    }
  })

  for (const item of evidence) {
    const row = analyses.find((candidate) => Number(candidate.id) === item.rowId)!
    item.basis = basisForRow(row, checks, item.checkIds)
  }

  // 本次执行但没有落到具体分析行的检查项，仍作为随附依据列出，供复核经办核对
  const covered = new Set(evidence.flatMap((item) => item.checkIds))
  for (const check of checks) {
    if (covered.has(check.id)) continue
    evidence.push({
      rowId: 0,
      analysisNo: '',
      sampleNo: '',
      basis: `随附依据：${check.summary}`,
      checkIds: [check.id],
      executed: true,
    })
  }

  return evidence
}

/** 发起交付：冻结本次查询的清单与本次执行的复核依据 */
export interface IssueOptions {
  /** 本次实际查询命中的记录 id；传了就按这次核查的快照冻结，不再回读后续改动 */
  rowIds?: number[]
  /** 页面实际查询的筛选条件（仅用于核对，不参与取数） */
  queryLabel?: string
}

export function issueDelivery(
  moduleKey: string,
  filters: Record<string, string> = {},
  operator = DEFAULT_OPERATOR,
  options: IssueOptions = {},
): ServiceResult {
  const meta = moduleMeta(moduleKey)
  const frozenFilters = Object.fromEntries(
    Object.entries(filters)
      .map(([field, value]) => [field, String(value).trim()] as const)
      .filter(([, value]) => value !== ''),
  )
  const allowed = options.rowIds ? new Set(options.rowIds.map(Number)) : null
  const rows = listRows(moduleKey).filter(
    (row) => rowMatches(row, frozenFilters) && (!allowed || allowed.has(Number(row.id))),
  )
  if (!rows.length) {
    return { ok: false, message: '本次查询没有命中的记录，不能发起交付' }
  }

  // 交付的清单范围即本次查询区间；复核依据也在同一区间上核对，保证清单与证据同源。
  const source: RowSource = (key) => (key === moduleKey ? rows : listRows(key))

  const result = runAllChecks(source)
  const rangeIds = new Set(rows.map((row) => Number(row.id)))
  const checks: DeliveryCheck[] = result.checks.map((check) => ({
    id: check.id,
    type: check.type,
    triggerModule: check.triggerModule,
    targetModule: check.targetModule,
    summary: check.summary,
    detail: check.detail,
    ok: check.ok,
    affectedRowIds:
      check.targetModule === moduleKey
        ? check.affectedRowIds.filter((id) => rangeIds.has(Number(id)))
        : check.affectedRowIds,
    affectedCount:
      check.targetModule === moduleKey
        ? check.affectedRowIds.filter((id) => rangeIds.has(Number(id))).length
        : check.affectedRowIds.length,
  }))

  const snapshots: DeliveryRowSnapshot[] = rows.map((row) => ({
    id: Number(row.id),
    fingerprint: rowFingerprint(row),
    sampleNo: String(row['样品编号'] ?? ''),
    analysisNo: String(row['方法编号'] ?? row['分析编号'] ?? row['曲线编号'] ?? `#${row.id}`),
    row: { ...row },
  }))

  const evidence = moduleKey === 'analysis' ? checkEvidence(checks, snapshots) : []
  const evidenceDigest = digest(evidence.map((item) => ({
    rowId: item.rowId,
    analysisNo: item.analysisNo,
    sampleNo: item.sampleNo,
    basis: item.basis,
    checkIds: item.checkIds,
  })))
  const sourceDigest = digest(snapshotLedger(snapshots))

  const delivery: Delivery = {
    id: newId('DLV'),
    module: moduleKey,
    entity: meta.entity,
    fields: meta.fields,
    createdAt: now(),
    createdBy: operator,
    filters: frozenFilters,
    queryLabel: queryLabel(frozenFilters),
    rows: snapshots,
    checks,
    evidence,
    sourceDigest,
    evidenceDigest,
    status: '待下载',
    download: { state: '未下载', attempts: 0 },
    claim: null,
    receipts: [],
    supplements: [],
    staleRowIds: [],
    notes: [],
  }
  persistDelivery(delivery)
  return {
    ok: true,
    message: `已发起交付 ${delivery.id}：${snapshots.length} 条记录，依据 ${checks.length} 项检查（${evidence.length} 条复核依据）`,
    delivery,
  }
}

function snapshotLedger(snapshots: DeliveryRowSnapshot[]): unknown[] {
  return snapshots.map((item) => ({
    id: item.id,
    fingerprint: item.fingerprint,
    sampleNo: item.sampleNo,
    analysisNo: item.analysisNo,
  }))
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export interface DeliveryFile {
  filename: string
  content: string
  fileDigest: string
  sourceDigest: string
  evidenceDigest: string
  rowIds: number[]
  sampleNos: string[]
  analysisNos: string[]
}

/** 由冻结快照生成交付文件；不回读页面筛选或后续改动 */
export function buildDeliveryFile(delivery: Delivery): DeliveryFile {
  const header = [
    'id',
    ...delivery.fields,
    '当前状态',
    '复核依据',
    '分析清单摘要',
    '复核依据摘要',
  ]
  const lines: string[] = [header.map(csvCell).join(',')]
  for (const item of delivery.rows) {
    const evidence = delivery.evidence.find(
      (entry) => entry.rowId === item.id && entry.analysisNo === item.analysisNo,
    )
    const basis = evidence?.basis ?? ''
    lines.push(
      [
        item.id,
        ...delivery.fields.map((field) => item.row[field] ?? ''),
        item.row.status ?? '',
        basis,
        delivery.sourceDigest,
        delivery.evidenceDigest,
      ]
        .map(csvCell)
        .join(','),
    )
  }
  lines.push('', csvCell('交付编号') + ',' + csvCell(delivery.id))
  lines.push(csvCell('交付查询') + ',' + csvCell(delivery.queryLabel))
  lines.push(csvCell('分析清单摘要') + ',' + csvCell(delivery.sourceDigest))
  lines.push(csvCell('复核依据摘要') + ',' + csvCell(delivery.evidenceDigest))

  const content = `﻿${lines.join('\n')}`
  return {
    filename: `${delivery.module}-delivery-${delivery.id}.csv`,
    content,
    fileDigest: digest(content),
    sourceDigest: delivery.sourceDigest,
    evidenceDigest: delivery.evidenceDigest,
    rowIds: delivery.rows.map((item) => item.id),
    sampleNos: delivery.rows.map((item) => item.sampleNo),
    analysisNos: delivery.rows.map((item) => item.analysisNo),
  }
}

/** 保存前开始下载：记录尝试次数，保存失败则留下「下载中断」可重试 */
export function beginDownload(id: string): ServiceResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  if (delivery.status === '已接收' || delivery.status === '已失效') {
    return { ok: false, message: `交付 ${id} 当前为「${delivery.status}」，不能再下载` }
  }
  delivery.download = {
    ...delivery.download,
    state: '未下载',
    attempts: delivery.download.attempts + 1,
    interruptedReason: undefined,
    updatedAt: now(),
  }
  persistDelivery(delivery)
  return { ok: true, message: `交付 ${id} 开始下载（第 ${delivery.download.attempts} 次）`, delivery }
}

export function completeDownload(id: string, file: DeliveryFile): ServiceResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  if (file.sourceDigest !== delivery.sourceDigest || file.evidenceDigest !== delivery.evidenceDigest) {
    interruptDownload(id, '文件摘要与交付快照不一致')
    return { ok: false, message: '文件摘要与交付快照不一致，已标记下载中断' }
  }
  delivery.download = {
    ...delivery.download,
    state: '已下载',
    fileDigest: file.fileDigest,
    updatedAt: now(),
    interruptedReason: undefined,
  }
  delivery.status = '已交付'
  persistDelivery(delivery)
  return { ok: true, message: `交付 ${id} 文件已保存`, delivery }
}

export function interruptDownload(id: string, reason = '下载在保存前中断'): ServiceResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  delivery.download = {
    ...delivery.download,
    state: '中断',
    interruptedReason: reason,
    updatedAt: now(),
  }
  delivery.status = '下载中断'
  persistDelivery(delivery)
  return { ok: false, message: `交付 ${id} ${reason}，可凭原办理重试`, delivery }
}

/** 出件席领取：核对文件与本次交付是同一份资料 */
export function claimDelivery(
  id: string,
  incoming?: { sourceDigest?: string; evidenceDigest?: string; fileDigest?: string },
  operator = REVIEW_OPERATOR,
): ServiceResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  if (delivery.status === '已接收') {
    return { ok: false, message: `交付 ${id} 已接收，不能重复领取` }
  }
  if (delivery.status === '已失效') {
    return { ok: false, message: `交付 ${id} 已失效，请回到原交付重新办理` }
  }
  if (delivery.download.state !== '已下载' || !delivery.download.fileDigest) {
    return { ok: false, message: `交付 ${id} 尚未成功保存文件，不能领取` }
  }
  const mismatch = pickMismatch(delivery, incoming)
  if (mismatch) {
    return { ok: false, message: `收到的文件与查询页对象对不上（${mismatch}），请从本次交付重新打开检查明细` }
  }

  if (delivery.claim) {
    // 已领取但未办结：允许重试，不覆盖既有领取记录
    if (delivery.status === '待补说明') {
      return { ok: true, message: `交付 ${id} 原有领件待补说明，可继续使用`, delivery }
    }
    return { ok: false, message: `交付 ${id} 已由 ${delivery.claim.by} 领取，不能改写领取记录` }
  }

  const claim: DeliveryClaim = {
    at: now(),
    by: operator,
    mode: '领取',
    sourceDigest: delivery.sourceDigest,
    evidenceDigest: baseEvidenceDigest(delivery),
    fileDigest: delivery.download.fileDigest,
    rowCount: delivery.rows.length,
    rowIds: delivery.rows.map((item) => item.id),
    sampleNos: delivery.rows.map((item) => item.sampleNo),
    analysisNos: delivery.rows.map((item) => item.analysisNo),
  }
  delivery.claim = claim
  delivery.status = '已领取'
  persistDelivery(delivery)
  return {
    ok: true,
    message: `交付 ${id} 已领取：${claim.rowCount} 条记录，文件 ${shortDigest(claim.fileDigest)}，依据 ${shortDigest(claim.evidenceDigest)}`,
    delivery,
  }
}

function pickMismatch(
  delivery: Delivery,
  incoming?: { sourceDigest?: string; evidenceDigest?: string; fileDigest?: string },
): string | null {
  if (!incoming) return null
  if (incoming.sourceDigest && incoming.sourceDigest !== delivery.sourceDigest) {
    return '分析清单摘要不一致'
  }
  if (incoming.evidenceDigest && incoming.evidenceDigest !== delivery.evidenceDigest) {
    return '复核依据摘要不一致'
  }
  if (incoming.fileDigest && delivery.download.fileDigest && incoming.fileDigest !== delivery.download.fileDigest) {
    return '文件摘要与本次交付不一致'
  }
  return null
}

function shortDigest(value: string | undefined): string {
  return value ? value.slice(0, 12) : '—'
}

/** 原交付随附的复核依据（冻结集合）摘要 */
function baseEvidenceDigest(delivery: Delivery): string {
  return digest(delivery.evidence.map((item) => ({
    rowId: item.rowId,
    analysisNo: item.analysisNo,
    sampleNo: item.sampleNo,
    basis: item.basis,
    checkIds: item.checkIds,
  })))
}

/** 原依据 + 本次交付中已核对的新增说明 */
function currentEvidenceDigestOf(delivery: Delivery): string {
  return digest([
    ...delivery.evidence.map((item) => ({
      rowId: item.rowId,
      analysisNo: item.analysisNo,
      sampleNo: item.sampleNo,
      basis: item.basis,
      checkIds: item.checkIds,
    })),
    ...delivery.supplements.map((item) => ({
      id: item.id,
      analysisNo: item.analysisNo,
      note: item.note,
      approved: item.approved,
      resolvedAt: item.resolvedAt ?? '',
    })),
  ])
}

/** 领取后另一页新增一份复核说明：原说明和分析仍有效，新说明待核对 */
export function addSupplement(
  id: string,
  analysisNo: string,
  note: string,
  operator = DEFAULT_OPERATOR,
): ServiceResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  if (delivery.status === '已接收' || delivery.status === '已失效') {
    return { ok: false, message: `交付 ${id} 当前为「${delivery.status}」，不能再补说明` }
  }
  if (!delivery.rows.some((item) => item.analysisNo === analysisNo)) {
    return { ok: false, message: `交付 ${id} 中没有分析 ${analysisNo}，补说明不能更换样品` }
  }
  const supplement: DeliverySupplement = {
    id: newId('SUP'),
    analysisNo,
    note,
    approved: true,
    addedAt: now(),
    addedBy: operator,
  }
  delivery.supplements = [...delivery.supplements, supplement]
  persistDelivery(delivery)
  return {
    ok: true,
    message: `交付 ${id} 新增复核说明 ${supplement.id}（分析 ${analysisNo}），待质量员核对`,
    delivery,
  }
}

/** 质量员核对新增说明：确认后补说明进入本次交付的依据 */
export function resolveSupplement(
  id: string,
  supplementId: string,
  note = '已核对，说明与原有分析一致',
  operator = DEFAULT_OPERATOR,
): ServiceResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  const supplement = delivery.supplements.find((item) => item.id === supplementId)
  if (!supplement) return { ok: false, message: `交付 ${id} 中没有说明 ${supplementId}` }
  if (supplement.resolvedAt) {
    return { ok: false, message: `说明 ${supplementId} 已核对，不能重复确认` }
  }
  supplement.resolvedAt = now()
  supplement.resolutionNote = note
  delivery.evidenceDigest = currentEvidenceDigestOf(delivery)
  if (delivery.status === '待补说明') {
    delivery.status = '已领取'
  }
  persistDelivery(delivery)
  return { ok: true, message: `说明 ${supplementId} 已核对，复核席可接收`, delivery }
}

/** 复核席保留原领件待办：等质量员核对新增说明后再接收 */
export function holdClaim(id: string, operator = REVIEW_OPERATOR): ServiceResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  if (!delivery.claim) return { ok: false, message: `交付 ${id} 还没有领取记录，不能保留待办` }
  if (delivery.receipts.length) return { ok: false, message: `交付 ${id} 已接收，不能保留待办` }
  if (!delivery.supplements.length) {
    return { ok: false, message: `交付 ${id} 没有新增说明，原领件可直接接收` }
  }
  delivery.status = '待补说明'
  persistDelivery(delivery)
  return {
    ok: true,
    message: `交付 ${id} 已保留原领件待办，待质量员核对新增说明后再接收`,
    delivery,
  }
}

export interface ReceiptInput {
  mode?: 'direct' | 'supplement' | 'frozen'
  sourceDigest?: string
  evidenceDigest?: string
  fileDigest?: string
  operator?: string
}

/** 复核席接原领件登记收件；收件事实来自实际文件与本次复核 */
export function receiveDelivery(id: string, input: ReceiptInput = {}): ServiceResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  const claim = delivery.claim
  if (!claim) return { ok: false, message: `交付 ${id} 还没有领取记录，不能接收` }
  if (delivery.receipts.length) {
    return { ok: false, message: `交付 ${id} 已登记收件，不能重复接收` }
  }
  if (delivery.status === '已失效') {
    return { ok: false, message: `交付 ${id} 已失效，请从原交付重新办理` }
  }

  const pending = delivery.supplements.filter((item) => item.approved && !item.resolvedAt)
  // 保留原领件待办后，新增说明核对完成前不能推进到已接收
  if (delivery.status === '待补说明') {
    return {
      ok: false,
      message: pending.length
        ? `交付 ${id} 保留原领件待办，新增说明 ${pending.map((item) => item.id).join('、')} 尚未核对，复核席不能推进到已接收`
        : `交付 ${id} 仍在等补说明，复核席不能推进到已接收`,
    }
  }

  const mode: ReceiptMode = input.mode === 'supplement'
    ? '补充后接收'
    : input.mode === 'frozen'
      ? '冻结快照接收'
      : '直接接收'

  const currentEvidenceDigest = currentEvidenceDigestOf(delivery)
  if (mode === '补充后接收' && pending.length) {
    return {
      ok: false,
      message: `交付 ${id} 的新增说明尚未核对，不能按补充后接收`,
    }
  }

  if (mode !== '冻结快照接收') {
    if (input.fileDigest && input.fileDigest !== claim.fileDigest) {
      return { ok: false, message: '收到的文件摘要与领件不一致，不能作为本次复核依据' }
    }
    if (input.sourceDigest && input.sourceDigest !== claim.sourceDigest) {
      return { ok: false, message: '分析清单摘要与领件不一致，不能作为本次复核依据' }
    }
    if (input.evidenceDigest) {
      const accepted = new Set([claim.evidenceDigest, currentEvidenceDigest])
      if (!accepted.has(input.evidenceDigest)) {
        return { ok: false, message: '复核依据摘要与领件不一致，不能作为本次复核依据' }
      }
    }
  }

  const stale = stalenessOf(delivery)
  const receipt = {
    id: newId('RCP'),
    at: now(),
    by: input.operator ?? REVIEW_OPERATOR,
    mode,
    sourceDigest: claim.sourceDigest,
    evidenceDigest: mode === '补充后接收' ? currentEvidenceDigest : claim.evidenceDigest,
    fileDigest: claim.fileDigest,
    rowIds: delivery.rows.map((item) => item.id),
    sampleNos: delivery.rows.map((item) => item.sampleNo),
    analysisNos: delivery.rows.map((item) => item.analysisNo),
    supplementIds: delivery.supplements
      .filter((item) => item.resolvedAt)
      .map((item) => item.id),
    frozenSnapshot: stale.stale,
    staleRowIds: stale.changedRowIds.concat(stale.missingRowIds),
  }
  delivery.receipts = [...delivery.receipts, receipt]
  delivery.status = '已接收'
  persistDelivery(delivery)
  return {
    ok: true,
    message: `交付 ${id} 已登记收件（${mode}）：${receipt.rowIds.length} 条记录，文件 ${shortDigest(receipt.fileDigest)}，依据 ${shortDigest(receipt.evidenceDigest)}`,
    delivery,
  }
}

/** 回到原交付：核对当前页面对象是否仍与该交付一致 */
export function deliveryStaleness(id: string): ReturnType<typeof stalenessOf> & { found: boolean } {
  const delivery = getDelivery(id)
  if (!delivery) return { found: false, changedRowIds: [], missingRowIds: [], stale: false }
  return { found: true, ...stalenessOf(delivery) }
}

function stalenessOf(delivery: Delivery): { changedRowIds: number[]; missingRowIds: number[]; stale: boolean } {
  const current = new Map(listRows(delivery.module).map((row) => [Number(row.id), row]))
  const changedRowIds: number[] = []
  const missingRowIds: number[] = []
  for (const item of delivery.rows) {
    const row = current.get(item.id)
    if (!row) {
      missingRowIds.push(item.id)
      continue
    }
    if (rowFingerprint(row) !== item.fingerprint) {
      changedRowIds.push(item.id)
    }
  }
  return { changedRowIds, missingRowIds, stale: changedRowIds.length > 0 || missingRowIds.length > 0 }
}

/** 办理时返回本交付的冻结摘要；业务表后来变了也只提示，仍按原交付办理 */
export function deliveryHandoff(id: string): {
  ok: boolean
  message: string
  sourceDigest?: string
  evidenceDigest?: string
  fileDigest?: string
  stale?: boolean
} {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  if (!delivery.rows.length) return { ok: false, message: `交付 ${id} 没有清单记录` }
  const stale = stalenessOf(delivery)
  return {
    ok: true,
    message: stale.stale
      ? `交付 ${id} 的冻结清单与当前业务表存在差异（${stale.changedRowIds.concat(stale.missingRowIds).join('、')}），复核仍按本交付的材料`
      : `交付 ${id} 与本次查询对象一致`,
    sourceDigest: delivery.sourceDigest,
    evidenceDigest: delivery.evidenceDigest,
    fileDigest: delivery.download.fileDigest,
    stale: stale.stale,
  }
}

export interface ExecuteCheckResult extends ServiceResult {
  checks?: DeliveryCheck[]
  consistent?: boolean
}

/** 从本次交付执行检查：只在冻结清单范围内核对，不把新查询区间混进复核依据 */
export function executeDeliveryCheck(id: string, rowId?: number): ExecuteCheckResult {
  const delivery = getDelivery(id)
  if (!delivery) return { ok: false, message: '没有找到这笔交付' }
  if (delivery.status === '已失效') {
    return { ok: false, message: `交付 ${id} 已失效，请回到原交付重新办理` }
  }

  const frozenRows = delivery.rows.map((item) => ({ ...item.row }))
  const source: RowSource = (key) => (key === delivery.module ? frozenRows : listRows(key))
  const result = runAllChecks(source)
  const rangeIds = new Set(delivery.rows.map((item) => item.id))
  const checks: DeliveryCheck[] = result.checks.map((check) => {
    const affectedRowIds =
      check.targetModule === delivery.module
        ? check.affectedRowIds.filter((affected) => rangeIds.has(Number(affected)))
        : check.affectedRowIds
    return {
      id: check.id,
      type: check.type,
      triggerModule: check.triggerModule,
      targetModule: check.targetModule,
      summary: check.summary,
      detail: check.detail,
      ok: check.ok,
      affectedRowIds,
      affectedCount: affectedRowIds.length,
    }
  })

  const focus = typeof rowId === 'number' && delivery.rows.some((item) => item.id === rowId)
  const focused = focus ? checks.filter((check) => check.affectedRowIds.includes(rowId!)) : checks

  const executedAt = now()
  delivery.evidence = delivery.evidence.map((item) => ({ ...item, executed: true, executedAt }))
  delivery.notes = [
    ...delivery.notes,
    `交付 ${id} 于 ${executedAt} 按冻结清单重新执行检查${focus ? `（记录 ${rowId}）` : ''}`,
  ]
  persistDelivery(delivery)

  // 清单与依据都基于同一冻结区间；若上游模块在交付后有变化，只提示，不改写已冻结的依据
  const consistent = baseEvidenceDigest(delivery) === delivery.claim?.evidenceDigest ||
    baseEvidenceDigest(delivery) === delivery.evidenceDigest
  return {
    ok: true,
    message: consistent
      ? `已按交付 ${id} 的冻结清单执行检查，清单与复核依据一致`
      : `已按交付 ${id} 的冻结清单执行检查；上游模块有更新，复核仍引用本交付冻结的依据`,
    checks: focused,
    consistent,
    delivery,
  }
}
