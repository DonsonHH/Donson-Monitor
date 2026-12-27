import { randomBytes, randomUUID, createHash, pbkdf2Sync } from 'node:crypto'
const locations = [
  ['新加坡', 'SG', '亚洲', 'Singapore', 'sgp'],
  ['东京', 'JP', '亚洲', 'Tokyo', 'tyo'],
  ['法兰克福', 'DE', '欧洲', 'Frankfurt', 'fra'],
  ['洛杉矶', 'US', '美洲', 'Los Angeles', 'lax'],
  ['伦敦', 'GB', '欧洲', 'London', 'lon'],
  ['首尔', 'KR', '亚洲', 'Seoul', 'sel'],
  ['悉尼', 'AU', '大洋洲', 'Sydney', 'syd'],
  ['阿姆斯特丹', 'NL', '欧洲', 'Amsterdam', 'ams'],
  ['多伦多', 'CA', '美洲', 'Toronto', 'yyz'],
  ['内部测试', 'CN', '内部', 'Private', 'secret'],
]
const GiB = 2 ** 30
export function sample(i, offset = 0) {
  const t = Date.now() / 16000 + offset
  const ram_total = [8, 4, 16, 8, 8][i % 5] * GiB,
    disk_total = [96, 64, 128][i % 3] * GiB
  return {
    cpu: +Math.max(
      0,
      Math.min(
        99,
        (i === 2 ? 95 : 12 + ((i * 23) % 48)) + 6 * Math.sin(t + i * 4) + 3 * Math.cos(t * 2 + i),
      ),
    ).toFixed(1),
    ram_total,
    ram: Math.floor(ram_total * (0.23 + 0.087 * (i % 7) + 0.01 * Math.sin(t))),
    disk_total,
    disk: Math.floor(disk_total * (0.33 + 0.06 * (i % 8))),
    net_in: Math.floor(1200000 * (1 + Math.sin(t + i)) + 12700 * (i + 1)),
    net_out: Math.floor(130000 * (1 + Math.cos(t * 1.5 + i)) + 4500 * (i + 1)),
    net_total_up: Math.floor((12.4 + i * 14) * GiB),
    net_total_down: Math.floor((37.5 + i * 9) * GiB),
    connections: 93 + i * 22,
    uptime: 380000 + i * 73233,
    load: 0.64,
    process_count: 114,
    version: 'demo',
  }
}
export async function seed(pool) {
  const password = randomBytes(19).toString('base64url'),
    salt = randomBytes(16)
  const hash = [
    'pbkdf2_sha256',
    10000,
    salt.toString('base64'),
    pbkdf2Sync(password, salt, 10000, 32, 'sha256').toString('base64'),
  ].join('$')
  await pool.query('insert into users(uuid,username,passwd) values ($1,$2,$3)', [
    randomUUID(),
    'preview',
    hash,
  ])
  await pool.query(
    "insert into settings(key,value) values ('site_title','Donson Monitor') on conflict(key) do update set value=excluded.value",
  )
  await pool.query("update settings set value='' where key='site_subtitle'")
  const nodes = []
  for (const [i, [city, region, group, label, tag]] of locations.entries()) {
    const uuid = randomUUID(),
      token = randomBytes(32).toString('hex')
    const fingerprint = 'sha256:' + createHash('sha256').update(token).digest('hex')
    const { ram_total, disk_total } = sample(i)
    await pool.query(
      `insert into clients(uuid,name,token_hash,remark,hidden,region,"group",public_remark,os,arch,cpu_name,cpu_cores,mem_total,disk_total,sort_order,version)
   values($1,$2,$3,'internal-only-note',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'demo')`,
      [
        uuid,
        tag.toUpperCase() + '-0' + ((i % 3) + 1),
        fingerprint,
        i === 9 ? 1 : 0,
        region,
        group,
        city + ' · ' + label,
        i % 2 ? 'Debian 12' : 'Ubuntu 24.04',
        i % 3 ? 'x86_64' : 'aarch64',
        i % 3 ? 'AMD EPYC' : 'Ampere Altra',
        [4, 2, 8][i % 3],
        ram_total,
        disk_total,
        i,
      ],
    )
    const history = Array.from({ length: 288 }, (_, j) => ({
      ...sample(i, -j / 3),
      client: uuid,
      time: new Date(Date.now() - (j + 1) * 300000 - (i === 7 ? 3600000 : 0)).toISOString(),
    }))
    await pool.query(
      `insert into records(client,time,cpu,ram,ram_total,disk,disk_total,net_in,net_out,net_total_up,net_total_down,uptime)
   select client,time,cpu,ram,ram_total,disk,disk_total,net_in,net_out,net_total_up,net_total_down,uptime from jsonb_populate_recordset(null::records,$1::jsonb)`,
      [JSON.stringify(history)],
    )
    nodes.push({ uuid, token, i })
  }
  return { password, nodes }
}
export async function report(origin, node, metrics = sample(node.i)) {
  const res = await fetch(origin + '/api/clients/report', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + node.token, 'Content-Type': 'application/json' },
    body: JSON.stringify(metrics),
  })
  if (!res.ok) throw Error('Report HTTP ' + res.status)
  return res.json()
}
