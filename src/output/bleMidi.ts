import { decodePacket, encodePackets } from './bleMidiPacket'

/**
 * Klavier über Bluetooth LE MIDI direkt aus dem Browser (Web Bluetooth, Chrome/Edge), ohne
 * Koppeln im System: Vorspielen und Bildschirmtasten klingen dann am echten Klavier, und was
 * am Klavier gespielt wird, kommt über dieselbe Verbindung zurück.
 *
 * Wichtig: Das Klavier nicht zusätzlich in den Bluetooth-Einstellungen des Systems koppeln,
 * sonst belegt das System die Verbindung.
 */

const SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700'
const CHARACTERISTIC = '7772e5db-3868-4112-a1a9-f2669d106bf3'

// Web Bluetooth steht nicht in lib.dom: nur das, was hier gebraucht wird
interface BtCharacteristic extends EventTarget {
  value?: DataView
  writeValueWithoutResponse?(v: BufferSource): Promise<void>
  writeValue(v: BufferSource): Promise<void>
  startNotifications(): Promise<BtCharacteristic>
}
interface BtDevice extends EventTarget {
  name?: string
  gatt?: {
    connected: boolean
    connect(): Promise<{ getPrimaryService(s: string): Promise<{ getCharacteristic(c: string): Promise<BtCharacteristic> }> }>
    disconnect(): void
  }
}
interface Bt {
  requestDevice(o: { filters: object[]; optionalServices?: string[] }): Promise<BtDevice>
}
const bluetooth = (): Bt | undefined => (typeof navigator !== 'undefined' ? (navigator as Navigator & { bluetooth?: Bt }).bluetooth : undefined)

export const bleSupported = () => !!bluetooth()

export type BleState = { state: 'off' | 'connecting' | 'on'; name: string }

let state: BleState = { state: 'off', name: '' }
let device: BtDevice | null = null
let char: BtCharacteristic | null = null
const listeners = new Set<() => void>()
const noteListeners = new Set<(midi: number, velocity: number, tMs: number) => void>()

function setState(s: BleState) {
  state = s
  listeners.forEach((l) => l())
}
export const getBleState = () => state
export function subscribeBle(fn: () => void) {
  listeners.add(fn)
  return () => void listeners.delete(fn)
}
/** Anschläge am Klavier (Note-on mit Velocity > 0), Zeitbasis performance.now() */
export function onBleNote(fn: (midi: number, velocity: number, tMs: number) => void) {
  noteListeners.add(fn)
  return () => void noteListeners.delete(fn)
}

export const bleConnected = () => state.state === 'on' && !!char

// ---------- Senden: Warteschlange mit Zeitpunkten, Taktgeber schickt fällige Nachrichten ----------

interface Queued {
  at: number
  bytes: number[]
  /** Note-on und das zugehörige Note-off tragen dieselbe Nummer */
  id: number
}
let queue: Queued[] = []
let nextId = 1
/** Taste -> Nummer des Anschlags, der gerade klingt */
const sounding = new Map<number, number>()
let writing: Promise<void> = Promise.resolve()
let timer: ReturnType<typeof setInterval> | null = null

function write(p: Uint8Array<ArrayBuffer>) {
  const c = char
  if (!c) return
  writing = writing
    .then(() => (c.writeValueWithoutResponse ? c.writeValueWithoutResponse(p) : c.writeValue(p)))
    .catch((e) => console.warn('BLE-MIDI', e))
}

function flush() {
  if (!char || !queue.length) return
  const now = performance.now()
  queue.sort((a, b) => a.at - b.at)
  const msgs: number[][] = []
  while (queue.length && queue[0].at <= now + 2) {
    const q = queue.shift()!
    const kind = q.bytes[0] & 0xf0
    const note = q.bytes[1]
    if (kind === 0x90) {
      // Gleiche Taste erneut: erst sauber loslassen, dann neu anschlagen
      if (sounding.has(note)) msgs.push([0x80, note, 0])
      sounding.set(note, q.id)
      msgs.push(q.bytes)
    } else if (kind === 0x80) {
      // Nur loslassen, wenn kein späterer Anschlag dieselbe Taste übernommen hat
      if (sounding.get(note) !== q.id) continue
      sounding.delete(note)
      msgs.push(q.bytes)
    } else msgs.push(q.bytes)
  }
  for (const p of encodePackets(msgs, now)) write(p)
}

/** Ton zu einem Zeitpunkt (performance.now()), Dauer in Sekunden; ohne Dauer klingt er bis zum Loslassen */
export function bleNote(midi: number, velocity: number, atMs: number, durationS?: number): () => void {
  const id = nextId++
  const v = Math.max(1, Math.min(127, Math.round(velocity)))
  queue.push({ at: atMs, bytes: [0x90, midi, v], id })
  if (durationS !== undefined) queue.push({ at: atMs + Math.max(50, durationS * 1000), bytes: [0x80, midi, 0], id })
  flush()
  return () => {
    queue.push({ at: performance.now(), bytes: [0x80, midi, 0], id })
    flush()
  }
}

/** Alles verstummen lassen: Warteschlange leeren, Pedal hoch, alle Töne aus */
export function bleAllOff() {
  queue = []
  if (!char) return
  const msgs: number[][] = [...sounding.keys()].map((n) => [0x80, n, 0])
  sounding.clear()
  msgs.push([0xb0, 64, 0], [0xb0, 123, 0])
  for (const p of encodePackets(msgs, performance.now())) write(p)
}

// ---------- Verbinden ----------

function onValue(e: Event) {
  const v = (e.target as BtCharacteristic).value
  if (!v) return
  const t = performance.now()
  for (const m of decodePacket(new Uint8Array(v.buffer, v.byteOffset, v.byteLength))) {
    if ((m[0] & 0xf0) === 0x90 && m[2] > 0) noteListeners.forEach((l) => l(m[1], m[2], t))
  }
}

function onDisconnect() {
  char = null
  queue = []
  sounding.clear()
  if (timer) clearInterval(timer)
  timer = null
  setState({ state: 'off', name: '' })
}

/** Öffnet die Geräteauswahl des Browsers; muss aus einem Klick heraus aufgerufen werden. */
export async function connectBle(): Promise<void> {
  const bt = bluetooth()
  if (!bt) throw new Error('unsupported')
  setState({ state: 'connecting', name: '' })
  try {
    const dev = await bt.requestDevice({
      filters: [{ services: [SERVICE] }, { namePrefix: 'RP' }, { namePrefix: 'Roland' }],
      optionalServices: [SERVICE],
    })
    device = dev
    dev.addEventListener('gattserverdisconnected', onDisconnect)
    const server = await dev.gatt!.connect()
    const c = await (await server.getPrimaryService(SERVICE)).getCharacteristic(CHARACTERISTIC)
    try {
      await c.startNotifications()
      c.addEventListener('characteristicvaluechanged', onValue)
    } catch {
      /* manche Geräte melden nichts zurück; Senden geht trotzdem */
    }
    char = c
    if (!timer) timer = setInterval(flush, 4)
    setState({ state: 'on', name: dev.name || 'Bluetooth-MIDI' })
  } catch (e) {
    setState({ state: 'off', name: '' })
    throw e
  }
}

export function disconnectBle() {
  bleAllOff()
  const d = device
  device = null
  // Erst die letzten Nachrichten rausschicken, dann trennen
  void writing.then(() => d?.gatt?.disconnect())
  onDisconnect()
}
