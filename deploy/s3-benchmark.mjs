#!/usr/bin/env node
// Compare time-to-first-byte and throughput of:
//   (A) your Immich server (e.g. https://photos.example.com/api/assets/:id/original), and
//   (B) the presigned bucket URL that Immich redirects to (so you measure what the phone really gets).
//
// Run it FROM THE NETWORK YOU CARE ABOUT (phone hotspot / office / other city), not from the server.
//
//   node s3-benchmark.mjs <immich-base-url> <api-key> <asset-id> [runs=5]
//
// The API key needs asset.read + asset.download permissions. Pick an asset older than your retention window
// (already evicted), otherwise Immich serves it locally and both columns measure the server.
// Requires Node 18+.

const [base, apiKey, assetId, runsArg] = process.argv.slice(2);
if (!base || !apiKey || !assetId) {
  console.error('usage: node s3-benchmark.mjs <immich-base-url> <api-key> <asset-id> [runs]');
  process.exit(1);
}
const runs = Number(runsArg ?? 5);
const url = `${base.replace(/\/$/, '')}/api/assets/${assetId}/original`;

async function timed(target, headers = {}, redirect = 'follow') {
  const t0 = performance.now();
  const res = await fetch(target, { headers, redirect });
  const ttfb = performance.now() - t0;
  let bytes = 0;
  if (res.body) for await (const chunk of res.body) bytes += chunk.length;
  const total = performance.now() - t0;
  return { status: res.status, ttfb, total, bytes, location: res.headers.get('location') };
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const fmt = (n) => n.toFixed(0).padStart(6) + ' ms';
const mbps = (bytes, ms) => ((bytes * 8) / 1e6 / (ms / 1000)).toFixed(1) + ' Mbit/s';

// Step 1: ask Immich (do not follow) to see where it sends us.
const probe = await timed(url, { 'x-api-key': apiKey }, 'manual');
const redirected = probe.status >= 300 && probe.status < 400 && probe.location;
console.log(`Immich answered ${probe.status} in ${fmt(probe.ttfb)} -> ${redirected ? 'REDIRECT to bucket' : 'served from local disk'}`);
if (!redirected) console.log('  (asset is still local: pick an older asset to compare bucket vs server)\n');

const server = [];
const bucket = [];
for (let i = 0; i < runs; i++) {
  // Via the server end-to-end (follows the redirect when there is one)
  server.push(await timed(url, { 'x-api-key': apiKey }));
  if (redirected) {
    // Fresh presigned URL each run, hitting the bucket/CDN directly (no api key sent to a third party)
    const r = await timed(url, { 'x-api-key': apiKey }, 'manual');
    bucket.push(await timed(r.location));
  }
}

const report = (label, rows) => {
  if (!rows.length) return;
  const ttfb = median(rows.map((r) => r.ttfb));
  const total = median(rows.map((r) => r.total));
  console.log(`${label.padEnd(28)} TTFB ${fmt(ttfb)}   total ${fmt(total)}   ${mbps(rows[0].bytes, total)}   (${(rows[0].bytes / 1e6).toFixed(2)} MB, median of ${rows.length})`);
};
console.log('');
report('via Immich (incl. redirect)', server);
report('bucket URL direct', bucket);
console.log('\nThe lower TTFB + higher Mbit/s wins for the network you ran this from.');
console.log('To benchmark the *local PC* path instead, set IMMICH_S3_LOCAL_RETENTION_DAYS very high, re-run on a local asset.');
