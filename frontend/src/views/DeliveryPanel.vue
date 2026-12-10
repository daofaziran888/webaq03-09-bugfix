<template>
  <section class="delivery-panel" data-testid="delivery-panel" ref="panelRef">
    <header class="delivery-head">
      <div>
        <h3>成套复核资料交付</h3>
        <p class="delivery-desc">
          本次查询 = 一份分析清单；随附复核依据取同一次核查。交付后清单、依据和领取记录一起冻结。
        </p>
      </div>
      <div class="delivery-head-actions">
        <button
          v-if="role !== 'review'"
          class="btn primary"
          type="button"
          data-testid="issue-delivery"
          @click="issue"
        >
          发起交付并导出清单
        </button>
        <button class="btn ghost" type="button" data-testid="delivery-refresh" @click="reload">
          刷新交付记录
        </button>
      </div>
    </header>

    <div v-if="issueNotice" class="delivery-notice" :class="issueNotice.tone" data-testid="issue-notice">
      {{ issueNotice.text }}
    </div>

    <p v-if="!deliveries.length" class="delivery-empty" data-testid="delivery-empty">
      还没有成套资料交付。{{ role === 'review' ? '质量员发起交付后才能在这里接收。' : '完成查询后点「发起交付并导出清单」。' }}
    </p>

    <div v-else class="delivery-list" data-testid="delivery-list">
      <button
        v-for="item in deliveries"
        :key="item.id"
        type="button"
        class="delivery-chip"
        :class="{ active: item.id === selectedId }"
        :data-testid="`delivery-${item.id}`"
        @click="select(item.id)"
      >
        <span class="delivery-chip-id">{{ item.id }}</span>
        <span class="delivery-chip-query">{{ item.queryLabel }}</span>
        <span class="delivery-chip-count">{{ item.rows.length }} 笔</span>
        <span class="delivery-chip-status">{{ item.status }}</span>
      </button>
    </div>

    <article v-if="selected" class="delivery-detail" data-testid="delivery-detail" :data-delivery-id="selected.id">
      <header class="delivery-detail-head">
        <div>
          <strong>{{ selected.id }} · {{ selected.entity }}</strong>
          <p class="delivery-detail-sub">
            查询：{{ selected.queryLabel }} · 发起：{{ selected.createdBy }} · 状态：
            <span class="delivery-status" :data-status="selected.status">{{ selected.status }}</span>
          </p>
        </div>
        <div class="delivery-digests">
          <span>清单摘要 {{ short(selected.sourceDigest) }}</span>
          <span>依据摘要 {{ short(selected.evidenceDigest) }}</span>
          <span v-if="selected.claim">领取文件 {{ short(selected.claim.fileDigest) }}</span>
        </div>
      </header>

      <div v-if="noticeFor(selected.id)" class="delivery-notice" :class="noticeFor(selected.id)?.tone" data-testid="delivery-notice">
        {{ noticeFor(selected.id)?.text }}
      </div>

      <p v-if="receiveBlocked" class="delivery-blocked" data-testid="receive-blocked">{{ receiveBlocked }}</p>
      <p v-if="staleInfo.stale" class="delivery-stale" data-testid="delivery-stale">
        业务表已与冻结清单不同（变更 {{ staleInfo.changedRowIds.length }} 笔、缺失
        {{ staleInfo.missingRowIds.length }} 笔）。复核仍按本交付冻结的快照与依据，不混用新查询区间。
      </p>

      <div class="delivery-actions">
        <button
          v-if="role !== 'review'"
          class="btn"
          type="button"
          data-testid="delivery-download"
          @click="download(selected.id)"
          :disabled="selected.status === '已接收' || selected.status === '已失效'"
        >
          {{ selected.download.state === '已下载' ? '重新下载原文件' : '下载本次交付文件' }}
        </button>
        <button
          v-if="role !== 'issue'"
          class="btn"
          type="button"
          data-testid="delivery-claim"
          @click="claim(selected.id)"
          :disabled="selected.download.state !== '已下载' || Boolean(selected.claim) || selected.status === '已接收'"
        >
          {{ selected.claim ? `已领取（${selected.claim.by}）` : '复核席领取本次文件' }}
        </button>
        <button
          class="btn"
          type="button"
          data-testid="delivery-open-checks"
          @click="openChecks"
        >
          打开检查明细
        </button>
        <button
          v-if="role !== 'issue'"
          class="btn"
          type="button"
          data-testid="delivery-receive-direct"
          @click="receive(selected.id, 'direct')"
          :disabled="!selected.claim || selected.receipts.length > 0 || selected.status === '待补说明'"
        >
          按原领件登记收件
        </button>
        <button
          v-if="role !== 'issue'"
          class="btn"
          type="button"
          data-testid="delivery-hold"
          @click="claimHold(selected.id)"
          :disabled="!selected.claim || selected.receipts.length > 0"
        >
          保留原领件待办
        </button>
        <button
          v-if="role !== 'issue'"
          class="btn"
          type="button"
          data-testid="delivery-receive-supplemented"
          @click="receive(selected.id, 'supplement')"
          :disabled="!selected.claim || selected.receipts.length > 0"
        >
          核对说明后收件
        </button>
      </div>

      <p class="delivery-download-state" data-testid="delivery-download-state">
        文件：
        <span v-if="selected.download.state === '未下载'">尚未下载</span>
        <span v-else-if="selected.download.state === '中断'">
          下载中断（{{ selected.download.interruptedReason }}），可回到本交付重试
        </span>
        <span v-else>已成功交付（摘要 {{ short(selected.download.fileDigest) }}）</span>
        · 尝试 {{ selected.download.attempts }} 次
      </p>

      <div class="delivery-supplements">
        <h4>本次交付的复核说明</h4>
        <p v-if="!selected.supplements.length" class="delivery-empty">暂未补入新的复核说明。</p>
        <ul v-else>
          <li v-for="supplement in selected.supplements" :key="supplement.id" :data-testid="`supplement-${supplement.id}`">
            <span class="supplement-id">{{ supplement.id }}</span>
            <span>分析 {{ supplement.analysisNo }}：{{ supplement.note }}</span>
            <span class="supplement-state">
              {{ supplement.resolvedAt ? '已核对' : '待质量员核对' }}
            </span>
            <button
              v-if="!supplement.resolvedAt && role !== 'review'"
              class="link"
              type="button"
              :data-testid="`resolve-supplement-${supplement.id}`"
              @click="resolveNote(selected.id, supplement)"
            >
              核对新增说明
            </button>
          </li>
        </ul>
        <div v-if="role !== 'review' && selected.status !== '已接收'" class="supplement-form">
          <label>
            <span>补入说明的分析编号</span>
            <select v-model="supplementTarget" data-testid="supplement-target">
              <option v-for="item in selected.rows" :key="item.id" :value="item.analysisNo">
                {{ item.analysisNo }}（样品 {{ item.sampleNo }}）
              </option>
            </select>
          </label>
          <label>
            <span>复核说明</span>
            <input v-model="supplementDraft" data-testid="supplement-note" placeholder="例如：补充环境条件说明" />
          </label>
          <button class="btn" type="button" data-testid="add-supplement" @click="addSupplementNote(selected.id)">
            新增复核说明
          </button>
        </div>
      </div>

      <div v-if="checksOpen" ref="checksRef" class="delivery-checks" data-testid="delivery-checks">
        <p class="delivery-checks-summary" data-testid="delivery-checks-summary">{{ checkSummary }}</p>
        <article v-for="[index, view] in checkViews.entries()" :key="view.id" class="check-row" :data-testid="`delivery-check-row-${view.id}`">
          <header class="check-row-head">
            <strong>{{ view.title }}</strong>
            <span class="check-row-status" :class="view.check.ok ? 'ok' : 'fail'">{{ view.statusText }}</span>
          </header>
          <p class="check-row-summary">{{ view.check.summary }}</p>
          <p class="check-row-basis" v-if="basisOpenRow === view.id" data-testid="check-basis">
            复核依据：{{ evidenceBasis(view.id) }}
          </p>
          <div class="check-row-actions">
            <button
              class="btn primary"
              type="button"
              :data-testid="index === 0 ? 'execute-check' : `execute-check-${view.id}`"
              @click="revealBasis(view.id)"
            >
              执行该检查
            </button>
            <button class="link" type="button" @click="revealBasis(view.id)">
              查看复核依据
            </button>
          </div>
        </article>
        <p v-if="!checkViews.length" class="delivery-empty">本次交付没有可展开的检查行。</p>
      </div>

      <div v-if="selected.receipts.length" class="delivery-receipt" data-testid="delivery-receipt">
        <h4>收件登记</h4>
        <p v-for="receipt in selected.receipts" :key="receipt.id">
          已由 {{ receipt.by }} 以「{{ receipt.mode }}」接收 {{ receipt.rowIds.length }} 笔（
          {{ receipt.sampleNos.join('、') }}）；文件 {{ short(receipt.fileDigest) }}，依据
          {{ short(receipt.evidenceDigest) }}。
          <span v-if="receipt.frozenSnapshot">收件按冻结快照，与当前业务表存在差异。</span>
        </p>
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

