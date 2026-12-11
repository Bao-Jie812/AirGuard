import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  CLIENT_ID,
  CONTROL_TOPIC,
  EVENT_TOPIC,
  EVENT_TOPIC_PREFIX,
  EVIDENCE_TOPIC,
  EVIDENCE_TOPIC_PREFIX,
  EVIDENCE_UPLOAD_TOPIC,
  SENSOR_TOPIC,
  SENSOR_TOPIC_PREFIX,
  getMqttClient,
} from '../services/mqttClient'
import { compressImageToDataUrl } from '../services/imageCompress'
import {
  fetchNanjingWeather,
  type NanjingWeather,
} from '../services/weather'
import type { ActionType, PriorityAssessment, ZoneStatus } from '../data/types'
import { isActiveEventStatus } from '../data/events'
import { getZoneName, ZONES } from '../data/zones'
import { assessZoneAnomaly, type MetricAnomaly } from '../domain/anomaly'
import { ACTION_TYPE_LABELS } from '../domain/constants'
import {
  assessAllZones,
  zoneStatusFromMetrics,
  type PriorityEventInfo,
} from '../domain/priority'
import { useAppStore } from './AppStore'
import { useToast } from './ToastContext'
import {
  appendLivePoint,
  clearLiveHistory,
  loadLiveHistory,
  saveLiveHistory,
  type LivePoint,
} from './liveStore'

export type { LivePoint } from './liveStore'

export interface LiveSensorReading {
  zoneId: string
  pm25: number
  co2: number
  /** 人流密度（人/㎡），与 METRIC_META.crowdDensity 同口径 */
  crowdLevel: number
  status: ZoneStatus
  time: string
  receivedAt: number
  /**
   * 手动演示标记：报文带 "isManual": true（MQTTX 等手动发送）时为真。
   * ML 隐患预警弹窗只在手动演示模式下触发；simulator 自动数据不携带此字段。
   */
  isManual?: boolean
}

export type MqttStatus = 'connecting' | 'online' | 'reconnecting' | 'offline'

/**
 * ML 隐患预警：固定规则未达警戒（正常/关注），但轻量 ML（Z-score
 * 滑动窗口）判定 ANOMALY —— 读数虽未超标，却显著偏离近期历史分布，
 * 属于缓慢爬升早期或传感器漂移等潜在风险，需要人工复核。
 */
export interface MlHiddenAlert {
  zoneId: string
  /** z 超过阈值的异常指标明细（可能多个） */
  metrics: MetricAnomaly[]
  /** 各指标 |z| 最大值，用于多区域同时触发时排序 */
  maxAbsZ: number
  /** ML 基线窗口样本数（佐证判定可信度） */
  sampleSize: number
  /** 本次持续偏离的首次检测时间（弹窗展示期间保持不变） */
  detectedAt: number
}

/**
 * ML 隐患干预记录：规则尚未越限（无事件可挂）时登记的轻量 Action，
 * 不进入 AppStore 的 Event/Action 业务状态机，仅保存在当前会话。
 * 登记后持续跟踪该区域：ML verdict 回到 NORMAL → 隐患自动解除；
 * 规则越限（ALERT/CRITICAL）→ 移交常规事件流程，跟踪结束。
 */
export interface MlIntervention {
  id: string
  zoneId: string
  /** 干预动作类型（默认 VENTILATION = 开启新风系统） */
  type: ActionType
  label: string
  actionAt: string
  operator: string
  /** 干预时刻的异常指标快照（z 值等） */
  metrics: MetricAnomaly[]
  maxAbsZ: number
}

export interface WeatherState {
  status: 'LOADING' | 'VALID' | 'TIMEOUT' | 'ERROR'
  data: NanjingWeather | null
  message?: string
}

export interface DispositionPayload {
  zoneId: string
  eventId: string
  type: ActionType
  actionAt: string
  status: 'HANDLING'
  operator: string
  clientId: string
}

/** 人工拍照留档记录（Web 上传 / H5 拍照，经 MQTT 多端同步） */
export interface ManualObservation {
  id: string
  zoneId: string
  observedAt: string
  fileName: string
  /** 压缩后的 JPEG dataURL；图片无法解码时为 null（仅保留元数据，不伪造图片） */
  imageUrl: string | null
  origin: 'WEB' | 'H5'
  operator: string
  clientId: string
  /** true = 通过 MQTT 从其他终端接收 */
  viaMqtt: boolean
}

export interface AddObservationInput {
  zoneId: string
  file: File
  origin: 'WEB' | 'H5'
}

export type AddObservationResult =
  // synced=true：已即时发布；false：MQTT 离线，已入待发队列，重连后自动补发。
  // eventId：照片挂入的事件；该区域无未关闭事件时为 null（仅全局留档）
  | { ok: true; synced: boolean; eventId: string | null }
  | { ok: false; message: string }

/** 会话内最多保留的人工观察条数（图片为 dataURL，需控制内存占用） */
const MAX_MANUAL_OBSERVATIONS = 30

/** 忽略公共 Broker 上过大的异常报文（正常压缩图 base64 远低于此值） */
const MAX_EVIDENCE_IMAGE_CHARS = 400_000

/**
 * 人工观察 MQTT 待发队列的持久化键。
 * iPad 拍照会调起全屏相机 UI，Safari 在此期间挂起 WebSocket ——
 * 拍完照回来瞬间 client.connected 为 false，若直接放弃发布则照片
 * 永久丢失（实测 mqtt.js 自带离线排队不可靠）。应用层队列落
 * localStorage，重连后自动补发，页面刷新也不丢。
 */
