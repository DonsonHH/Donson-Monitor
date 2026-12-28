import { isIP } from 'node:net'
import { hostname } from '../checks/outbound.mjs'

export function publicAddress(value, family = isIP(value)) {
  if (!family || isIP(value) !== family) return false
  try {
    return hostname(value) === value.toLowerCase()
  } catch {
    return false
  }
}