import {
  type Delivery,
  type DeliverySupplement,
  type DeliveryCheck,
  deliveryStorageKey,
  listDeliveries,
} from '@/data/delivery'
import {
  addSupplement,
  beginDownload,
  buildDeliveryFile,
  claimDelivery,
  completeDownload,
  deliveryHandoff,
  deliveryStaleness,
  executeDeliveryCheck,
  holdClaim,
  interruptDownload,
  issueDelivery,
  receiveDelivery,
  resolveSupplement,
} from '@/api/delivery-service'
import { saveTextFile } from '@/api/local-service'

interface QueryRow {
  id: number
}

interface DeliveryCheckView {
  check: DeliveryCheck
  id: number
  title: string
  statusText: string
}

interface Notice {
  tone: 'ok' | 'warn' | 'error'
  text: string
}

const props = withDefaults(
  defineProps<{
    moduleKey: string
    /** 交付所属模块（复核页接收分析清单交付时仍取 analysis 的交付） */
    deliveryModule?: string
    role?: 'issue' | 'review' | 'both'
    /** 页面上一次查询实际命中的记录 */
    queryRows?: QueryRow[]
    /** 上一次实际执行的查询条件（用于交付说明，不参与取数） */
    queryFilters?: Record<string, string>
    discover?: Record<string, string>
  }>(),
  { role: 'both', queryRows: () => [], discover: () => ({}) },
)

