import { createHash, createHmac, randomBytes } from 'node:crypto'

// Allow only execute-text-directive, never play-text (TTS) or wake-up. Checked against
// https://miot-spec.org/miot-spec-v2/instances?status=all (released xiaomi.wifispeaker.*)
// and /miot-spec-v2/instance?type=urn:miot-spec-v2:device:speaker:0000A015:xiaomi-<model>:<version>.
// The second input is silent-execution: false for bool, 1 (Off) for legacy uint8.
type Directive = { siid: number; aiid: number; silent: false | 1 }
const directives = new Map<string, Directive>()
function register(models: string, siid: number, aiid: number, silent: false | 1) {
  for (const model of models.split(' ')) directives.set(model, { siid, aiid, silent })
}
register('07G L05B L05C L05G X4B OH2', 5, 4, false)
register('X08E X6A X8S X8F OH27 OH8 X10A L09B L15A L16A M03A L17A 16B OH2P OH1M OH1P QH2P OH11', 7, 4, false)
register('S12 LX05 LX06 LX5A', 5, 5, false)
register('LX01 L7A L06A', 5, 5, 1)
register('LX04 X08A L04M', 5, 4, 1)
register('L09A X08C', 3, 5, 1)

export function supportsText(hardware: string) {
  return directives.has(hardware.trim().toUpperCase())
}

export function validDid(value: unknown): string | undefined {
  const did = typeof value === 'string' || Number.isSafeInteger(value) ? String(value) : ''
  return /^[1-9]\d{0,19}$/.test(did) ? did : undefined
}

// Mi Home signing protocol, as in TrackFerry internal/xiaomi/wake.go (MIT, see mina.ts).
export const actionPath = '/miotspec/action'
export function directiveForm(hardware: string, did: string, text: string, ssecurity: string) {
  const action = directives.get(hardware.trim().toUpperCase())
  if (!action || !validDid(did)) return
  const { siid, aiid, silent } = action
  const data = JSON.stringify({ params: { did, siid, aiid, in: [text, silent] } })
  const nonce = randomBytes(12)
  nonce.writeUInt32BE(Math.floor(Date.now() / 60000), 8)
  const key = createHash('sha256').update(Buffer.from(ssecurity, 'base64')).update(nonce).digest()
  const n = nonce.toString('base64')
  const signature = createHmac('sha256', key)
    .update(`${actionPath}&${key.toString('base64')}&${n}&data=${data}`)
    .digest('base64')
  return new URLSearchParams({ _nonce: n, data, signature })
}
