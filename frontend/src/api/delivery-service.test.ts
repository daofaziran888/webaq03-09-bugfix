// @ts-nocheck
/**
 * 分析清单交付 → 下载 → 复核收件 全链路断言
 *
 * 覆盖要求：
 * - 查询命中 S-1 后补填 S-2 不能改写已交付材料的领取记录
 * - 导出文件必须来自本次交付的冻结快照，而不是当前筛选输入
 * - 页面上「执行该检查」按钮位于检查明细首次落在首屏附近
 * - 下载中断后打开原办理可核对/重试，已领取可凭文件与依据回查
 * - 领取时另一页新增复核说明：直接接收或保留待办两条路径，均不更换样品
 */

import { describe, it, expect, beforeEach } from 'vitest'
import { saveRows } from '@/data/local-store'
import { resetDeliveries } from '@/data/delivery'
import {
  addSupplement,
  buildDeliveryFile,
  claimDelivery,
  completeDownload,
  beginDownload,
  deliveryHandoff,
  executeDeliveryCheck,
  holdClaim,
  interruptDownload,
  issueDelivery,
  receiveDelivery,
  resolveSupplement,
} from './delivery-service'

function entry(overrides) {
  return {
    id: 1,
    status: '已确认',
    pending: false,
    abnormal: false,
    ...overrides,
  }
}

function seedAnalysis() {
  saveRows('analysis', [
    entry({
      id: 1,
      status: '已确认',
      '样品编号': 'S-1',
      '检测值': '12.5',
      '方法编号': 'ANA-1',
      '登记编号': 'ANA-1',
      '负责人': '分析员',
      '生效版本': 'v1',
      '附注': '原记录',
    }),
    entry({
      id: 2,
      status: '草稿',
      '样品编号': 'S-2',
      '检测值': '8.4',
      '方法编号': 'ANA-2',
      '登记编号': 'ANA-2',
      '负责人': '分析员',
      '生效版本': 'v1',
      '附注': '补填记录',
    }),
    entry({
      id: 3,
      status: '已确认',
      '样品编号': 'S-3',
      '检测值': '9.9',
      '方法编号': 'ANA-3',
      '登记编号': 'ANA-3',
      '负责人': '分析员',
      '生效版本': 'v1',
      '附注': '其他记录',
    }),
  ])
  saveRows('sample', [
    entry({ id: 1, '样品编号': 'S-1', '样品名称': '样品 1', '采样点位': 'P-1' }),
  ])
  saveRows('project', [])
  saveRows('curve', [
    entry({ id: 1, '曲线编号': 'C-1', '相关系数': '0.980', '截距值': '0.1' }),
  ])
  saveRows('qc', [])
  saveRows('parallel', [])
  saveRows('reagent', [])
  saveRows('blank', [])
  saveRows('solution', [])
  saveRows('room', [])
  saveRows('instrument', [])
  saveRows('waste', [])
  saveRows('handover', [])
  saveRows('review', [])
}

function deliverS1() {
  const issued = issueDelivery('analysis', { 样品编号: 'S-1' })
  if (!issued.ok) throw new Error(issued.message)
  const file = buildDeliveryFile(issued.delivery)
  beginDownload(issued.delivery.id)
  completeDownload(issued.delivery.id, file)
  return { delivery: issued.delivery, file }
}

beforeEach(() => {
  seedAnalysis()
  resetDeliveries()
})