const panelRef = ref<HTMLElement | null>(null)
const checksRef = ref<HTMLElement | null>(null)
const deliveries = ref<Delivery[]>([])
const selectedId = ref('')
const notices = ref<Record<string, Notice>>({})
const issueNotice = ref<Notice | null>(null)
const checksOpen = ref(false)
const checkViews = ref<DeliveryCheckView[]>([])
const checkSummary = ref('')
const basisOpenRow = ref<number | null>(null)
const supplementDraft = ref('')
const supplementTarget = ref('')

const selected = computed(() => deliveries.value.find((item) => item.id === selectedId.value) ?? null)
const staleInfo = computed(() => (selected.value ? deliveryStaleness(selected.value.id) : { changedRowIds: [], missingRowIds: [], stale: false }))
const receiveBlocked = computed(() => {
  if (!selected.value) return ''
  const pending = selected.value.supplements.filter((item) => item.approved && !item.resolvedAt)
  if (selected.value.status === '待补说明' && pending.length) {
    return `保留原领件待办：新增说明 ${pending.map((item) => item.id).join('、')} 尚未核对，复核席不能推进到已接收。`
  }
  return ''
})

watch(selectedId, () => {
  checksOpen.value = false
  checkViews.value = []
  checkSummary.value = ''
  basisOpenRow.value = null
  supplementDraft.value = ''
  supplementTarget.value = selected.value?.rows[0]?.analysisNo ?? ''
})

