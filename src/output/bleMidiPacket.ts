/**
 * BLE-MIDI-Pakete (Bluetooth LE MIDI Spec 1.0), ohne Abhängigkeit von Web Bluetooth, damit testbar.
 *
 * Paket: Kopfbyte (1, 6 Bit Zeitstempel hoch), dann je Nachricht ein Zeitstempelbyte (1, 7 Bit
 * Zeitstempel tief) und die MIDI-Bytes. Laufender Status ist erlaubt.
 */

/** Ohne ausgehandelte MTU passen 20 Bytes in einen Schreibvorgang (ATT-MTU 23 minus 3). */
export const BLE_PACKET_MAX = 20

/** Packt fertige MIDI-Nachrichten in so wenige Pakete wie möglich, alle mit demselben Zeitstempel. */
export function encodePackets(messages: number[][], nowMs: number, max = BLE_PACKET_MAX): Uint8Array<ArrayBuffer>[] {
  const ts = Math.floor(nowMs) & 0x1fff
  const header = 0x80 | (ts >> 7)
  const tsLow = 0x80 | (ts & 0x7f)
  const out: Uint8Array<ArrayBuffer>[] = []
  let pkt = [header]
  for (const m of messages) {
    if (pkt.length + 1 + m.length > max && pkt.length > 1) {
      out.push(new Uint8Array(pkt))
      pkt = [header]
    }
    pkt.push(tsLow, ...m)
  }
  if (pkt.length > 1) out.push(new Uint8Array(pkt))
  return out
}

/** Liest Kanal-Nachrichten aus einem empfangenen Paket; SysEx und Systemnachrichten werden übersprungen. */
export function decodePacket(data: Uint8Array): number[][] {
  const out: number[][] = []
  if (data.length < 2 || !(data[0] & 0x80)) return out
  let i = 1
  let status = 0
  while (i < data.length) {
    if (data[i] & 0x80) {
      // Zeitstempelbyte, danach entweder ein neuer Status oder Daten mit laufendem Status
      i++
      if (i >= data.length) break
      if (data[i] & 0x80) {
        status = data[i]
        i++
      }
    }
    if (status < 0x80 || status >= 0xf0) break
    const len = (status & 0xf0) === 0xc0 || (status & 0xf0) === 0xd0 ? 1 : 2
    if (i + len > data.length) break
    out.push([status, ...data.slice(i, i + len)])
    i += len
  }
  return out
}
