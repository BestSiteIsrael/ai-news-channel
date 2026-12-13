#!/usr/bin/env bash
# Private cloud fallback run (GitHub-hosted runner, no recording station).
# Everything this prints goes to run.log, which the workflow encrypts before upload; the public job log
# shows only the exit code. Starts from a deliberately ineligible topic (it needs the signed-in station),
# so the pipeline must fall back to a public-screen tutorial on its own.
set -uo pipefail
export PIPELINE_LOCAL=true EPISODE_STATE_DIR=work/episodes
unset STATION_PROFILE STATION_OFFLINE
mkdir -p work/episodes work/usage
cp cloud/covered.json work/episodes/history.json

echo "== evidence: runner"
echo "run_id=${GITHUB_RUN_ID:-} run_attempt=${GITHUB_RUN_ATTEMPT:-} runner_os=${RUNNER_OS:-} runner_name=${RUNNER_NAME:-} runner_env=${RUNNER_ENVIRONMENT:-}"
uname -a
echo "STATION_PROFILE set: ${STATION_PROFILE:+yes}"
echo "default station profile folder ($HOME/ai-signal-chrome) exists: $([ -d "$HOME/ai-signal-chrome" ] && echo yes || echo no)"
echo "chrome processes: $(pgrep -c chrome || true) (Playwright Chromium only starts later, without a profile)"
npx tsx -e "import('./src/record/fallback.ts').then(m => console.log('stationAvailable:', JSON.stringify(m.stationAvailable())))"

echo "== seed (ineligible: needs the signed-in station)"
npx tsx src/cli.ts new-episode --file cloud/seed-episode.json || exit 10

echo "== run-episode"
npx tsx src/cli.ts run-episode --id cloud-seed
status=$?

echo "== evidence: episodes"
for f in work/episodes/*.json; do
  node -e '
    const e = require(process.argv[1]);
    if (!e.id) process.exit(0);
    console.log(JSON.stringify({ id: e.id, status: e.status, recordWhere: e.recordWhere, fallbackFor: e.fallbackFor, library: e.library, skipped: e.skipped && { kind: e.skipped.kind, reason: String(e.skipped.reason).slice(0, 200) } }));
  ' "$PWD/$f" || true
done
for r in work/*/rec/recording.json; do
  [ -f "$r" ] && node -e 'const r = require(process.argv[1]); console.log(process.argv[1], "where=", r.where, "steps=", r.steps.length, "takes=", JSON.stringify((r.language||{}).takes||[]))' "$PWD/$r"
done
ls -la out/*/ 2>/dev/null
echo "== narration fit (scenes cut at sentence ends, predicted longest still per output group)"
for e in work/*/edit.json; do
  [ -f "$e" ] && node -e 'const e = require(process.argv[1]); for (const f of e.fit || []) console.log(e.episodeId, f.group, f.scene, `${f.kept}/${f.of} sentences`, `still ${f.still}s (max ${f.limit}s)`, f.unfit ? "DOES NOT FIT" : ""); for (const w of e.warnings || []) console.log("warning:", w)' "$PWD/$e"
done
echo "== export gate per file (longest still, measured action sync)"
for g in out/*/export-check.json; do
  [ -f "$g" ] && node -e '
    const g = require(process.argv[1]);
    console.log(process.argv[1], "ready=", g.ready);
    for (const o of g.outputs) {
      console.log(` ${o.name}: ok=${o.ok} still=${o.stills && o.stills.longest}s/${o.stills && o.stills.limit}s cued=${o.sync && o.sync.cued}/${o.sync && o.sync.actions} measured=${o.clicks ? o.clicks.inSync + "/" + o.clicks.checked + (o.clicks.unverified ? " (" + o.clicks.unverified + " no visible change)" : "") : "-"} phone=${o.phone ? o.phone.readable + "/" + o.phone.moments : "-"} foreign=${o.foreignFrames.length} email=${o.emailFrames.length} text=${o.textIssues.length}`);
      for (const t of (o.clicks && o.clicks.timings) || []) console.log(`   ${t.scene} | ${t.kind} ${t.label} | word at ${t.cueAt}s, shown at ${t.shownAt}s, delta ${t.delta}s ${t.ok ? "OK" : "FAIL"} ${t.note || ""}`);
    }
  ' "$PWD/$g"
done
echo "== usage ledger rows: $(wc -l < work/usage/usage.jsonl 2>/dev/null || echo 0)"
echo "== usage ledger by stage / model / result (render and export-gate rows would be Gemini calls during rendering)"
node -e '
  const fs = require("fs");
  const rows = fs.existsSync("work/usage/usage.jsonl") ? fs.readFileSync("work/usage/usage.jsonl", "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  const c = {};
  for (const r of rows) {
    const res = r.ok ? "ok" : r.status === 429 ? (/PerDay/.test(r.error || "") ? "429-daily" : "429-minute") : String(r.status);
    const k = [r.stage, r.kind || "chat", r.model, res].join(" | ");
    c[k] = (c[k] || 0) + 1;
  }
  for (const k of Object.keys(c).sort()) console.log(c[k], k);
  console.log("retry attempts:", rows.filter((r) => (r.attempt || 0) > 0).length);
  console.log("rows during render/export-gate:", rows.filter((r) => r.stage === "render" || r.stage === "export-gate").length);
'

exit $status