function short(value: string | undefined): string {
  return value ? value.slice(0, 12) : '—'
}

function noticeFor(id: string): Notice | undefined {
  return notices.value[id]
}

function setNotice(id: string, tone: Notice['tone'], text: string) {
  notices.value = { ...notices.value, [id]: { tone, text } }
}

function reload() {
  deliveries.value = listDeliveries(props.deliveryModule ?? props.moduleKey)
  if (!selectedId.value && deliveries.value.length) {
    selectedId.value = deliveries.value[0].id
  }
  if (selectedId.value && !deliveries.value.some((item) => item.id === selectedId.value)) {
    selectedId.value = deliveries.value[0]?.id ?? ''
  }
}

function select(id: string) {
  selectedId.value = id
}

/** 导出 = 发起交付：冻结当前查询已命中的记录 */
function issue() {
  issueNotice.value = null
  const snapshot = props.queryRows.map((item) => Number(item.id))
  const issued = issueDelivery(props.moduleKey, props.queryFilters ?? {}, '质量员', { rowIds: snapshot })
  if (!issued.ok || !issued.delivery) {
    issueNotice.value = { tone: 'error', text: issued.message }
    setNotice(selectedId.value, 'error', issued.message)
    return
  }
  selectedId.value = issued.delivery.id
  issueNotice.value = { tone: 'ok', text: issued.message }
  reload()
  // 交付结果紧跟在本次查询之后展示，把面板送回当前视口
  requestAnimationFrame(() => {
    panelRef.value?.scrollIntoView({ block: 'start', behavior: 'auto' })
  })
}

function download(id: string) {
  const delivery = deliveries.value.find((item) => item.id === id)
  if (!delivery) return
  const begun = beginDownload(id)
  if (!begun.ok) {
    setNotice(id, 'error', begun.message)
    return
  }
  const file = buildDeliveryFile(delivery)
  try {
    saveTextFile(file.filename, file.content)
  } catch (error) {
    interruptDownload(id, '下载在保存前中断，可重试')
    setNotice(id, 'error', `保存文件失败：${error instanceof Error ? error.message : '未知原因'}，可回到本交付重试`)
    reload()
    return
  }
  const done = completeDownload(id, file)
  setNotice(id, done.ok ? 'ok' : 'error', done.message)
  reload()
}

function claim(id: string) {
  const handoff = deliveryHandoff(id)
  if (!handoff.ok) {
    setNotice(id, 'error', handoff.message)
    return
  }
  const result = claimDelivery(id, {
    sourceDigest: handoff.sourceDigest,
    evidenceDigest: handoff.evidenceDigest,
    fileDigest: handoff.fileDigest,
  })
  setNotice(id, result.ok ? 'ok' : 'error', result.message)
  reload()
}

function openChecks() {
  const delivery = selected.value
  if (!delivery) return
  const result = executeDeliveryCheck(delivery.id)
  if (!result.ok) {
    setNotice(delivery.id, 'error', result.message)
    return
  }
  checkSummary.value = result.message
  const frozen = new Map(delivery.rows.map((item) => [item.id, item]))
  checkViews.value = delivery.evidence
    .filter((item) => item.rowId > 0)
    .map((entry) => {
      const row = frozen.get(entry.rowId)
      const linked = delivery.checks.filter((check) => entry.checkIds.includes(check.id))
      return {
        check: linked[0] ?? {
          id: `${delivery.id}-${entry.rowId}`,
          type: '联动通知',
          triggerModule: delivery.module,
          targetModule: delivery.module,
          summary: entry.basis,
          detail: entry.basis,
          ok: !row?.row.abnormal,
          affectedRowIds: [entry.rowId],
          affectedCount: 1,
        },
        id: entry.rowId,
        title: `${entry.analysisNo} · 样品 ${entry.sampleNo}`,
        statusText: linked.some((check) => !check.ok) ? '有异常' : '通过',
      }
    })
  checksOpen.value = true
  basisOpenRow.value = null
  setNotice(delivery.id, result.consistent ? 'ok' : 'warn', result.message)
  reload()
  // 检查明细紧贴页面上沿展开：执行按钮与所选记录的复核依据都在首屏内可操作
  requestAnimationFrame(() => {
    checksRef.value?.scrollIntoView({ block: 'start', behavior: 'auto' })
  })
}

