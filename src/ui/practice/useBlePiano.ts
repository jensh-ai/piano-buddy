import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { bleSupported, connectBle, disconnectBle, getBleState, onBleNote, subscribeBle } from '../../output/bleMidi'
import { toast } from '../shared/Toaster'
import { t } from '../../i18n'

/**
 * Klavier per Bluetooth-MIDI direkt: Ausgabe (Vorspielen, Bildschirmtasten) und Eingabe
 * (Anschläge am Klavier). Die Verbindung bleibt über Seitenwechsel bestehen.
 */
export function useBlePiano(onNote: (midi: number, velocity: number, tMs: number) => void) {
  const ble = useSyncExternalStore(subscribeBle, getBleState)
  const noteRef = useRef(onNote)
  noteRef.current = onNote

  useEffect(() => onBleNote((m, v, tMs) => noteRef.current(m, v, tMs)), [])

  const toggle = useCallback(() => {
    if (getBleState().state !== 'off') return disconnectBle()
    if (!bleSupported())
      return void toast(t.practice.piano.unsupportedTitle, { description: t.practice.piano.unsupportedBody, duration: 8000 })
    connectBle().catch((e: Error) => {
      // Auswahl abgebrochen: keine Meldung
      if (e.name === 'NotFoundError') return
      console.warn('BLE-MIDI', e)
      toast(t.practice.piano.failedTitle, {
        description: e.name === 'SecurityError' ? t.practice.piano.blockedBody : t.practice.piano.failedBody,
        type: 'error',
        duration: 8000,
      })
    })
  }, [])

  return { ble, toggleBle: toggle }
}
