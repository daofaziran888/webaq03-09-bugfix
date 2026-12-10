/**
 * 实验室分析跨模块数据流
 *
 * 真实业务中 GA/GLP 实验室的跨模块约束链：
 * - 样品(register) → 检测项目(definition) → 分析记录(measurement)
 * - 质控数据、环境条件、试剂/仪器状态跨域影响分析记录
 * - 超标触发复核/重测/移交等业务闭环
 */

import { allRows, listRows, saveRows } from '@/data/local-store'
import type { EntryRow } from '@/data/types'

// =====================================================
// 类型定义
// =====================================================

export interface CrossFlowCheck {
  /** 唯一键，描述本次检查的语义 id */
  id: string
  /** 涉及的模块 key */
  triggerModule: string
  targetModule: string
  /** 检查类型 */
  type: '关联缺失' | '异常触发' | '超标警告' | '联动通知'
  /** 检查摘要 */
  summary: string
  /** 人类可读的详细描述 */
  detail: string
  /** 是否已满足约束（false 表示有问题需要处理） */
  ok: boolean
  /** 是哪条记录触发 */
  triggerRowId: number
  /** 受影响的 row id 列表 */
  affectedRowIds: number[]
}

export interface CrossFlowResult {
  /** 所有检查项 */
  checks: CrossFlowCheck[]
  /** 按模块分组的检查结果数 */
  moduleSummary: Record<string, { total: number; failed: number }>
  /** 是否有任何检查失败 */
  hasFailed: boolean
}

export interface CrossFlowAction {
  /** 动作名称 */
  label: string
  /** 触发跨模块操作 */
  execute: () => CrossFlowResult
}

/** 检查读取记录的数据源；交付核查用冻结点时的快照，避免清单范围和证据区间错位。 */
export type RowSource = (key: string) => EntryRow[]

// =====================================================
// 辅助函数
// =====================================================

/** 从 "2026-09-01" 格式字符串解析为 Date */
function parseDate(s: string | undefined): Date | null {
  if (!s) return null
  const d = new Date(s)
  return isNaN(d.getTime()) ? null : d
}

/** 解析数字 */
function parseNum(s: string | undefined): number {
  if (!s) return NaN
  const n = Number(s)
  return isNaN(n) ? NaN : n
}

/** 当前日期 */
function today(): Date {
  return new Date()
}

/** 日期比较：d1 是否早于 d2 */
function isBefore(d1: Date, d2: Date): boolean {
  return d1.getTime() < d2.getTime()
}

// =====================================================
// 跨模块检查函数
// =====================================================

/**
 * 1. 样品登记关联检测项目和分析记录
 * sample 已确认后，project 和 analysis 中应有对应样品编号的记录
 */
export function checkSampleAssociation(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const samples = source('sample').filter((r) => r.status === '已确认')
  const projects = source('project')
  const analyses = source('analysis')
  const projectSamples = new Set(projects.map((r) => String(r['样品编号'] ?? '')))
  const analysisSamples = new Set(analyses.map((r) => String(r['样品编号'] ?? '')))

  for (const s of samples) {
    const sampleNo = String(s['样品编号'] ?? '')
    const missingProject = !projectSamples.has(sampleNo)
    const missingAnalysis = !analysisSamples.has(sampleNo)

    if (missingProject || missingAnalysis) {
      const parts: string[] = []
      if (missingProject) parts.push('缺少检测项目')
      if (missingAnalysis) parts.push('缺少分析记录')
      checks.push({
        id: `sample-assoc-${s.id}`,
        triggerModule: 'sample',
        targetModule: missingProject ? 'project' : 'analysis',
        type: '关联缺失',
        summary: `样品 ${sampleNo} 关联不完整`,
        detail: `已确认样品 ${sampleNo} 关联不完整：${parts.join('、')}。请补充对应的检测项目和分析记录。`,
        ok: false,
        triggerRowId: Number(s.id),
        affectedRowIds: [],
      })
    }
  }
  return checks
}