function revealBasis(rowId: number) {
  const delivery = selected.value
  if (!delivery) return
  const result = executeDeliveryCheck(delivery.id, rowId)
  if (!result.ok) {
    setNotice(delivery.id, 'error', result.message)
    return
  }
  basisOpenRow.value = rowId
  const row = delivery.rows.find((item) => item.id === rowId)
  const linked = delivery.checks.filter((check) => check.affectedRowIds.includes(rowId))
  setNotice(
    delivery.id,
    'ok',
    `已执行所选记录 ${row?.analysisNo ?? rowId} 的检查：${
      linked.length ? linked.map((check) => check.summary).join('；') : '无关联检查项'
    }；依据取本交付冻结版本`,
  )
}

function evidenceBasis(rowId: number): string {
  return selected.value?.evidence.find((item) => item.rowId === rowId)?.basis ?? '—'
}

function claimHold(id: string) {
  const result = holdClaim(id)
  setNotice(id, result.ok ? 'warn' : 'error', result.message)
  reload()
}

function addSupplementNote(id: string) {
  const delivery = deliveries.value.find((item) => item.id === id)
  if (!delivery) return
  const analysisNo = supplementTarget.value || delivery.rows[0]?.analysisNo || ''
  if (!supplementDraft.value.trim()) {
    setNotice(id, 'error', '请填写复核说明内容')
    return
  }
  const result = addSupplement(id, analysisNo, supplementDraft.value.trim())
  setNotice(id, result.ok ? 'ok' : 'error', result.message)
  if (result.ok) supplementDraft.value = selected.value ? '' : supplementDraft.value
  reload()
}

function resolveNote(id: string, supplement: DeliverySupplement) {
  const result = resolveSupplement(id, supplement.id, '已核对，说明与原有分析一致')
  setNotice(id, result.ok ? 'ok' : 'error', result.message)
  reload()
}

/** 导出按钮：按本次查询发起交付并立即生成文件（文件内容与查询页对象同源） */
async function exportFromQuery() {
  issue()
  const delivery = selected.value
  if (!delivery) return
  download(delivery.id)
}

defineExpose({ exportFromQuery })

function receive(id: string, mode: 'direct' | 'supplement' | 'frozen') {
  const delivery = deliveries.value.find((item) => item.id === id)
  if (!delivery) return
  const handoff = deliveryHandoff(id)
  const result = receiveDelivery(id, {
    mode,
    sourceDigest: mode === 'frozen' ? undefined : handoff.sourceDigest,
    fileDigest: mode === 'frozen' ? undefined : handoff.fileDigest,
    evidenceDigest: mode === 'supplement' ? delivery.evidenceDigest : handoff.evidenceDigest,
  })
  setNotice(id, result.ok ? 'ok' : 'error', result.message)
  reload()
}

onMounted(() => {
  reload()
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', (event) => {
      if (event.key === deliveryStorageKey()) reload()
    })
  }
})
</script>