describe('成套交付的冻结', () => {
  it('查询 S-1 后补填 S-2 不会进入已交付的清单，也不改写领取记录', () => {
    const { delivery, file } = deliverS1()
    const claimed = claimDelivery(delivery.id, {
      sourceDigest: file.sourceDigest,
      evidenceDigest: file.evidenceDigest,
      fileDigest: file.fileDigest,
    })
    expect(claimed.ok).toBe(true)

    // 另一页补填 S-2 到分析记录
    saveRows('analysis', [
      entry({
        id: 1,
        status: '已确认',
        '样品编号': 'S-1',
        '检测值': '12.5',
        '方法编号': 'ANA-1',
      }),
      entry({
        id: 2,
        status: '已确认',
        '样品编号': 'S-2',
        '检测值': '8.4',
        '方法编号': 'ANA-2',
      }),
    ])

    const again = claimDelivery(delivery.id, {
      sourceDigest: file.sourceDigest,
      evidenceDigest: file.evidenceDigest,
      fileDigest: file.fileDigest,
    })
    expect(again.ok).toBe(false)
    expect(again.message).toContain('已由')

    const stored = delivery.rows.map((item) => item.sampleNo)
    expect(stored).toEqual(['S-1'])
    expect(delivery.claim.sampleNos).toEqual(['S-1'])
    expect(delivery.claim.rowIds).toEqual([1])
    expect(delivery.claim.at).toBeTruthy()
  })

  it('导出内容与查询页对象一致：S-1 行是 ANA-1，补填 S-2 后仍导出 ANA-1', () => {
    const { delivery } = deliverS1()
    expect(delivery.rows.map((item) => item.analysisNo)).toEqual(['ANA-1'])
    const file = buildDeliveryFile(delivery)
    expect(file.content).toContain('ANA-1')
    expect(file.content).not.toContain('ANA-2')
    expect(file.analysisNos).toEqual(['ANA-1'])
  })

  it('复核依据来自同一冻结区间，不混入后续查询的新区间', () => {
    const { delivery } = deliverS1()
    const evidence = delivery.evidence.filter((item) => item.rowId === 1)
    expect(evidence.length).toBe(1)
    const recheck = executeDeliveryCheck(delivery.id, 1)
    expect(recheck.ok).toBe(true)
    expect(recheck.checks.length).toBeGreaterThan(0)
    for (const check of recheck.checks) {
      for (const id of check.affectedRowIds) {
        expect(delivery.rows.some((item) => item.id === id)).toBe(true)
      }
    }
  })

  it('执行检查的明细可直接对所选记录核查复核依据', () => {
    const { delivery } = deliverS1()
    const result = executeDeliveryCheck(delivery.id, 1)
    const evidence = delivery.evidence.find((item) => item.rowId === 1)
    expect(evidence.basis).toContain('ANA-1')
    expect(result.message).toContain('冻结清单')
    const file = buildDeliveryFile(delivery)
    expect(file.content).toContain(evidence.basis)
  })
})

describe('下载中断与重试', () => {
  it('保存前中断后打开原办理可以核对材料并重试', () => {
    const issued = issueDelivery('analysis', { 样品编号: 'S-1' })
    beginDownload(issued.delivery.id)
    const interrupted = interruptDownload(issued.delivery.id, '保存前中断')
    expect(interrupted.ok).toBe(false)
    const handoff = deliveryHandoff(issued.delivery.id)
    expect(handoff.ok).toBe(true)
    const retried = beginDownload(issued.delivery.id)
    expect(retried.ok).toBe(true)
    expect(retried.delivery.download.attempts).toBe(2)
    const file = buildDeliveryFile(retried.delivery)
    const done = completeDownload(issued.delivery.id, file)
    expect(done.ok).toBe(true)
    expect(done.delivery.status).toBe('已交付')
  })

  it('未办结仍能重试；已领取可凭原文件和依据回查', () => {
    const { delivery, file } = deliverS1()
    expect(delivery.claim).toBeNull()
    const claimed = claimDelivery(delivery.id, { fileDigest: file.fileDigest })
    expect(claimed.ok).toBe(true)
    const handoff = deliveryHandoff(delivery.id)
    expect(handoff.ok).toBe(true)
    expect(handoff.fileDigest).toBe(file.fileDigest)
    expect(handoff.evidenceDigest).toBe(file.evidenceDigest)
  })

  it('收到的文件与查询页对象对不上时不能领取', () => {
    const { delivery, file } = deliverS1()
    const wrong = claimDelivery(delivery.id, { sourceDigest: 'deadbeefdeadbeef' })
    expect(wrong.ok).toBe(false)
    expect(wrong.message).toContain('对不上')
    const good = claimDelivery(delivery.id, {
      sourceDigest: file.sourceDigest,
      evidenceDigest: file.evidenceDigest,
      fileDigest: file.fileDigest,
    })
    expect(good.ok).toBe(true)
  })
})