/**
 * 2. 标准曲线相关系数低影响分析结果的检测值修正
 * curve 相关系数 < 0.995 的曲线，对应 analysis 检测值标记为待修正
 */
export function checkCurveCoefficient(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const curves = source('curve').filter((r) => r.status === '已确认')
  const analyses = source('analysis')

  for (const c of curves) {
    const coeff = parseNum(String(c['相关系数'] ?? ''))
    if (isNaN(coeff) || coeff >= 0.995) continue

    // 相关系数不达标，影响所有已确认的分析记录
    const affected = analyses.filter((a) => a.status === '已确认')
    if (affected.length === 0) continue

    checks.push({
      id: `curve-coeff-${c.id}`,
      triggerModule: 'curve',
      targetModule: 'analysis',
      type: '异常触发',
      summary: `曲线 ${c['曲线编号']} 相关系数 ${coeff} 低于 0.995`,
      detail: `标准曲线 ${c['曲线编号']} 相关系数 ${coeff} 低于 0.995，需对 ${affected.length} 条分析记录的检测值进行修正。`,
      ok: false,
      triggerRowId: Number(c.id),
      affectedRowIds: affected.map((a) => Number(a.id)),
    })
  }
  return checks
}

/**
 * 3. 质控样实测值偏离标称值触发复核
 * qc 实测值与标称值偏差 > 10% 时触发 review 复核
 */
export function checkQcDeviation(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const qcs = source('qc').filter((r) => r.status === '已确认')
  const reviews = source('review')

  for (const q of qcs) {
    const nominal = parseNum(String(q['标称值'] ?? ''))
    const measured = parseNum(String(q['实测值'] ?? ''))
    if (isNaN(nominal) || isNaN(measured) || nominal === 0) continue

    const deviation = Math.abs(measured - nominal) / nominal
    if (deviation <= 0.1) continue

    const reviewQcIds = new Set(reviews.map((r) => String(r['分析编号'] ?? '')))
    const needReview = !reviewQcIds.has(String(q['质控编号'] ?? ''))

    checks.push({
      id: `qc-deviation-${q.id}`,
      triggerModule: 'qc',
      targetModule: 'review',
      type: '超标警告',
      summary: `质控样 ${q['质控编号']} 实测值偏离标称值 ${(deviation * 100).toFixed(1)}%`,
      detail: needReview
        ? `质控样 ${q['质控编号']} 实测值与标称值偏差 ${(deviation * 100).toFixed(1)}% 超过 10%，需启动复核流程。`
        : `质控样 ${q['质控编号']} 实测值与标称值偏差 ${(deviation * 100).toFixed(1)}% 超过 10%，已有复核记录但建议二次确认。`,
      ok: false,
      triggerRowId: Number(q.id),
      affectedRowIds: needReview ? [] : reviews.filter((r) => String(r['分析编号'] ?? '') === String(q['质控编号'] ?? '')).map((r) => Number(r.id)),
    })
  }
  return checks
}

/**
 * 4. 平行样相对偏差超标触发分析记录重测
 * parallel 相对偏差 > 20% 触发对应 analysis 记录为异常
 */
export function checkParallelDeviation(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const parallels = source('parallel').filter((r) => r.status === '已确认')
  const analyses = source('analysis')

  for (const p of parallels) {
    const deviation = parseNum(String(p['相对偏差'] ?? ''))
    if (isNaN(deviation) || deviation <= 20) continue

    const sampleNo = String(p['样品编号'] ?? '')
    const affected = analyses.filter((a) => String(a['样品编号'] ?? '') === sampleNo)

    checks.push({
      id: `parallel-deviation-${p.id}`,
      triggerModule: 'parallel',
      targetModule: 'analysis',
      type: '超标警告',
      summary: `平行样 ${sampleNo} 相对偏差 ${deviation}% 超标`,
      detail: `平行样 ${sampleNo} 相对偏差 ${deviation}% 超过 20% 限值，需对 ${affected.length} 条分析记录进行重测。`,
      ok: false,
      triggerRowId: Number(p.id),
      affectedRowIds: affected.map((a) => Number(a.id)),
    })
  }
  return checks
}

