// Verify the ported precision rules against REAL pool jobs.
import { rankJobs } from '../src/rerank.mjs'
import fs from 'fs'

// Pull up to 200 real fresh pool jobs (API caps at 200/request)
async function loadJobs() {
  const files = ['/tmp/rerank-test-jobs.json']
  if (fs.existsSync(files[0])) return JSON.parse(fs.readFileSync(files[0], 'utf8'))
  // pool/search with an empty-ish query returns a broad slice
  const res = await fetch('http://127.0.0.1:3120/pool/fresh?limit=200&days=90')
  const body = await res.json()
  const jobs = (body?.jobs || body || []).filter((j) => j.title)
  fs.writeFileSync(files[0], JSON.stringify(jobs))
  return jobs
}

// Shalom-style profile
const profile = {
  skills: ['TypeScript', 'React', 'Next.js', 'Node.js', 'PostgreSQL', 'Machine Learning', 'C'],
  keywords: ['full stack', 'remote', 'software engineer', 'AI'],
  identity: { headline: 'Software Engineer / Full-Stack Developer' },
  summary: 'Product-focused engineer who builds and ships complete applications with AI assistance.',
}

const jobs = await loadJobs()
console.log(`loaded ${jobs.length} real pool jobs\n`)

const { ranked } = await rankJobs({ profile, jobs })

const relevant = ranked.filter((r) => r.relevant)
const irrelevant = ranked.filter((r) => !r.relevant)
console.log(`relevant: ${relevant.length} / ${jobs.length} (${(100 * relevant.length / jobs.length).toFixed(1)}%)`)
console.log(`refine-only exactness: irrelevant (below threshold) = ${irrelevant.length}\n`)

console.log('=== TOP 12 RELEVANT ===')
for (const r of relevant.slice(0, 12)) {
  const chips = r.chips.join(', ')
  console.log(`score=${r.score.toFixed(2)} | ${(r.job.title || '').slice(0, 50)} @ ${(r.job.company || '').slice(0, 18)} | [${chips}]`)
}
if (!relevant.length) {
  // diagnose: which committed skills match ANY doc at all?
  const names = ['typescript', 'react', 'next.js', 'node.js', 'postgresql']
  for (const n of names) {
    const c = jobs.filter((j) => {
      const hay = `${j.title || ''} ${j.description || ''} ${j.location || ''}`.toLowerCase()
      return new RegExp(`\\b${n.replace('.', '\\.')}\\b`).test(hay)
    }).length
    console.log(`  corpus count for '${n}': ${c}`)
  }
}

// Rule 1 check: 'C' (short skill) must NOT include jobs alone.
const cOnly = relevant.filter((r) => r.chips.includes('C') && r.broadeners.length === 0)
console.log(`\njobs whose only broadening skill is 'C': ${cOnly.length} (must be 0 — short=refine-only)`)

// Rule 2: committed React never matches 'reaction'/'reactor' (whole-token exact).
const reactJobs = relevant.filter((r) => r.chips.includes('react'))
const falseReact = reactJobs.filter((r) => {
  const t = (r.job.title || '').toLowerCase()
  return /\breaction\b|\breactor\b|\breacts\b/.test(t)
})
console.log(`React results: ${reactJobs.length}, false whole-token violations: ${falseReact.length} (must be 0)`)

// Rule 2b: 'C#' token must survive as one token, not split into C + #.
const csJobs = relevant.filter((r) => r.chips.includes('c#'))
const csProps = ranked.filter((r) => (r.job.title || '').toLowerCase().includes('c#') && r.chips.includes('C'))
console.log(`'C#' chips: ${csJobs.length}, jobs C# in title w/ C# chip: ${csProps.length}`)

// Rule 4: 'Machine Learning' matches only when BOTH tokens present.
const mlJobs = relevant.filter((r) => r.chips.includes('Machine Learning'))
const mlBoth = mlJobs.filter((r) => {
  const t = `${r.job.title || ''} ${r.job.description || ''}`.toLowerCase()
  return /\bmachine\b/.test(t) && /\blearning\b/.test(t)
})
console.log(`'Machine Learning' results: ${mlJobs.length}, all with both tokens: ${mlBoth.length === mlJobs.length}`)

console.log('\nRESULT: ' + (cOnly.length === 0 && falseReact.length === 0 && mlBoth.length === mlJobs.length ? 'PRECISION RULES PASS' : 'RULES VIOLATED'))