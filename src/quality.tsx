import { useEffect, useRef, useState } from 'react'
import { Activity, Laptop, Plus } from 'lucide-react'
import { ProbeSetup, deviceStates } from './probe-setup.tsx'
import { compatibleProbe, maxQualityNodes, minimumProbeVersion, probeQueueLimit, qualityDefaults } from '../shared/quality-options.ts'
import type { ProbeDevice, Progress, QualityConfig, QualityJob, QualityReport } from '../shared/quality.ts'
import { useProject } from './project.tsx'
import { Alert, Badge, Button, Disclosure, Field, FieldGroup, FieldLegend, FieldSet, Modal, NativeSelect, NativeSelectOption, Toggle, formatTime } from './ui.tsx'
import { ReportView, byteSize } from './quality-report.tsx'
import { asError } from './errors.ts'

export const jobNames: Record<QualityJob['status'], string> = { waiting: '等待探针', running: '检测中', completed: '已完成', failed: '检测失败', expired: '任务已过期', cancelled: '已取消' }
export const stageNames: Record<Progress['stage'], string> = { starting: '启动独立核心', latency: '采样延迟与出口', bandwidth: '测试下载速度', ai: '检查 AI 平台', uploading: '上传检测结果' }
export const historyTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
export const live = (job: QualityJob) => job.status === 'waiting' || job.status === 'running'
export const canQueue = (d: ProbeDevice) => d.status !== 'offline' && compatibleProbe(d) && d.waiting < probeQueueLimit
export function networkLabel(d: ProbeDevice) {
  const stack = d.ipStack === 'dual' ? '双栈' : d.ipStack?.toUpperCase()
  return [d.localRegion, d.localIsp, stack].filter(Boolean).join(' · ') || '网络信息待采集'
}
export function NumberChoice({ label, value, options, onChange, unit = '' }: { label: string; value: number; options: number[]; onChange: (n: number) => void; unit?: string }) {
  return <Field label={label}><NativeSelect value={value} onChange={e => onChange(Number(e.target.value))}>{options.map(n => <NativeSelectOption key={n} value={n}>{n}{unit}</NativeSelectOption>)}</NativeSelect></Field>
}
export function useQualityWorkspace() {
  const { call } = useProject()
  const [jobs, setJobs] = useState<QualityJob[] | null>(null)
  const [devices, setDevices] = useState<ProbeDevice[]>([])
  const [listError, setListError] = useState('')
  const [refreshCount, setRefreshCount] = useState(0)
  const serial = useRef(0)
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    async function poll() {
      const order = serial.current
      try {
        const [next, computer] = await Promise.all([call('quality/jobs'), call('quality/devices')])
        if (!active || order !== serial.current) return
        setListError('')
        setJobs(next)
        setDevices(computer)
        timer = setTimeout(poll, next.some(live) ? 2500 : 8000)
      } catch (cause) {
        if (active && order === serial.current) {
          setListError(asError(cause).message)
          timer = setTimeout(poll, 5500)
        }
      }
    }
    void poll()
    return () => { active = false; clearTimeout(timer) }
  }, [call, refreshCount])
  const refresh = () => {
    serial.current++
    setRefreshCount(v => v + 1)
  }
  return { jobs, setJobs, devices, listError, refresh, serial }
}
function QualityDialog({ selected, filtered, close, supplement, bandwidth }: { selected: string[]; filtered: string[]; close: () => void; supplement?: boolean; bandwidth?: boolean }) {
  const { state, call, quality } = useProject()
  const preference = 'submeld.quality.target.' + state.id
  const { jobs, setJobs, devices, listError, refresh, serial } = useQualityWorkspace()
  const [focus, setFocus] = useState<string | null>(supplement ? 'new' : null)
  const [choice, setChoice] = useState(() => { try { return localStorage.getItem(preference) ?? '' } catch { return '' } })
  const [replacement, setReplacement] = useState('')
  const [report, setReport] = useState<QualityReport | null>(null)
  const [error, setError] = useState('')
  const [reportError, setReportError] = useState('')
  const readError = listError || reportError
  const [busy, setBusy] = useState(false)
  const [probeBusy, setProbeBusy] = useState(false)
  const [scope, setScope] = useState(selected.length ? 'selected' : 'filtered')
  const [config, setConfig] = useState<QualityConfig>({ ...qualityDefaults, bandwidth: bandwidth ?? qualityDefaults.bandwidth })
  const keys = scope === 'selected' ? selected : filtered
  const job = focus === 'new' ? null : jobs?.find(item => item.id === focus) ?? jobs?.[0] ?? null
  const eligible = devices.filter(canQueue)
  const target = eligible.some(d => d.id === choice) ? choice : eligible.length === 1 ? eligible[0].id : ''
  const targetDevice = devices.find(d => d.id === target)
  const waiting = jobs?.filter(j => j.status === 'waiting' && j.targetDeviceId === (job ? job.targetDeviceId : target))
    .sort((a, b) => (a.enqueuedAt ?? a.createdAt).localeCompare(b.enqueuedAt ?? b.createdAt)) ?? []
  const alternatives = eligible.filter(d => d.id !== job?.targetDeviceId)
  const newForm = !!jobs && !job
  const set = <K extends keyof QualityConfig>(key: K, value: QualityConfig[K]) => setConfig(c => ({ ...c, [key]: value }))
  useEffect(() => {
    let active = true
    setReport(null)
    setReportError('')
    if (job?.status === 'completed') call(`quality/report?id=${job.id}`)
      .then(value => { if (active) { setReport(value); quality.refresh() } }).catch(cause => { if (active) setReportError(asError(cause).message) })
    return () => { active = false }
  }, [job?.id, job?.status, call, quality.refresh])
  async function action(work: () => Promise<void>) {
    if (busy) return
    setBusy(true); setError(''); serial.current++
    try { await work() } catch (cause) { setError(asError(cause).message) }
    finally { setBusy(false); refresh() }
  }
  function receive(value: QualityJob) {
    setFocus(value.id)
    setJobs(current => [value, ...(current ?? []).filter(j => j.id !== value.id)])
  }
  const invalidScope = !keys.length || keys.length > maxQualityNodes
  const invalidConfig = !config.basic && !config.ai
  const blocked = invalidScope || !targetDevice || Boolean(listError) || invalidConfig
  async function dispatch() {
    receive(await call('quality/queue', { keys, config: config.basic ? config : { ...config, bandwidth: false }, targetDeviceId: target }))
    try { localStorage.setItem(preference, target) } catch { /* Selection still works without browser storage. */ }
  }
  return <Modal title="节点质量检测" detail="从个人电脑的网络环境测量节点。" wide={job?.status === 'completed'} onClose={() => { if (!busy && !probeBusy) close() }}
    footer={newForm ? <><span className="quality-footer-note">{keys.length} 个节点{config.basic && config.bandwidth && ' · 下载最多 ' + byteSize(keys.length * config.mebibytes * 1024 ** 2)}</span>
      <Button variant="primary" icon={Activity} busy={busy} disabled={blocked} onClick={() => action(dispatch)}>创建检测任务</Button></> : undefined}>
    <div className="quality-workspace">
      {!!jobs?.length && <div className="quality-history"><NativeSelect aria-label="检测记录" value={job?.id ?? 'new'} onChange={e => { setFocus(e.target.value); setError('') }}>
        {newForm && <NativeSelectOption value="new">新建检测</NativeSelectOption>}
        {jobs.map(j => <NativeSelectOption key={j.id} value={j.id}>{jobNames[j.status]} · {j.targetDeviceName || '历史任务'} · {j.total} 个节点 · {historyTime.format(new Date(j.createdAt))}</NativeSelectOption>)}</NativeSelect>
        {!newForm && <Button icon={Plus} size="small" onClick={() => { setFocus('new'); setError('') }}>新建检测</Button>}</div>}
      {job && <p className="field-note muted quality-job-origin">{job.targetDeviceName || (job.status === 'waiting' ? '待指定探针' : '历史探针')} · {formatTime(job.createdAt)} · {job.total} 个节点</p>}
      {waiting.length > 0 && (newForm || job && live(job)) && <Disclosure compact title={'探针等待队列 · ' + waiting.length + '/' + probeQueueLimit}>
        <ol className="probe-queue">{waiting.map((item, index) => <li key={item.id}><span>{index + 1}. {item.total} 个节点 · {historyTime.format(new Date(item.createdAt))}</span>
          <Button size="small" variant="ghost" onClick={() => { setFocus(item.id); setReplacement('') }}>查看任务</Button>
          <Button size="small" variant="ghost" disabled={busy} onClick={() => action(async () => { await call('quality/cancel', { id: item.id }) })}>取消排队</Button></li>)}</ol>
      </Disclosure>}
      {error && <Alert tone="danger">{error}</Alert>}
      {readError && <Alert tone="danger" action={<Button size="small" onClick={refresh}>重新读取</Button>}>{readError}</Alert>}
      {!jobs && !readError && <p role="status" className="muted">正在读取检测记录…</p>}
      {newForm && <>
        <div className="quality-heading"><div><h3 className="quality-title">检测范围</h3><p className="muted">探针仅领取本次范围内的节点连接参数。</p></div>
          <NativeSelect aria-label="检测范围" value={scope} onChange={e => setScope(e.target.value)}>
            {!!selected.length && <NativeSelectOption value="selected">已勾选 · {selected.length} 个</NativeSelectOption>}
            {!supplement && <NativeSelectOption value="filtered">当前筛选 · {filtered.length} 个</NativeSelectOption>}
          </NativeSelect></div>
        {invalidScope && <Alert tone="warning">{!keys.length ? '当前范围没有节点，请先导入节点或调整筛选。' : '单次最多检测 ' + maxQualityNodes + ' 个节点，请缩小范围。'}</Alert>}
        {!!devices.length && <FieldSet><FieldLegend variant="label">执行探针</FieldLegend><div className="probe-choices">
          {devices.map(d => <label className="probe-choice" key={d.id}>
            <input type="radio" name="targetDevice" aria-label={d.remark || d.name} checked={d.id === target} disabled={!canQueue(d)} onChange={() => setChoice(d.id)} />
            <span><strong>{d.remark || d.name}</strong><small>{networkLabel(d)}</small>
              <small>{d.agentVersion ? '探针 ' + d.agentVersion : '旧版探针'}{d.mihomoVersion && ' · Mihomo ' + d.mihomoVersion}</small></span>
            <span className="probe-load"><Badge tone={d.status === 'offline' ? 'neutral' : d.status === 'busy' ? 'warning' : 'success'}>{deviceStates[d.status]}</Badge>
              <small>{!compatibleProbe(d) ? '需更新至 ' + minimumProbeVersion : d.waiting >= probeQueueLimit ? '队列已满' : '排队 ' + d.waiting + '/' + probeQueueLimit}</small></span>
          </label>)}</div></FieldSet>}
        {!devices.length && <ProbeSetup devices={devices} refresh={refresh} onBusyChange={setProbeBusy} />}
        {targetDevice && <p className="field-note muted">最近心跳 {formatTime(targetDevice.lastSeenAt)}</p>}
        <section className="quality-section"><Toggle label="常规质量检测" checked={config.basic} onChange={v => setConfig(c => ({ ...c, basic: v, bandwidth: v ? c.bandwidth : false }))}
          detail="校验 Google 与 YouTube 真实连通性、测量 TLS/HTTPS 延迟与丢包率，自动排除送中节点并更新可用率。" />
          <FieldGroup className="form-grid">{config.basic && <NumberChoice label="每族正式采样次数" value={config.rounds} options={[2, 3, 5, 8]} onChange={n => set('rounds', n)} unit=" 次" />}
            <NumberChoice label="并行节点数" value={config.concurrency} options={[1, 3, 6, 8, 12]} onChange={n => set('concurrency', n)} /></FieldGroup></section>
        <section className="quality-section"><Toggle label="下载测速" checked={config.basic && config.bandwidth} disabled={!config.basic} onChange={v => set('bandwidth', v)}
          detail="仅测真连通节点，通过 Google 边缘持续拉流评估视频播放稳定性与带宽，达到时长或流量上限即停止。" />
          {config.basic && config.bandwidth && <FieldGroup className="form-grid three"><NumberChoice label="单节点流量" value={config.mebibytes} options={[1, 2, 4, 8, 16, 32]} unit=" MiB" onChange={n => set('mebibytes', n)} />
            <NumberChoice label="最长时长" value={config.seconds} options={[2, 5, 10, 15]} unit=" 秒" onChange={n => set('seconds', n)} />
            <NumberChoice label="下载并发" value={config.speedConcurrency} options={[1, 2]} onChange={n => set('speedConcurrency', n)} /></FieldGroup>}</section>
        <section className="quality-section"><Toggle label="AI 平台检测" checked={config.ai} onChange={v => set('ai', v)}
          detail="逐节点检查 ChatGPT Web、ChatGPT APP、Gemini Web 与 Antigravity 的公开入口。弱网节点会跳过。" /></section>
        {invalidConfig && <Alert tone="warning">常规质量检测和 AI 平台检测至少启用一项。</Alert>}
      </>}
      {job?.status === 'waiting' && <>
        <div className="quality-heading"><div><h3 className="quality-title"><Laptop aria-hidden="true" />等待{job.targetDeviceName ? ' ' + job.targetDeviceName + ' 执行' : '改派探针'}</h3>
          <p className="muted">{job.total} 个节点 · 任务保留至 {formatTime(job.expiresAt)}</p></div><Badge tone="warning">已排队</Badge></div>
        <div className="actions">{alternatives.length > 0 && <><NativeSelect aria-label="改派在线探针" value={replacement} onChange={e => setReplacement(e.target.value)}>
          <NativeSelectOption value="">选择在线探针</NativeSelectOption>{alternatives.map(d => <NativeSelectOption key={d.id} value={d.id}>{d.remark || d.name}</NativeSelectOption>)}</NativeSelect>
          <Button size="small" disabled={!alternatives.some(d => d.id === replacement) || busy} onClick={() => action(async () => { receive(await call('quality/reassign', { id: job.id, targetDeviceId: replacement })); setReplacement('') })}>改派任务</Button></>}
          <Button size="small" variant="ghost" disabled={busy} onClick={() => action(async () => { await call('quality/cancel', { id: job.id }) })}>取消任务</Button></div>
      </>}
      {job?.status === 'running' && <div className="quality-running" role="status"><div className="quality-heading"><h3 className="quality-title">{stageNames[job.progress.stage]}</h3><Badge tone="success" dot>探针已连接</Badge></div>
        <progress aria-label="本阶段检测进度" max={Math.max(1, job.progress.total)} value={job.progress.done} /><p>{job.progress.done} / {job.progress.total} 项 · 关闭面板后检测会继续。</p>
        <Button size="small" busy={busy} onClick={() => action(async () => { await call('quality/cancel', { id: job.id }) })}>取消任务</Button></div>}
      {job?.status === 'completed' && (report?.jobId === job.id ? <ReportView key={job.id} report={report} /> : !readError && <p role="status">正在读取报告…</p>)}
      {job && !live(job) && job.status !== 'completed' && <Alert tone={job.status === 'failed' ? 'danger' : 'info'} title={jobNames[job.status]}>
        {job.failure === 'disconnected' ? '服务端已超过两分钟未收到探针进度。' : job.failure === 'probe_error' ? '请查看电脑上的服务日志，再创建检测任务。' : '可用当前节点范围重新创建任务。'}</Alert>}
      {jobs && (!newForm || devices.length > 0) && <ProbeSetup devices={devices} refresh={refresh} onBusyChange={setProbeBusy} />}
    </div>
  </Modal>
}
export function QualityControl({ selected, filtered, supplement = false, bandwidth = false }: { selected: string[]; filtered: string[]; supplement?: boolean; bandwidth?: boolean }) {
  const [open, setOpen] = useState(false)
  return <><Button icon={Activity} size="small" onClick={() => setOpen(true)}>{supplement ? '补测 ' + selected.length + ' 个节点' : '质量检测'}</Button>
    {open && <QualityDialog selected={selected} filtered={filtered} supplement={supplement} bandwidth={bandwidth} close={() => setOpen(false)} />}</>
}