/**
 * 5. 试剂过期影响检测项目状态
 * reagent 有效期早于当前日期，关联 project 状态变更为异常
 */
export function checkReagentExpiry(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const reagents = source('reagent').filter((r) => r.status === '已确认')
  const projects = source('project')
  const now = today()

  for (const r of reagents) {
    const expiryDate = parseDate(String(r['有效期'] ?? ''))
    if (!expiryDate || !isBefore(expiryDate, now)) continue

    checks.push({
      id: `reagent-expiry-${r.id}`,
      triggerModule: 'reagent',
      targetModule: 'project',
      type: '异常触发',
      summary: `试剂 ${r['试剂名称']} 已过期（有效期 ${r['有效期']}）`,
      detail: `试剂 ${r['试剂名称']}（批号 ${r['批号信息']}）有效期 ${r['有效期']} 已过期，所有 ${projects.length} 条检测项目应标记为异常。`,
      ok: false,
      triggerRowId: Number(r.id),
      affectedRowIds: projects.map((p) => Number(p.id)),
    })
  }
  return checks
}

/**
 * 6. 空白实验空白值超标影响同批次分析记录
 * blank 空白值 > 0.01 时影响同检测指标的 analysis 记录
 */
export function checkBlankExceedance(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const blanks = source('blank').filter((r) => r.status === '已确认')
  const analyses = source('analysis')

  for (const b of blanks) {
    const blankValue = parseNum(String(b['空白值'] ?? ''))
    if (isNaN(blankValue) || blankValue <= 0.01) continue

    const indicator = String(b['检测指标'] ?? '')
    const affected = analyses.filter((a) => {
      // 空白的"检测指标"对分析记录的"方法编号"做模糊匹配
      const methodNo = String(a['方法编号'] ?? '')
      return methodNo.includes(indicator) || indicator.includes(methodNo) || methodNo === indicator
    })

    checks.push({
      id: `blank-exceed-${b.id}`,
      triggerModule: 'blank',
      targetModule: 'analysis',
      type: '超标警告',
      summary: `空白实验 ${b['空白编号']} 空白值 ${blankValue} 超标`,
      detail: `空白实验 ${b['空白编号']}（检测指标 ${indicator}）空白值 ${blankValue} 超过 0.01 限值，影响 ${affected.length} 条分析记录。`,
      ok: false,
      triggerRowId: Number(b.id),
      affectedRowIds: affected.map((a) => Number(a.id)),
    })
  }
  return checks
}

/**
 * 7. 标准溶液浓度过期触发质控样复核
 * solution 配制日期 > 90 天视为过期，触发 qc 复核
 */
export function checkSolutionExpiry(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const solutions = source('solution').filter((r) => r.status === '已确认')
  const now = today()
  const ms90Days = 90 * 24 * 60 * 60 * 1000

  for (const s of solutions) {
    const prepDate = parseDate(String(s['配制日期'] ?? ''))
    if (!prepDate) continue
    if (now.getTime() - prepDate.getTime() <= ms90Days) continue

    const qcs = source('qc')
    checks.push({
      id: `solution-expiry-${s.id}`,
      triggerModule: 'solution',
      targetModule: 'qc',
      type: '异常触发',
      summary: `标准溶液 ${s['溶液名称']} 配制已超过 90 天`,
      detail: `标准溶液 ${s['溶液名称']}（配制日期 ${s['配制日期']}）已超过 90 天有效期，需对 ${qcs.length} 条质控样记录进行复核。`,
      ok: false,
      triggerRowId: Number(s.id),
      affectedRowIds: qcs.map((q) => Number(q.id)),
    })
  }
  return checks
}

