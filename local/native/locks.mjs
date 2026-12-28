// Distinct PostgreSQL advisory keys shared by all components. The writer holds
// its lease for the process lifetime; ordering and maintenance use shorter locks.
const scope = 22411
export const locks = Object.freeze({
  websites: `${scope},1`,
  maintenance: `${scope},2`,
  writer: `${scope},3`,
})
