import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodePacket, encodePackets } from './bleMidiPacket'

describe('BLE-MIDI-Pakete', () => {
  it('packt Nachrichten mit Kopf- und Zeitstempelbyte', () => {
    const [p] = encodePackets([[0x90, 60, 80]], 0x1234)
    expect([...p]).toEqual([0x80 | (0x1234 >> 7), 0x80 | (0x1234 & 0x7f), 0x90, 60, 80])
  })

  it('teilt auf, sobald 20 Bytes voll sind', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => [0x90, 60 + i, 80])
    const pkts = encodePackets(msgs, 0)
    expect(pkts.every((p) => p.length <= 20)).toBe(true)
    expect(pkts.flatMap((p) => decodePacket(p))).toEqual(msgs)
  })

  it('liest laufenden Status und überspringt Systemnachrichten', () => {
    // Kopf, ts, Note-on 60, (laufender Status) 64, ts, Note-off 60
    const p = new Uint8Array([0x80, 0x81, 0x90, 60, 90, 64, 70, 0x82, 0x80, 60, 0])
    expect(decodePacket(p)).toEqual([
      [0x90, 60, 90],
      [0x90, 64, 70],
      [0x80, 60, 0],
    ])
    expect(decodePacket(new Uint8Array([0x80, 0x80, 0xf8]))).toEqual([])
  })
})

describe('Senden ans Klavier', () => {
  const written: number[][] = []
  let now = 1000
  let char: EventTarget & { value?: DataView }

  beforeEach(async () => {
    vi.resetModules()
    written.length = 0
    now = 1000
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    char = Object.assign(new EventTarget(), {
      writeValueWithoutResponse: async (v: Uint8Array) => void written.push(...decodePacket(v)),
      writeValue: async () => {},
      startNotifications: async () => char,
    })
    const dev = Object.assign(new EventTarget(), {
      name: 'RP107',
      gatt: {
        connected: true,
        connect: async () => ({ getPrimaryService: async () => ({ getCharacteristic: async () => char }) }),
        disconnect: () => {},
      },
    })
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => dev } })
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const settle = async (ms: number) => {
    now += ms
    await vi.advanceTimersByTimeAsync(ms)
  }

  it('spielt geplante Töne zur rechten Zeit und schlägt dieselbe Taste sauber neu an', async () => {
    const ble = await import('./bleMidi')
    await ble.connectBle()
    expect(ble.getBleState()).toEqual({ state: 'on', name: 'RP107' })

    ble.bleNote(60, 70, 1100, 0.5) // 1100–1600
    ble.bleNote(60, 70, 1400, 0.5) // 1400–1900, überlappt
    await settle(50)
    expect(written).toEqual([])
    await settle(60)
    expect(written).toEqual([[0x90, 60, 70]])
    await settle(300) // 1410: erneuter Anschlag
    expect(written.slice(1)).toEqual([[0x80, 60, 0], [0x90, 60, 70]])
    await settle(200) // 1610: Note-off des ersten Anschlags darf den zweiten nicht abwürgen
    expect(written.length).toBe(3)
    await settle(300) // 1910
    expect(written.slice(3)).toEqual([[0x80, 60, 0]])
  })

  it('meldet Anschläge vom Klavier und verstummt bei allOff', async () => {
    const ble = await import('./bleMidi')
    await ble.connectBle()
    const heard: number[] = []
    ble.onBleNote((m) => heard.push(m))
    // Klavier meldet Note-on 67 und ein Note-on mit Velocity 0 (= loslassen)
    char.value = new DataView(new Uint8Array([0x80, 0x80, 0x90, 67, 50, 67, 0]).buffer)
    char.dispatchEvent(new Event('characteristicvaluechanged'))
    expect(heard).toEqual([67])
    ble.bleNote(62, 80, now)
    ble.bleNote(64, 80, now + 5000, 1)
    await settle(10)
    ble.bleAllOff()
    await settle(6000)
    expect(written).toEqual([[0x90, 62, 80], [0x80, 62, 0], [0xb0, 64, 0], [0xb0, 123, 0]])
  })
})
