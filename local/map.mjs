// Coastline source: public-domain Natural Earth via world-atlas 2.0.2.
import { feature } from 'topojson-client'
import { readFileSync, writeFileSync } from 'node:fs'
import { geoContains } from 'd3-geo'
const topo = JSON.parse(
  readFileSync(new URL('./node_modules/world-atlas/land-110m.json', import.meta.url)),
)
const land = feature(topo, topo.objects.land)
const rows = []
for (let y = 1; y < 287; y += 5) {
  for (let x = 2; x < 720; x += 5) {
    const lon = x / 2 - 180,
      lat = 84 - y / 2
    if (geoContains(land, [lon, lat])) rows.push('M' + x + ' ' + y + 'h.1')
  }
}
writeFileSync(
  new URL('../frontend/public/coast.svg', import.meta.url),
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 288"><path fill="none" stroke="#84a4a5" stroke-linecap="round" stroke-width="2.85" d="' +
    rows.join('') +
    '"/></svg>',
)