/**
 * 8. 温湿度异常影响分析记录 review 标记
 * room 温度 > 30℃ 或湿度 > 80% 视为异常
 */
export function checkRoomAbnormal(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const rooms = source('room').filter((r) => r.status === '已确认')
  const analyses = source('analysis')

  for (const r of rooms) {
    const temp = parseNum(String(r['温度读数'] ?? ''))
    const humid = parseNum(String(r['湿度读数'] ?? ''))
    const tempAbnormal = !isNaN(temp) && temp > 30
    const humidAbnormal = !isNaN(humid) && humid > 80

    if (!tempAbnormal && !humidAbnormal) continue

    const reasons: string[] = []
    if (tempAbnormal) reasons.push(`温度 ${temp}℃ 偏高`)
    if (humidAbnormal) reasons.push(`湿度 ${humid}% 偏高`)

    checks.push({
      id: `room-abnormal-${r.id}`,
      triggerModule: 'room',
      targetModule: 'analysis',
      type: '异常触发',
      summary: `房间 ${r['房间编号']} 环境异常：${reasons.join('、')}`,
      detail: `房间 ${r['房间编号']} 环境异常（${reasons.join('、')}），影响 ${analyses.length} 条分析记录的可靠性，需标记 review。`,
      ok: false,
      triggerRowId: Number(r.id),
      affectedRowIds: analyses.map((a) => Number(a.id)),
    })
  }
  return checks
}

/**
 * 9. 仪器检定到期影响分析记录可靠性
 * instrument 检定日期距今 > 365 天视为到期
 */
export function checkInstrumentCalibration(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const instruments = source('instrument').filter((r) => r.status === '已确认')
  const now = today()
  const ms365Days = 365 * 24 * 60 * 60 * 1000

  for (const i of instruments) {
    const calDate = parseDate(String(i['检定日期'] ?? ''))
    if (!calDate) continue
    if (now.getTime() - calDate.getTime() <= ms365Days) continue

    const analyses = source('analysis')
    checks.push({
      id: `instrument-cal-${i.id}`,
      triggerModule: 'instrument',
      targetModule: 'analysis',
      type: '异常触发',
      summary: `仪器 ${i['仪器名称']} 检定已过期`,
      detail: `仪器 ${i['仪器名称']}（编号 ${i['仪器编号']}）检定日期 ${i['检定日期']} 已超过一年，影响 ${analyses.length} 条分析记录的可靠性。`,
      ok: false,
      triggerRowId: Number(i.id),
      affectedRowIds: analyses.map((a) => Number(a.id)),
    })
  }
  return checks
}

/**
 * 10. 废液累积量超标触发移交通知
 * waste 产生量 > 500 触发 handover 通知
 */
export function checkWasteOverflow(source: RowSource = listRows): CrossFlowCheck[] {
  const checks: CrossFlowCheck[] = []
  const wastes = source('waste').filter((r) => r.status === '已确认')
  const handovers = source('handover')

  // 累计所有废液产生量
  let totalVolume = 0
  for (const w of wastes) {
    const vol = parseNum(String(w['产生量'] ?? ''))
    if (!isNaN(vol)) totalVolume += vol
  }

  if (totalVolume > 500) {
    checks.push({
      id: 'waste-overflow-total',
      triggerModule: 'waste',
      targetModule: 'handover',
      type: '联动通知',
      summary: `废液累积量 ${totalVolume} 超过 500 限值`,
      detail: `当前废液累积量 ${totalVolume} 超过 500 限值，需触发分析交接通知，提醒接班人员注意废液处置。当前交接记录共 ${handovers.length} 条。`,
      ok: false,
      triggerRowId: 0,
      affectedRowIds: handovers.map((h) => Number(h.id)),
    })
  }

  return checks
}

// =====================================================
// 统一检查入口
// =====================================================