const OBSERVATION_OUTBOX_KEY = 'airguard.evidence.outbox.v1'
/** 待发队列上限：每条约几十 KB（压缩图 dataURL），防止挤爆 localStorage */
const OBSERVATION_OUTBOX_MAX = 10

interface PendingObservation {
  topic: string
  /** 完整报文 JSON（含 kind 字段），原样透传不重序列化 */
  payload: string
}

function loadObservationOutbox(): PendingObservation[] {
  try {
    const raw = window.localStorage.getItem(OBSERVATION_OUTBOX_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is PendingObservation =>
        !!item &&
        typeof item === 'object' &&
        typeof (item as PendingObservation).topic === 'string' &&
        typeof (item as PendingObservation).payload === 'string',
    )
  } catch {
    return []
  }
}

function saveObservationOutbox(items: PendingObservation[]): void {
  try {
    window.localStorage.setItem(OBSERVATION_OUTBOX_KEY, JSON.stringify(items))
  } catch {
    // 存储不可用时队列退化为内存态，不影响在线同步
  }
}

interface LiveDataValue {
  mqttStatus: MqttStatus
  readings: Record<string, LiveSensorReading>
  /** 持久化的实时历史序列（localStorage），所有图表与评估的唯一数据源 */
  histories: Record<string, LivePoint[]>
  /** 由实时历史计算的区域优先级 */
  priorities: PriorityAssessment[]
  /**
   * 当前首要关注区域：实时 Priority 排名第一。
   * 与优先级表格使用同一份 assessAllZones 排序结果，保证顶部与列表一致。
   */
  topZoneId: string | null
  weather: WeatherState
  refreshWeather: () => void
  publishDisposition: (zoneId: string, payload: DispositionPayload) => void
  /** 向 airguard/control 发送控制指令（联动演戏：通知模拟器进入恢复模式） */
  publishControl: (payload: Record<string, unknown>) => void
  /** 人工拍照留档（本端上传 + MQTT 接收的其他端记录），仅保存在当前会话 */
  manualObservations: ManualObservation[]
  /** 生成一条人工观察记录：本地入库 + MQTT 同步压缩图（离线时入待发队列，重连自动补发） */
  addManualObservation: (
    input: AddObservationInput,
  ) => Promise<AddObservationResult>
  /** 当前待处理的 ML 隐患预警；null = 无。由 MlAlertModal 全局渲染 */
  mlAlert: MlHiddenAlert | null
  /**
   * 关掉预警（忽略 / 前往查看 / 记录干预 / ESC / 点遮罩）：
   * 该区域 3 分钟内不再重复弹窗；默认按“忽略”触发恶化，
   * 主动响应（如现场取证）可传 escalate:false 只关闭弹窗。
   */
  dismissMlAlert: (
    zoneId: string,
    options?: { escalate?: boolean },
  ) => void
  /** 新演示开始前清除旧的 ML 静默期与干预标记，确保立即重新评估。 */
  resetMlAlertForDemo: (zoneId: string) => void
  /** 演示计时结束后展示基于触发前基线计算的 ML 预警。 */
  showDemoMlAlert: (alert: MlHiddenAlert) => void
  /** 未解除的 ML 隐患干预记录（轻量 Action，不关联事件，仅当前会话） */
  mlInterventions: MlIntervention[]
  /**
   * 记录一次 ML 隐患干预（默认动作「开启新风系统」）：
   * 关闭弹窗、抑制该区域再弹、经 airguard/control 联动模拟器恢复；
   * Z-score 回落至正常区间后隐患自动解除（toast 通知）。
   */
  recordMlIntervention: (
    zoneId: string,
    metrics: MetricAnomaly[],
    maxAbsZ: number,
  ) => void
  clearLiveData: () => void
}

const LiveDataContext = createContext<LiveDataValue | null>(null)

const WEATHER_REFRESH_MS = 10 * 60 * 1000

/** ML 隐患预警防抖：同一区域被关掉后 3 分钟内不再重复弹窗 */
const ML_ALERT_SNOOZE_MS = 3 * 60 * 1000

/**
 * 手动演示模式窗口：某区域收到带 isManual:true 的读数后 60 秒内，
 * 该区域允许弹出 ML 隐患预警。simulator 自动数据产生的规则/ML 分歧
 * 一律不弹窗，仅在控制台记录（避免自动演示时弹窗干扰操作）。
 */
const MANUAL_MODE_WINDOW_MS = 60_000

/**
 * 防抖表持久化键（zoneId → 静默截止毫秒时间戳）。
 * 之前只存于 ref，刷新页面即丢失 —— 启动瞬间会无视刚设置的静默期
 * 再次弹窗；持久化后刷新不突破防抖。
 */
const ML_ALERT_SNOOZE_STORAGE_KEY = 'airguard.ml.alert.snooze.v1'

/** 启动时恢复未过期的防抖表；过期项与脏数据直接丢弃 */
function loadMlAlertSnooze(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(ML_ALERT_SNOOZE_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const now = Date.now()
    const result: Record<string, number> = {}
    for (const [zoneId, until] of Object.entries(parsed)) {
      if (typeof until === 'number' && Number.isFinite(until) && until > now) {
        result[zoneId] = until
      }
    }
    return result
  } catch {
    return {}
  }
}

