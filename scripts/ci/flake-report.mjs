const keyOf = ({ kind, platform, lane, sample }) => `${kind}-${platform}-lane-${lane}-sample-${sample}`;

export function expectedSlices(plan) {
  const slices = [];
  const add = (kind, platform, lanes, count = 1) => {
    for (let lane = 1; lane <= lanes; lane++) {
      for (let sample = 1; sample <= count; sample++) slices.push({ kind, platform, lane, sample });
    }
  };
  add("unit", "linux", 1);
  add("unit", "windows", plan?.windowsUnit.length ?? 2);
  add("e2e", "linux", plan?.linuxE2e.length ?? 4);
  add("e2e", "macos", plan?.nativeE2e.length ?? 4);
  add("e2e", "windows", plan?.nativeE2e.length ?? 4);
  return slices.map((slice) => ({ ...slice, key: keyOf(slice) }));
}

function relativeFile(file, workspace) {
  if (typeof file !== "string") return file;
  const normalized = file.replaceAll("\\", "/");
  const root = workspace?.replaceAll("\\", "/").replace(/\/$/, "");
  return root && normalized.toLowerCase().startsWith(`${root.toLowerCase()}/`)
    ? normalized.slice(root.length + 1) : normalized;
}

export function createSlice({ kind, platform, lane, sample = 1, workspace, first, retries, jobStatus, firstOutcome, retryOutcome, unitVerdict }) {
  const slice = { kind, platform, lane: Number(lane), sample: Number(sample) };
  const firstTests = kind === "unit"
    ? (first?.suites ?? []).flatMap((suite) => (suite.tests ?? []).map((test) => ({ ...test, project: suite.project, file: relativeFile(suite.file, workspace) })))
    : (first?.tests ?? []);
  const retryTests = retries.flatMap((report) => kind === "unit"
    ? (report?.suites ?? []).flatMap((suite) => suite.tests ?? []) : (report?.tests ?? []));
  const failed = firstTests.filter((test) => kind === "unit" ? test.state === "failed" : test.outcome === "unexpected");
  const failures = failed.map((test) => {
    const candidates = retryTests.filter((candidate) => candidate.id === test.id
      && (kind !== "unit" || candidate.state !== "skipped"));
    let retry = "unknown";
    if (test.completed && failed.filter((other) => other.id === test.id).length === 1
      && candidates.length === 1 && candidates[0].completed) {
      const state = kind === "unit" ? candidates[0].state : candidates[0].outcome;
      if (state === (kind === "unit" ? "passed" : "expected")
        && (kind === "unit" || (candidates[0].status === "passed" && candidates[0].expectedStatus === "passed"))) retry = "recovered";
      else if (state === (kind === "unit" ? "failed" : "unexpected")) retry = "failed";
    }
    return { id: test.id, name: test.name, ...(kind === "unit" ? { project: test.project, file: test.file, failureKind: test.failureKind, message: test.message, propertySeed: test.propertySeed } : {}), retry };
  });
  // A progress snapshot from a killed unit run has no suites, so its counts are unknown.
  const counted = kind === "unit" ? Array.isArray(first?.suites) : !!first;
  return {
    ...slice, key: keyOf(slice), jobStatus, firstOutcome, retryOutcome,
    ...(kind === "unit" ? { unitVerdict: unitVerdict ?? { outcome: "incomplete", reason: "No verified unit verdict" } } : {}),
    first: { available: !!first, complete: first?.complete === true, status: first?.reason ?? first?.status ?? null,
      tests: counted ? firstTests.length : null, errors: counted ? (kind === "unit" ? (first.unhandledErrors ?? 0) + (first.hookErrors ?? 0) + first.suites.reduce((n, suite) => n + (suite.errors ?? 0), 0) : (first.errors ?? 0) + (first.hookErrors ?? 0)) : null,
      ...(kind === "unit" && first?.completion ? { completion: first.completion } : {}) },
    failures,
  };
}

export function matchingWindowsReplay(verdicts, { attempt, count, digest, result }) {
  return verdicts.filter((verdict) => verdict?.digest === digest && Number.isSafeInteger(verdict.attempt)
    && verdict.attempt > 0 && verdict.attempt <= attempt && Array.isArray(verdict.tests) && verdict.tests.length === count
    && (result === "success" ? verdict.outcome === "recovered" : verdict.attempt === attempt && verdict.outcome !== "recovered"))
    .sort((a, b) => b.attempt - a.attempt)[0];
}

export function aggregateSlices({ slices, runId, attempt, sha, headSha, plan, warnings = [], windowsReplay }) {
  const expected = expectedSlices(plan);
  const byKey = new Map();
  const allowed = new Set(expected.map((slice) => slice.key));
  for (const slice of slices) {
    if (!allowed.has(slice.key) || slice.key !== keyOf(slice)) throw new Error(`Unexpected slice: ${slice.key}`);
    if (byKey.has(slice.key)) throw new Error(`Duplicate slice: ${slice.key}`);
    byKey.set(slice.key, slice);
  }
  const missingSlices = expected.filter((slice) => !byKey.has(slice.key));
  const ordered = expected.filter((slice) => byKey.has(slice.key)).map((slice) => byKey.get(slice.key));
  const byReplayId = new Map((windowsReplay?.tests ?? []).map((test) => [`${test.lane}:${test.id}`, test]));
  for (const slice of ordered) {
    if (slice.kind !== "unit" || slice.platform !== "windows" || slice.unitVerdict?.outcome !== "delegated") continue;
    slice.failures = slice.failures.map((failure) => {
      const replay = byReplayId.get(`${slice.lane}:${failure.id}`);
      return replay && replay.name === failure.name && replay.file === failure.file ? { ...failure, replay: replay.outcome }
        : failure.retry === "failed" ? { ...failure, replay: "unknown" } : failure;
    });
  }
  const failures = ordered.flatMap((slice) => slice.failures);
  const finalOutcome = (test) => test.replay ?? test.retry;
  return { schemaVersion: 2, windowsReplay: windowsReplay ?? null, runId: runId ?? null, attempt: Number(attempt ?? 1), sha: sha ?? null, headSha: headSha || null,
    generatedAt: new Date().toISOString(), expectedSlices: expected.length, missingSlices, warnings,
    totals: { initialFailures: failures.length, recovered: failures.filter((test) => finalOutcome(test) === "recovered").length,
      failed: failures.filter((test) => finalOutcome(test) === "failed").length, unknown: failures.filter((test) => finalOutcome(test) === "unknown").length },
    slices: ordered };
}