const CHECK_RUNNERS: Record<string, (source: RowSource) => CrossFlowCheck[]> = {
  sample: checkSampleAssociation,
  curve: checkCurveCoefficient,
  qc: checkQcDeviation,
  parallel: checkParallelDeviation,
  reagent: checkReagentExpiry,
  blank: checkBlankExceedance,
  solution: checkSolutionExpiry,
  room: checkRoomAbnormal,
  instrument: checkInstrumentCalibration,
  waste: checkWasteOverflow,
}

/** 执行全部跨模块数据流检查 */
export function runAllChecks(source: RowSource = listRows): CrossFlowResult {
  return collectChecks(Object.values(CHECK_RUNNERS), source)
}

function collectChecks(
  runners: ((source: RowSource) => CrossFlowCheck[])[],
  source: RowSource,
): CrossFlowResult {
  const allChecks = runners.flatMap((run) => run(source))
  const moduleSummary: Record<string, { total: number; failed: number }> = {}
  for (const c of allChecks) {
    const key = c.triggerModule
    if (!moduleSummary[key]) moduleSummary[key] = { total: 0, failed: 0 }
    moduleSummary[key].total++
    if (!c.ok) moduleSummary[key].failed++
  }

  return {
    checks: allChecks,
    moduleSummary,
    hasFailed: allChecks.some((c) => !c.ok),
  }
}

/** 获取所有可用跨模块动作列表 */
export function getCrossFlowActions(): CrossFlowAction[] {
  return [
    {
      label: '检查样品-项目-分析关联',
      execute: () => runSpecificChecks(['sample']),
    },
    {
      label: '检查标准曲线系数',
      execute: () => runSpecificChecks(['curve']),
    },
    {
      label: '检查质控样偏离',
      execute: () => runSpecificChecks(['qc']),
    },
    {
      label: '检查平行样偏差',
      execute: () => runSpecificChecks(['parallel']),
    },
    {
      label: '检查试剂有效期',
      execute: () => runSpecificChecks(['reagent']),
    },
    {
      label: '检查空白实验空白值',
      execute: () => runSpecificChecks(['blank']),
    },
    {
      label: '检查标准溶液浓度有效期',
      execute: () => runSpecificChecks(['solution']),
    },
    {
      label: '检查温湿度异常',
      execute: () => runSpecificChecks(['room']),
    },
    {
      label: '检查仪器检定状态',
      execute: () => runSpecificChecks(['instrument']),
    },
    {
      label: '检查废液累积量',
      execute: () => runSpecificChecks(['waste']),
    },
  ]
}

function runSpecificChecks(modules: string[]): CrossFlowResult {
  const runners = modules
    .map((module) => CHECK_RUNNERS[module])
    .filter((run): run is (source: RowSource) => CrossFlowCheck[] => Boolean(run))
  return collectChecks(runners, listRows)
}

/**
 * 应用跨模块修正：标记受影响的 records 为 abnormal=true
 * 模拟真实业务中跨模块触发的异常标记动作
 */
export function applyCrossModuleMark(result: CrossFlowResult): { marked: number; byModule: Record<string, number> } {
  const all = allRows()
  const affectedIds = new Map<string, Set<number>>() // key -> Set<id>

  for (const c of result.checks) {
    if (c.ok) continue
    for (const id of c.affectedRowIds) {
      const key = c.targetModule
      if (!affectedIds.has(key)) affectedIds.set(key, new Set())
      affectedIds.get(key)!.add(id)
    }
  }

  const byModule: Record<string, number> = {}
  let totalMarked = 0

  for (const [key, ids] of affectedIds) {
    const rows = listRows(key)
    let moduleMarked = 0
    const updated = rows.map((row) => {
      if (ids.has(Number(row.id)) && !row.abnormal) {
        moduleMarked++
        return { ...row, abnormal: true }
      }
      return row
    })
    if (moduleMarked > 0) {
      saveRows(key, updated)
      byModule[key] = moduleMarked
      totalMarked += moduleMarked
    }
  }

  return { marked: totalMarked, byModule }
}