function saveMlAlertSnooze(snooze: Record<string, number>): void {
  try {
    window.localStorage.setItem(
      ML_ALERT_SNOOZE_STORAGE_KEY,
      JSON.stringify(snooze),
    )
  } catch {
    // 存储不可用时退化为会话内防抖，不影响主流程
  }
}

/**
 * 设备时间与浏览器时间的最大允许偏差。
 * 超过时仍接收读数（不因设备时钟不准而丢数据），
 * 但事件时间改用接收时间，避免出现 1970 年或隔夜事件。
 */
const SENSOR_CLOCK_SKEW_MS = 10 * 60 * 1000

/** 物理量合理范围：过滤掉损坏报文或公共 Broker 上其他客户端的乱数 */
const SENSOR_LIMITS = {
  pm25: { min: 0, max: 1000 },
  co2: { min: 300, max: 5000 },
  crowdLevel: { min: 0, max: 5 },
}

function isPlausibleReading(pm25: number, co2: number, crowdLevel: number): boolean {
  const within = (value: number, limit: { min: number; max: number }) =>
    value >= limit.min && value <= limit.max
  return (
    within(pm25, SENSOR_LIMITS.pm25) &&
    within(co2, SENSOR_LIMITS.co2) &&
    within(crowdLevel, SENSOR_LIMITS.crowdLevel)
  )
}

function parseSensorMessage(raw: unknown): LiveSensorReading | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  // 兼容常见 MQTT 设备字段命名，避免因下划线/驼峰差异导致整条读数被丢弃。
  const zoneId = record.zoneId ?? record.zone_id ?? record.zone
  const pm25 = Number(record.pm25 ?? record.pm2_5 ?? record['pm2.5'])
  const co2 = Number(record.co2 ?? record.CO2 ?? record.co2_ppm)
  const crowdLevel = Number(
    record.crowdLevel ??
      record.crowd_level ??
      record.crowdDensity ??
      record.crowd_density,
  )
  if (typeof zoneId !== 'string') return null
  if (!ZONES.some((zone) => zone.zoneId === zoneId)) return null
  if (![pm25, co2, crowdLevel].every(Number.isFinite)) return null
  if (!isPlausibleReading(pm25, co2, crowdLevel)) return null

  const receivedAt = Date.now()
  let time = new Date(receivedAt).toISOString()
  if (typeof record.time === 'string') {
    const parsedTime = Date.parse(record.time)
    // 设备时间可信时沿用；偏差过大则仍接收数据，但以接收时间为准。
    if (
      Number.isFinite(parsedTime) &&
      Math.abs(receivedAt - parsedTime) <= SENSOR_CLOCK_SKEW_MS
    ) {
      time = new Date(parsedTime).toISOString()
    }
  }

  return {
    zoneId,
    pm25,
    co2,
    crowdLevel,
    // 不信任报文中的 status：统一按前端阈值从数值重新推导，
    // 避免旧版模拟器或其他客户端发来的过期状态直接触发告警。
    status: zoneStatusFromMetrics({ pm25, co2, crowdDensity: crowdLevel }),
    time,
    receivedAt,
    // 手动演示标记：MQTTX 等手动注入的报文携带 "isManual": true；
    // simulator 自动数据无此字段 → undefined（非手动）
    ...(record.isManual === true || record.is_manual === true
      ? { isManual: true }
      : {}),
  }
}

function parseDispositionMessage(raw: unknown): DispositionPayload | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.zoneId !== 'string' || typeof record.type !== 'string') {
    return null
  }
  return {
    zoneId: record.zoneId,
    eventId: typeof record.eventId === 'string' ? record.eventId : '',
    type: record.type as ActionType,
    actionAt:
      typeof record.actionAt === 'string'
        ? record.actionAt
        : new Date().toISOString(),
    status: 'HANDLING',
    operator:
      typeof record.operator === 'string' ? record.operator : '远程终端',
    clientId: typeof record.clientId === 'string' ? record.clientId : '',
  }
}

/** MQTT 人工观察报文（airguard/evidence/upload） */
interface ObservationMessage {
  id: string
  zoneId: string
  /** 上报端本地事件库中该区域未关闭事件的 id（跨端仅供匹配提示，可能落空） */
  eventId?: string
  observedAt: string
  fileName: string
  imageUrl: string | null
  origin: 'WEB' | 'H5'
  operator: string
  clientId: string
}

function parseObservationMessage(raw: unknown): ObservationMessage | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (record.kind !== 'MANUAL_OBSERVATION') return null
  if (typeof record.id !== 'string' || typeof record.clientId !== 'string') {
    return null
  }
  if (
    typeof record.zoneId !== 'string' ||
    !ZONES.some((zone) => zone.zoneId === record.zoneId)
  ) {
    return null
  }
  // 只接受合法的图片 dataURL，且限制大小：公共 Broker 上任何人都能发消息
  const imageUrl =
    typeof record.imageUrl === 'string' &&
    record.imageUrl.startsWith('data:image/') &&
    record.imageUrl.length <= MAX_EVIDENCE_IMAGE_CHARS
      ? record.imageUrl
      : null
  return {
    id: record.id,
    zoneId: record.zoneId,
    eventId:
      typeof record.eventId === 'string' && record.eventId
        ? record.eventId
        : undefined,
    observedAt:
      typeof record.observedAt === 'string'
        ? record.observedAt
        : new Date().toISOString(),
    fileName:
      typeof record.fileName === 'string' && record.fileName
        ? record.fileName
        : '现场照片',
    imageUrl,
    origin: record.origin === 'H5' ? 'H5' : 'WEB',
    operator:
      typeof record.operator === 'string' && record.operator
        ? record.operator
        : '远程终端',
    clientId: record.clientId,
  }
}