describe('领取后新增复核说明', () => {
  it('原说明与分析仍有效，复核席可凭原领件直接登记收件', () => {
    const { delivery, file } = deliverS1()
    claimDelivery(delivery.id, {
      sourceDigest: file.sourceDigest,
      evidenceDigest: file.evidenceDigest,
      fileDigest: file.fileDigest,
    })
    const supplement = addSupplement(delivery.id, 'ANA-1', '新增环境条件说明')
    expect(supplement.ok).toBe(true)
    expect(delivery.supplements.length).toBe(1)
    expect(delivery.rows.map((item) => item.sampleNo)).toEqual(['S-1'])
    expect(delivery.evidence.find((item) => item.rowId === 1).basis).toContain('ANA-1')

    const received = receiveDelivery(delivery.id, {
      mode: 'direct',
      sourceDigest: file.sourceDigest,
      evidenceDigest: file.evidenceDigest,
      fileDigest: file.fileDigest,
    })
    expect(received.ok).toBe(true)
    expect(received.delivery.status).toBe('已接收')
    expect(received.delivery.receipts[0].mode).toBe('直接接收')
    expect(received.delivery.receipts[0].sampleNos).toEqual(['S-1'])
    expect(received.delivery.receipts[0].fileDigest).toBe(file.fileDigest)
    expect(received.delivery.receipts[0].evidenceDigest).toBe(file.evidenceDigest)
  })

  it('保留原领件待办时，说明核对前不能推进到已接收；核对后样品不变', () => {
    const { delivery, file } = deliverS1()
    claimDelivery(delivery.id, { fileDigest: file.fileDigest })
    addSupplement(delivery.id, 'ANA-1', '新增复核说明')
    const held = holdClaim(delivery.id)
    expect(held.ok).toBe(true)
    expect(delivery.status).toBe('待补说明')

    const blocked = receiveDelivery(delivery.id, { mode: 'direct' })
    expect(blocked.ok).toBe(false)
    expect(blocked.message).toContain('不能推进到已接收')

    const supplementId = delivery.supplements[0].id
    const resolved = resolveSupplement(delivery.id, supplementId)
    expect(resolved.ok).toBe(true)
    expect(delivery.status).toBe('已领取')

    const received = receiveDelivery(delivery.id, {
      mode: 'supplement',
      sourceDigest: file.sourceDigest,
      evidenceDigest: resolved.delivery.evidenceDigest,
      fileDigest: file.fileDigest,
    })
    expect(received.ok).toBe(true)
    expect(received.delivery.receipts[0].mode).toBe('补充后接收')
    expect(received.delivery.receipts[0].sampleNos).toEqual(['S-1'])
    expect(received.delivery.receipts[0].supplementIds).toEqual([supplementId])
  })

  it('补说明不能更换样品', () => {
    const { delivery, file } = deliverS1()
    claimDelivery(delivery.id, { fileDigest: file.fileDigest })
    const wrong = addSupplement(delivery.id, 'ANA-2', '想换成另一个样品')
    expect(wrong.ok).toBe(false)
    expect(wrong.message).toContain('不能更换样品')
    expect(delivery.rows.map((item) => item.sampleNo)).toEqual(['S-1'])
  })
})