<style scoped>
.delivery-panel {
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 14px 16px;
  margin: 0 0 14px;
}
.delivery-head {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  align-items: flex-start;
  flex-wrap: wrap;
}
.delivery-head h3 {
  margin: 0 0 4px;
  font-size: 16px;
}
.delivery-desc {
  margin: 0;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.6;
}
.delivery-head-actions,
.delivery-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.delivery-list {
  display: flex;
  gap: 8px;
  overflow-x: auto;
  padding: 10px 0;
}
.delivery-chip {
  flex: none;
  display: flex;
  gap: 8px;
  align-items: center;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #f7faf8;
  padding: 6px 10px;
  cursor: pointer;
  font: inherit;
  font-size: 12px;
}
.delivery-chip.active {
  border-color: var(--brand);
  box-shadow: 0 0 0 2px rgb(23 88 73 / 15%);
}
.delivery-chip-id {
  font-weight: 700;
}
.delivery-chip-status {
  color: var(--brand);
}
.delivery-detail {
  border-top: 1px solid var(--border);
  margin-top: 6px;
  padding-top: 12px;
}
.delivery-detail-head {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 13px;
}
.delivery-detail-sub {
  margin: 4px 0 0;
  color: var(--muted);
  font-size: 12px;
}
.delivery-digests {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11px;
  color: var(--muted);
  font-family: 'IBM Plex Mono', monospace;
}
.delivery-status {
  font-weight: 700;
  color: var(--brand);
}
.delivery-notice {
  margin: 10px 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.6;
  border: 1px solid transparent;
}
.delivery-notice.ok {
  background: #eef7ef;
  border-color: #b8ddc0;
  color: #1d5b2c;
}
.delivery-notice.warn {
  background: #fff8e6;
  border-color: #eed79a;
  color: #7a5607;
}
.delivery-notice.error {
  background: #fdf0ef;
  border-color: #edc0bc;
  color: #8a1f14;
}
.delivery-blocked,
.delivery-stale {
  margin: 8px 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  background: #fff8e6;
  border: 1px solid #eed79a;
  color: #7a5607;
}
.delivery-download-state {
  font-size: 12px;
  color: var(--muted);
  margin: 10px 0;
}
.delivery-supplements {
  margin-top: 12px;
  font-size: 13px;
}
.delivery-supplements h4 {
  margin: 0 0 6px;
  font-size: 13px;
}
.delivery-supplements ul {
  margin: 0 0 10px;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.delivery-supplements li {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: center;
  font-size: 12px;
}
.supplement-id {
  font-family: 'IBM Plex Mono', monospace;
}
.supplement-state {
  color: #7a5607;
}
.supplement-form {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  align-items: flex-end;
}
.supplement-form label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.supplement-form input,
.supplement-form select {
  font: inherit;
  border: 1px solid #9eafa4;
  border-radius: 6px;
  padding: 6px 8px;
}
.delivery-checks {
  margin-top: 14px;
  border-top: 1px solid var(--border);
  padding-top: 10px;
}
.delivery-checks-summary {
  font-size: 12px;
  color: var(--muted);
  margin: 0 0 10px;
}
.check-row {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px;
  margin-bottom: 8px;
  background: #fbfdfb;
}
.check-row-head {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
}
.check-row-status.ok {
  color: #1d5b2c;
}
.check-row-status.fail {
  color: #8a1f14;
}
.check-row-summary {
  margin: 6px 0;
  font-size: 12px;
  color: var(--muted);
}
.check-row-basis {
  margin: 6px 0;
  padding: 8px;
  border-radius: 6px;
  background: #eef4ef;
  font-size: 12px;
  line-height: 1.6;
}
.check-row-actions {
  display: flex;
  gap: 10px;
  align-items: center;
}
.delivery-receipt {
  margin-top: 12px;
  border-top: 1px solid var(--border);
  padding-top: 8px;
  font-size: 12px;
  color: var(--muted);
}
.delivery-receipt h4 {
  margin: 0 0 6px;
  font-size: 13px;
  color: var(--ink, #192e27);
}
.delivery-empty {
  color: var(--muted);
  font-size: 12px;
  margin: 8px 0;
}
</style>
