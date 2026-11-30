// Query fan-out: one term -> seniority x discipline (+remote) variations.
// Pattern mirrors ApplyOS src/discovery/index.ts expandTerms, widened to
// hit the volume the pool needs. jseek caps ~16 results/query, so fan-out is
// the only way to grow its yield.

const SENIORITY = ['', 'Senior ', 'Staff ', 'Junior '];
const DISCIPLINES = [
  'Software Engineer',
  'Backend Engineer',
  'Frontend Engineer',
  'Full-Stack Developer',
  'Full Stack Developer',
  'React Developer',
  'Python Developer',
  'Node.js Developer',
  'Java Developer',
  'DevOps Engineer',
  'Platform Engineer',
  'Data Engineer',
  'Site Reliability Engineer',
  'Machine Learning Engineer',
];
const REMOTE_SUFFIXES = ['', ' Remote', ' Fully Remote', ' Remote Canada'];

export function expandTerms(base, max = 28) {
  const baseLower = (base || '').trim().toLowerCase();
  const out = [];
  const push = (t) => {
    const s = t.trim();
    if (!s || out.some((x) => x.toLowerCase() === s.toLowerCase())) return;
    out.push(s);
  };

  if (baseLower) push(base); // keep the user's exact term first
  // seniority x discipline, no suffix (deterministic rotation for variety)
  const grid = [];
  for (const sen of SENIORITY) for (const disc of DISCIPLINES) grid.push(sen + disc);
  // deterministic shuffle seeded by disc index so each batch varies
  for (let i = 0; i < grid.length; i += 3) push(grid[i % grid.length]);
  for (let i = 1; i < grid.length; i += 3) push(grid[i % grid.length]);
  for (let i = 2; i < grid.length; i += 3) push(grid[i % grid.length]);
  // remote-flavored tail
  for (const d of DISCIPLINES.slice(0, 5)) {
    for (const r of REMOTE_SUFFIXES) push(d + r);
  }
  return out.slice(0, max);
}

export function expandTermsForBoards(terms) {
  // Boards are whole-company feeds: term list is irrelevant there, but the
  // API shape stays uniform — return terms unchanged for the term sources.
  return terms;
}