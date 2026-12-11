#!/usr/bin/env node
// Node bridge: reads jobs JSON on stdin, upserts via store.mjs, prints counts.
// Called by load-dataset.py in batches of 500.
import { upsertMany } from '../src/store.mjs';

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const jobs = JSON.parse(chunks.join(''));
const counts = upsertMany(jobs);
console.log(JSON.stringify(counts));