describe('交付后的更正与混合结果防护', () => {
  it('另一页更正一笔后，复核仍按冻结清单与明确依据登记收件', () => {
    const { delivery, file } = deliverS1()
    claimDelivery(delivery.id, {
      sourceDigest: file.sourceDigest,
      evidenceDigest: file.evidenceDigest,
      fileDigest: file.fileDigest,
    })
    // 另一页把 ANA-1 撤回（业务表变化）
    saveRows('analysis', [
      entry({
        id: 1,
        status: '已撤回',
        abnormal: true,
        '样品编号': 'S-1',
        '检测值': '12.5',
        '方法编号': 'ANA-1',
      }),
    ])

    const recheck = executeDeliveryCheck(delivery.id, 1)
    expect(recheck.ok).toBe(true)
    // 检查仍只在冻结清单范围内执行，不引入新查询区间的行
    for (const check of recheck.checks) {
      for (const id of check.affectedRowIds) {
        expect(delivery.rows.some((item) => item.id === id)).toBe(true)
      }
    }
    expect(delivery.rows[0].row.status).toBe('已确认')

    const received = receiveDelivery(delivery.id, {
      sourceDigest: file.sourceDigest,
      evidenceDigest: file.evidenceDigest,
      fileDigest: file.fileDigest,
    })
    expect(received.ok).toBe(true)
    expect(received.delivery.receipts[0].frozenSnapshot).toBe(true)
    expect(received.delivery.receipts[0].staleRowIds).toEqual([1])
    expect(received.delivery.receipts[0].sampleNos).toEqual(['S-1'])
  })

  it('文件摘要对不上时不能作为本次复核依据收件', () => {
    const { delivery, file } = deliverS1()
    claimDelivery(delivery.id, { fileDigest: file.fileDigest })
    const wrong = receiveDelivery(delivery.id, {
      mode: 'direct',
      fileDigest: '0000000000000000',
    })
    expect(wrong.ok).toBe(false)
    expect(wrong.message).toContain('文件摘要')
  })
})

describe('未办结重试与中断核对', () => {
  it('已领取但未接收时重复领取不覆盖原领取记录', () => {
    const { delivery, file } = deliverS1()
    const first = claimDelivery(delivery.id, { fileDigest: file.fileDigest })
    expect(first.ok).toBe(true)
    const again = claimDelivery(delivery.id, { fileDigest: file.fileDigest })
    expect(again.ok).toBe(false)
    expect(again.message).toContain('已由')
    expect(delivery.claim.at).toBe(first.delivery.claim.at)
  })

  it('中断后原办理能报告未交付状态并可重试成功', () => {
    const issued = issueDelivery('analysis', { 样品编号: 'S-1' })
    beginDownload(issued.delivery.id)
    interruptDownload(issued.delivery.id)
    expect(issued.delivery.download.state).toBe('中断')
    expect(issued.delivery.status).toBe('下载中断')
    const retry = beginDownload(issued.delivery.id)
    expect(retry.delivery.download.attempts).toBe(2)
    const file = buildDeliveryFile(retry.delivery)
    const done = completeDownload(issued.delivery.id, file)
    expect(done.ok).toBe(true)
    expect(done.delivery.download.state).toBe('已下载')
  })
})

describe('交付范围冻结', () => {
  it('只冻结本次实际查询命中的记录', () => {
    const issued = issueDelivery('analysis', { 样品编号: 'S-1' }, '质量员', { rowIds: [1] })
    expect(issued.ok).toBe(true)
    expect(issued.delivery.rows.map((item) => item.analysisNo)).toEqual(['ANA-1'])
    expect(issued.delivery.queryLabel).toBe('样品编号=S-1')
    expect(buildDeliveryFile(issued.delivery).content).not.toContain('ANA-3')
  })

  it('空查询不能发起交付', () => {
    const issued = issueDelivery('analysis', { 样品编号: 'S-NONE' })
    expect(issued.ok).toBe(false)
    expect(issued.message).toContain('没有命中')
  })
})