export function LiveDataProvider({ children }: { children: ReactNode }) {
  const { state, applyRemoteDisposition, appendEventEvidence, syncReading } =
    useAppStore()
  const { toast } = useToast()
  const [mqttStatus, setMqttStatus] = useState<MqttStatus>('connecting')
  const [readings, setReadings] = useState<Record<string, LiveSensorReading>>({})
  // 初始化时从 localStorage 恢复历史，刷新页面不丢失
  const [histories, setHistories] = useState<Record<string, LivePoint[]>>(() =>
    loadLiveHistory(),
  )
  const [weather, setWeather] = useState<WeatherState>({
    status: 'LOADING',
    data: null,
  })
  // 人工拍照留档：dataURL 体积大，只存当前会话，不写 localStorage
  const [manualObservations, setManualObservations] = useState<
    ManualObservation[]
  >([])
  // ML 隐患预警：当前展示中的弹窗（全局最多一个）
  const [mlAlert, setMlAlert] = useState<MlHiddenAlert | null>(null)
  // ML 隐患干预台账：仅当前会话，不落 localStorage
  const [mlInterventions, setMlInterventions] = useState<MlIntervention[]>([])
  // 预警防抖表：zoneId → 该时间点之前不再弹窗；用 ref 避免触发重渲染，
  // 初始值从 localStorage 恢复，刷新页面不突破已有静默期
  const mlAlertSnoozeRef = useRef<Record<string, number>>(loadMlAlertSnooze())
  // 演示按钮触发后的三秒内，由演示计时器独占弹窗时机。
  const demoMlDelayUntilRef = useRef<Record<string, number>>({})
  // 手动演示模式窗口表：zoneId → 手动模式截止时间（收到 isManual 读数时刷新）
  const manualModeUntilRef = useRef<Record<string, number>>({})
  // 自动数据分歧的控制台记录节流：同一区域一轮分歧只记录一次
  const autoAnomalyLoggedRef = useRef<Record<string, boolean>>({})
  // 人工观察待发队列：离线拍照不丢，重连（onConnect）时补发
  const observationOutboxRef = useRef<PendingObservation[]>(
    loadObservationOutbox(),
  )
  /** 把待发队列中的人工观察逐条补发；发送失败的条目重新入队 */
  const flushObservationOutbox = useCallback(() => {
    const client = getMqttClient()
    if (!client.connected) return
    const pending = observationOutboxRef.current
    if (pending.length === 0) return
    // 先清空再逐条发：publish 回调异步，失败在回调里重新入队，不重复发送
    observationOutboxRef.current = []
    saveObservationOutbox([])
    for (const item of pending) {
      client.publish(item.topic, item.payload, { qos: 1 }, (error) => {
        if (!error) return
        observationOutboxRef.current = [
          ...observationOutboxRef.current,
          item,
        ].slice(-OBSERVATION_OUTBOX_MAX)
        saveObservationOutbox(observationOutboxRef.current)
      })
    }
  }, [])
  // 用 ref 持有最新回调，避免 MQTT 监听因依赖变化反复解绑
  const applyRemoteRef = useRef(applyRemoteDisposition)
  const appendEvidenceRef = useRef(appendEventEvidence)
  const syncReadingRef = useRef(syncReading)
  const toastRef = useRef(toast)
  const flushOutboxRef = useRef(flushObservationOutbox)
  // state.events 的最新引用：addManualObservation 查未关闭事件时不闭包过期
  const eventsRef = useRef(state.events)
  useEffect(() => {
    applyRemoteRef.current = applyRemoteDisposition
    appendEvidenceRef.current = appendEventEvidence
    syncReadingRef.current = syncReading
    toastRef.current = toast
    flushOutboxRef.current = flushObservationOutbox
    eventsRef.current = state.events
  })

  // 历史变化时持久化（localStorage），刷新后可恢复
  useEffect(() => {
    saveLiveHistory(histories)
  }, [histories])

  const refreshWeather = useCallback(() => {
    let cancelled = false
    setWeather((previous) =>
      previous.data ? previous : { status: 'LOADING', data: null },
    )
    fetchNanjingWeather()
      .then((result) => {
        if (cancelled) return
        if (result.ok) {
          setWeather({ status: 'VALID', data: result.data })
        } else {
          setWeather({
            status: result.status,
            data: null,
            message: result.message,
          })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setWeather({
            status: 'ERROR',
            data: null,
            message: '高德天气请求发生未知异常。',
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    const cancel = refreshWeather()
    const timer = window.setInterval(refreshWeather, WEATHER_REFRESH_MS)
    return () => {
      cancel()
      window.clearInterval(timer)
    }
  }, [refreshWeather])

  useEffect(() => {
    const client = getMqttClient()

    function onConnect() {
      setMqttStatus('online')
      // 传感器为高频流（5 秒一条），QoS 0 即可，偶发丢点不影响趋势；
      // 事件处置与人工观察是关键一次性消息，订阅 QoS 1 提高
      // broker → 本端的送达保证。
      client.subscribe(SENSOR_TOPIC, (error) => {
        if (error) {
          console.error('[mqtt] subscribe sensor failed:', error.message)
        }
      })
      client.subscribe([EVENT_TOPIC, EVIDENCE_TOPIC], { qos: 1 }, (error) => {
        if (error) {
          console.error('[mqtt] subscribe event/evidence failed:', error.message)
        }
      })
      // 补发离线期间排队的人工观察（如 iPad 拍照时 WebSocket 被系统挂起）
      flushOutboxRef.current()
    }
    function onReconnect() {
      setMqttStatus('reconnecting')
    }
    function onClose() {
      setMqttStatus((previous) => (previous === 'online' ? 'reconnecting' : previous))
    }
    function onOffline() {
      setMqttStatus('offline')
    }
    function onMessage(topic: string, payload: Uint8Array) {
      let parsed: unknown
      try {
        parsed = JSON.parse(new TextDecoder().decode(payload))
      } catch {
        return
      }
      if (topic.startsWith(SENSOR_TOPIC_PREFIX)) {
        const reading = parseSensorMessage(parsed)
        if (!reading) return
        // 手动注入的读数（isManual:true）：刷新该区域的手动演示窗口，
        // 窗口内允许 ML 隐患预警弹窗；simulator 自动数据不刷新窗口
        if (reading.isManual) {
          manualModeUntilRef.current[reading.zoneId] =
            Date.now() + MANUAL_MODE_WINDOW_MS
        }
        setReadings((previous) => ({ ...previous, [reading.zoneId]: reading }))
        setHistories((previous) =>
          appendLivePoint(previous, reading.zoneId, {
            ts: reading.receivedAt,
            pm25: reading.pm25,
            co2: reading.co2,
            crowdLevel: reading.crowdLevel,
          }),
        )
        // 驱动业务状态机：自动建事件、追加 Action 后验样本
        syncReadingRef.current({
          zoneId: reading.zoneId,
          pm25: reading.pm25,
          co2: reading.co2,
          crowdLevel: reading.crowdLevel,
          status: reading.status,
          time: reading.time,
        })
        return
      }
      if (topic.startsWith(EVENT_TOPIC_PREFIX)) {
        const message = parseDispositionMessage(parsed)
        if (!message || message.clientId === CLIENT_ID) return
        const result = applyRemoteRef.current({
          zoneId: message.zoneId,
          eventId: message.eventId || undefined,
          type: message.type,
          actionAt: message.actionAt,
          operator: message.operator,
        })
        if (result.ok) {
          toastRef.current(
            `收到多端同步处置（${message.zoneId} · ${ACTION_TYPE_LABELS[message.type]}），事件已进入处置中。`,
            'info',
          )
        }
        return
      }
      if (topic.startsWith(EVIDENCE_TOPIC_PREFIX)) {
        const message = parseObservationMessage(parsed)
        if (!message || message.clientId === CLIENT_ID) return
        setManualObservations((previous) => {
          // 按 id 去重：QoS 0 下仍可能因重连收到重复报文
          if (previous.some((item) => item.id === message.id)) return previous
          return [...previous, { ...message, viaMqtt: true }].slice(
            -MAX_MANUAL_OBSERVATIONS,
          )
        })
        // 现场取证闭环：照片挂入对应事件（eventId 精确匹配 →
        // 该区域未关闭事件兜底；两端事件库独立，eventId 可能落空）。
        // appendEventEvidence 内部按 photo.id 幂等去重。
        const attach = appendEvidenceRef.current({
          eventId: message.eventId,
          zoneId: message.zoneId,
          photo: {
            id: message.id,
            imageUrl: message.imageUrl,
            fileName: message.fileName,
            observedAt: message.observedAt,
            operator: message.operator,
            origin: message.origin,
            clientId: message.clientId,
          },
        })
        const zoneName =
          ZONES.find((zone) => zone.zoneId === message.zoneId)?.shortName ??
          message.zoneId
        const originLabel =
          message.origin === 'H5' ? ' H5 现场端' : '其他终端'
        toastRef.current(
          attach.ok
            ? `收到${originLabel}的人工拍照留档（${zoneName}），已挂入事件 ${attach.eventId} 的「人工核实证据」。`
            : `收到${originLabel}的人工拍照留档（${zoneName}），已生成「人工观察」证据卡。`,
          'info',
        )
      }
    }

    if (client.connected) onConnect()
    client.on('connect', onConnect)
    client.on('reconnect', onReconnect)
    client.on('close', onClose)
    client.on('offline', onOffline)
    client.on('message', onMessage)

    return () => {
      client.off('connect', onConnect)
      client.off('reconnect', onReconnect)
      client.off('close', onClose)
      client.off('offline', onOffline)
      client.off('message', onMessage)
    }
  }, [])

  const publishDisposition = useCallback(
    (zoneId: string, payload: DispositionPayload) => {
      const client = getMqttClient()
      if (!client.connected) {
        toastRef.current(
          'MQTT 离线，处置动作已保存在本端，但未同步到其他终端。',
          'warning',
        )
        return
      }
      // 处置是一次性关键消息：QoS 1 要求 broker 确认接收，
      // 避免网络抖动时本端已进入处置中、其他终端却未收到。
      client.publish(
        `${EVENT_TOPIC_PREFIX}${zoneId}`,
        JSON.stringify(payload),
        { qos: 1 },
        (error) => {
          if (error) {
            toastRef.current(
              `处置动作同步失败：${error.message}`,
              'warning',
            )
          }
        },
      )
    },
    [],
  )

  const publishControl = useCallback((payload: Record<string, unknown>) => {
    const client = getMqttClient()
    if (!client.connected) return
    client.publish(CONTROL_TOPIC, JSON.stringify(payload), { qos: 0 })
  }, [])

  const addManualObservation = useCallback(
    async (input: AddObservationInput): Promise<AddObservationResult> => {
      const { zoneId, file, origin } = input
      if (!file.type.startsWith('image/')) {
        return { ok: false, message: '请选择图片文件（image/*）。' }
      }
      let imageUrl: string | null = null
      try {
        imageUrl = await compressImageToDataUrl(file)
      } catch {
        // 浏览器无法解码（如桌面端 HEIC）：仍生成证据元数据，不伪造图片
      }
      const observation: ManualObservation = {
        id: `MO-${Date.now().toString(36)}-${Math.random()
          .toString(36)
          .slice(2, 7)}`,
        zoneId,
        observedAt: new Date().toISOString(),
        fileName: file.name || '现场照片',
        imageUrl,
        origin,
        operator: origin === 'H5' ? 'H5 现场端' : 'Web 工作台',
        clientId: CLIENT_ID,
        viaMqtt: false,
      }
      setManualObservations((previous) =>
        [...previous, observation].slice(-MAX_MANUAL_OBSERVATIONS),
      )
      // 现场取证闭环：关联该区域当前未关闭事件，报文携带 eventId 供接收端
      // 优先精确匹配（两端事件库独立，匹配不上时接收端回退到区域未关闭事件）。
      const activeEvent = eventsRef.current.find(
        (item) => item.zoneId === zoneId && isActiveEventStatus(item.status),
      )
      const eventId = activeEvent?.eventId
      const client = getMqttClient()
      const online = client.connected
      const topic = EVIDENCE_UPLOAD_TOPIC
      const payload = JSON.stringify({
        kind: 'MANUAL_OBSERVATION',
        ...observation,
        ...(eventId ? { eventId } : {}),
      })
      if (online) {
        // QoS 1：拍照留档是关键一次性消息，要求 broker 确认接收
        client.publish(topic, payload, { qos: 1 }, (error) => {
          if (!error) return
          // 发出即失败（连接抖动等）：转待发队列，重连后自动补发
          observationOutboxRef.current = [
            ...observationOutboxRef.current,
            { topic, payload },
          ].slice(-OBSERVATION_OUTBOX_MAX)
          saveObservationOutbox(observationOutboxRef.current)
        })
      } else {
        // 离线（iPad 拍照时 WebSocket 被系统挂起等）：入队并持久化，
        // onConnect 时由 flushObservationOutbox 自动补发，页面刷新也不丢。
        observationOutboxRef.current = [
          ...observationOutboxRef.current,
          { topic, payload },
        ].slice(-OBSERVATION_OUTBOX_MAX)
        saveObservationOutbox(observationOutboxRef.current)
      }
      // 本端同步挂事件（iPad 端事件库独立，挂不上不影响 Web 端接收侧挂载）
      let attachedEventId: string | null = null
      if (eventId) {
        const attach = appendEvidenceRef.current({
          eventId,
          zoneId,
          photo: {
            id: observation.id,
            imageUrl,
            fileName: observation.fileName,
            observedAt: observation.observedAt,
            operator: observation.operator,
            origin,
            clientId: CLIENT_ID,
          },
        })
        attachedEventId = attach.ok ? attach.eventId : null
      }
      return { ok: true, synced: online, eventId: attachedEventId }
    },
    [],
  )

  const clearLiveData = useCallback(() => {
    clearLiveHistory()
    setHistories({})
    setReadings({})
    setManualObservations([])
    setMlAlert(null)
    setMlInterventions([])
    mlAlertSnoozeRef.current = {}
    saveMlAlertSnooze({})
    observationOutboxRef.current = []
    saveObservationOutbox([])
    manualModeUntilRef.current = {}
    autoAnomalyLoggedRef.current = {}
  }, [])

  // 未关闭事件参与 Priority：当前数据正常但存在 HANDLING 等事件时，
  // 该区域仍应被顶到高优先级；RECOVERED 历史事件不参与。
  const activeEventsByZone = useMemo(() => {
    const map: Record<string, PriorityEventInfo> = {}
    for (const event of state.events) {
      if (!isActiveEventStatus(event.status)) continue
      map[event.zoneId] = {
        status: event.status,
        title: event.title,
      }
    }
    return map
  }, [state.events])

  // Priority 由 MQTT 实时历史 + 未关闭事件共同计算；无数据的区域得到空评估
  const priorities = useMemo(() => {
    const seriesByZone = Object.fromEntries(
      ZONES.map((zone) => [
        zone.zoneId,
        (histories[zone.zoneId] ?? []).map((point) => ({
          ts: point.ts,
          pm25: point.pm25,
          co2: point.co2,
          crowdDensity: point.crowdLevel,
        })),
      ]),
    )
    return assessAllZones(seriesByZone, activeEventsByZone)
  }, [histories, activeEventsByZone])

  // ── ML 隐患预警与干预跟踪 ─────────────────────────────────────
  // 触发条件严格限定为分歧状态 + 手动演示模式：
  //   规则恰好 NORMAL 且 Z-score ML 判定 ANOMALY（仲裁矩阵 STRICT_UNION），
  //   且该区域最近 60s 内收到过带 isManual:true 的读数（MQTTX 手动注入）。
  // simulator 自动数据产生的分歧一律不弹窗，仅在控制台记录一次；
  // 规则已到 WATCH/ALERT/CRITICAL 的区域也不弹 —— 越限走常规事件流。
  // 干预：recordMlIntervention 登记后该区域停止弹窗并持续跟踪；
  //   ML verdict 回到 NORMAL（Z-score 回落至 ±阈值内）→ 隐患自动解除；
  //   跟踪期间规则越限（ALERT/CRITICAL）→ 主事件流程接管，跟踪结束。
  // 弹窗：全局同时只弹一个（取 |z| 最大者），其余区域等当前弹窗被处理后
  //   在下一轮数据到达时轮候；同一区域被关掉后 3 分钟内防抖不再弹
  //   （防抖表持久化到 localStorage，刷新页面不突破静默期）；
  //   规则越限时自动关闭（移交事件流）；手动窗口内 ML 被自动数据拉回
  //   正常时保持展示，避免演示弹窗一闪而过。
  useEffect(() => {
    const now = Date.now()

    // 每个区域只计算一次规则状态 + ML 判定，两个阶段共用
    const scans = ZONES.map((zone) => {
      const history = histories[zone.zoneId]
      const priority = priorities.find((item) => item.zoneId === zone.zoneId)
      // 与 RuleVsMlCard 同口径：无实时数据（factors 为空）时规则侧不参与
      const ruleStatus =
        priority && priority.factors.length > 0 ? priority.zoneStatus : null
      const ml =
        history && history.length > 0
          ? assessZoneAnomaly(zone.zoneId, history)
          : null
      return { zoneId: zone.zoneId, ruleStatus, ml }
    })

    // 阶段一：已登记干预的解除 / 移交判定
    if (mlInterventions.length > 0) {
      const resolved: string[] = []
      const escalated: string[] = []
      for (const item of mlInterventions) {
        const scan = scans.find((entry) => entry.zoneId === item.zoneId)
        if (!scan) continue
        if (scan.ruleStatus === 'ALERT' || scan.ruleStatus === 'CRITICAL') {
          escalated.push(item.zoneId)
        } else if (scan.ml && scan.ml.verdict === 'NORMAL') {
          resolved.push(item.zoneId)
        }
      }
      if (resolved.length > 0 || escalated.length > 0) {
        setMlInterventions((previous) =>
          previous.filter(
            (item) =>
              !resolved.includes(item.zoneId) &&
              !escalated.includes(item.zoneId),
          ),
        )
        for (const zoneId of resolved) {
          toastRef.current(
            `ML 隐患已解除：${getZoneName(zoneId)} Z-score 已回落至正常区间，干预生效。`,
            'success',
          )
        }
        for (const zoneId of escalated) {
          toastRef.current(
            `${getZoneName(zoneId)} 规则已越限，ML 隐患移交常规事件处置流程。`,
            'info',
          )
        }
      }
    }

    // 阶段二：新隐患检测（仅 规则 NORMAL + ML ANOMALY + 手动演示模式）
    let candidate: MlHiddenAlert | null = null
    for (const scan of scans) {
      if ((demoMlDelayUntilRef.current[scan.zoneId] ?? 0) > now) continue
      // 分歧解除后重置控制台节流标记，下一轮分歧可再记录
      if (scan.ml?.verdict !== 'ANOMALY') {
        autoAnomalyLoggedRef.current[scan.zoneId] = false
      }
      if (scan.ruleStatus !== 'NORMAL' && scan.ruleStatus !== 'WATCH') continue
      if (!scan.ml || scan.ml.verdict !== 'ANOMALY') continue
      // 手动演示闸门：仅该区域 60s 窗口内收到过 isManual:true 读数才弹窗。
      // simulator 自动数据的分歧一律不弹，控制台记录一次（防刷屏）。
      if ((manualModeUntilRef.current[scan.zoneId] ?? 0) <= now) {
        if (!autoAnomalyLoggedRef.current[scan.zoneId]) {
          autoAnomalyLoggedRef.current[scan.zoneId] = true
          console.info(
            `[ml-alert] 自动数据分歧（按规则不弹窗）：${scan.zoneId}，` +
              `maxAbsZ=${scan.ml.maxAbsZ?.toFixed(2) ?? '—'}。` +
              `如需演示弹窗，请用 MQTTX 向 airguard/sensor/${scan.zoneId} ` +
              `发送带 "isManual": true 的读数。`,
          )
        }
        continue
      }
      if ((mlAlertSnoozeRef.current[scan.zoneId] ?? 0) > now) continue
      // 已登记干预的区域在隐患解除前不再弹窗
      if (mlInterventions.some((item) => item.zoneId === scan.zoneId)) continue
      const metrics = scan.ml.metrics.filter((item) => item.anomalous)
      if (metrics.length === 0) continue
      const maxAbsZ = scan.ml.maxAbsZ ?? 0
      if (!candidate || maxAbsZ > candidate.maxAbsZ) {
        candidate = {
          zoneId: scan.zoneId,
          metrics,
          maxAbsZ,
          sampleSize: scan.ml.sampleSize,
          detectedAt: now,
        }
      }
    }
    // 正在展示的弹窗是否仍应展示。
    // 规则越限（移交事件流）→ 立即关闭；ML 仍 ANOMALY → 保持。
    // 手动演示窗口内 ML 被 simulator 下一条自动数据拉回正常时也保持 ——
    // 否则手动注入触发后 5 秒内弹窗就被自动数据冲掉，无法完成演示。
    const isTriggering = (zoneId: string): boolean => {
      const scan = scans.find((entry) => entry.zoneId === zoneId)
      if (!scan || (scan.ruleStatus !== 'NORMAL' && scan.ruleStatus !== 'WATCH')) return false
      if (scan.ml?.verdict === 'ANOMALY') return true
      return (manualModeUntilRef.current[zoneId] ?? 0) > now
    }

    if (!candidate) {
      setMlAlert((previous) =>
        previous && !isTriggering(previous.zoneId) ? null : previous,
      )
      return
    }
    const next: MlHiddenAlert = candidate
    setMlAlert((previous) => {
      // 已有其他区域的弹窗在展示时不抢占，等用户处理后再轮候；
      // 但若它已失效，则关闭并让位给新候选
      if (previous && previous.zoneId !== next.zoneId) {
        return isTriggering(previous.zoneId) ? previous : next
      }
      // 同区域持续偏离：刷新指标读数，但保留首次检测时间
      return previous ? { ...next, detectedAt: previous.detectedAt } : next
    })
  }, [histories, priorities, mlInterventions])

  const resetMlAlertForDemo = useCallback((zoneId: string) => {
    demoMlDelayUntilRef.current[zoneId] = Date.now() + 3_000
    delete mlAlertSnoozeRef.current[zoneId]
    saveMlAlertSnooze(mlAlertSnoozeRef.current)
    setMlAlert((previous) =>
      previous && previous.zoneId === zoneId ? null : previous,
    )
    setMlInterventions((previous) => previous.filter((item) => item.zoneId !== zoneId))
  }, [])

  const showDemoMlAlert = useCallback((alert: MlHiddenAlert) => {
    demoMlDelayUntilRef.current[alert.zoneId] = 0
    setMlAlert(alert)
  }, [])

  const suppressMlAlert = useCallback((zoneId: string) => {
    mlAlertSnoozeRef.current[zoneId] = Date.now() + ML_ALERT_SNOOZE_MS
    // 持久化防抖表：刷新页面后静默期仍然有效
    saveMlAlertSnooze(mlAlertSnoozeRef.current)
    setMlAlert((previous) =>
      previous && previous.zoneId === zoneId ? null : previous,
    )
  }, [])

  const dismissMlAlert = useCallback(
    (zoneId: string, options: { escalate?: boolean } = {}) => {
      const { escalate = true } = options
      suppressMlAlert(zoneId)
      // 主动响应（如现场取证）只关闭预警，不按“忽略”触发恶化。
      if (!escalate) return
      // 只有用户明确忽略后，simulator 才开始五秒恶化计时。
      publishControl({
        action: 'ESCALATE_AFTER_IGNORE',
        zoneId,
        isManual: true,
        at: new Date().toISOString(),
        clientId: CLIENT_ID,
      })
    },
    [publishControl, suppressMlAlert],
  )

  const recordMlIntervention = useCallback(
    (zoneId: string, metrics: MetricAnomaly[], maxAbsZ: number) => {
      const actionAt = new Date().toISOString()
      const intervention: MlIntervention = {
        id: `MLI-${Date.now().toString(36)}-${Math.random()
          .toString(36)
          .slice(2, 7)}`,
        zoneId,
        type: 'VENTILATION',
        label: '开启新风系统',
        actionAt,
        operator: 'Web 工作台',
        metrics,
        maxAbsZ,
      }
      // 同区域重复登记时以最新一次干预为准
      setMlInterventions((previous) => [
        ...previous.filter((item) => item.zoneId !== zoneId),
        intervention,
      ])
      // 关闭弹窗；干预期间由 mlInterventions 抑制再弹，snooze 做双保险
      suppressMlAlert(zoneId)
      // 联动演戏：通知模拟器进入恢复模式，读数平滑回落 → Z-score 回归 → 自动解除
      publishControl({
        action: 'START_RECOVERY',
        zoneId,
        at: actionAt,
        clientId: CLIENT_ID,
        source: 'ML_HIDDEN_ALERT',
      })
    },
    [suppressMlAlert, publishControl],
  )

  // 当前首要关注 = 实时 Priority #1。
  // 顶部关注区与「区域关注优先级」表格始终使用同一份排序结果，
  // 不再额外维护一个可能落后于表格的稳定状态。
  const topZoneId = priorities[0]?.zoneId ?? null

  const value = useMemo<LiveDataValue>(
    () => ({
      mqttStatus,
      readings,
      histories,
      priorities,
      topZoneId,
      weather,
      refreshWeather,
      publishDisposition,
      publishControl,
      manualObservations,
      addManualObservation,
      mlAlert,
      dismissMlAlert,
      resetMlAlertForDemo,
      showDemoMlAlert,
      mlInterventions,
      recordMlIntervention,
      clearLiveData,
    }),
    [
      mqttStatus,
      readings,
      histories,
      priorities,
      topZoneId,
      weather,
      refreshWeather,
      publishDisposition,
      publishControl,
      manualObservations,
      addManualObservation,
      mlAlert,
      dismissMlAlert,
      resetMlAlertForDemo,
      showDemoMlAlert,
      mlInterventions,
      recordMlIntervention,
      clearLiveData,
    ],
  )

  return (
    <LiveDataContext.Provider value={value}>
      {children}
    </LiveDataContext.Provider>
  )
}

export function useLiveData(): LiveDataValue {
  const context = useContext(LiveDataContext)
  if (!context) {
    throw new Error('useLiveData 必须在 LiveDataProvider 内使用')
  }
  return context
}
