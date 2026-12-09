import assert from "node:assert/strict"
import { test } from "node:test"
import { releaseApi } from "../../ci/build/managed-release.mjs"

const apiUrl = "https://api.example.test"
const repo = "example/code-server"
const attemptJobs = "/repos/example/code-server/actions/runs/42/attempts/2/jobs?per_page=100&page=1"
const completed = (name, conclusion = "success") => ({ name, status: "completed", conclusion })

function fakeApi(...requests) {
  const api = releaseApi({
    apiUrl,
    repo,
    token: "test-token",
    fetch: async (url, options) => {
      const request = requests.shift()
      assert.ok(request, `unexpected request to ${url}`)
      const [path, response] = request
      assert.equal(url, `${apiUrl}${path}`)
      assert.equal(options.headers.Authorization, "Bearer test-token")
      return typeof response === "function" ? response(options.signal) : response
    },
  })
  return { ...api, done: () => assert.equal(requests.length, 0) }
}

// A partial rerun reports carried-over successes as well as its live jobs.
// A success from a different job cannot satisfy a still-pending dependency.
test("waits for all named jobs in the current attempt", async () => {
  const carried = { ...completed("compile"), run_attempt: 1 }
  const api = fakeApi(
    [attemptJobs, Response.json({ jobs: [completed("other"), carried] })],
    [attemptJobs, Response.json({ jobs: [carried, { name: "verify", status: "in_progress", conclusion: null }] })],
    [attemptJobs, Response.json({ jobs: [carried, completed("verify")] })],
  )
  await api.waitForJobs(42, 2, ["compile", "verify"], { interval: 0 })
  api.done()
})

for (const conclusion of ["failure", "cancelled", "skipped"]) {
  test(`fails immediately if the compile job concluded ${conclusion}`, async () => {
    const api = fakeApi([attemptJobs, Response.json({ jobs: [completed("compile", conclusion)] })])
    await assert.rejects(
      api.waitForJobs(42, 2, ["compile"], { interval: 0 }),
      new RegExp(`compile concluded ${conclusion}`),
    )
    api.done()
  })
}

test("stops waiting at the deadline even when the job is still missing", async () => {
  const controller = new AbortController()
  const api = fakeApi([
    attemptJobs,
    (signal) => {
      controller.abort(new DOMException("deadline", "TimeoutError"))
      assert.equal(signal.reason.name, "TimeoutError")
      return Response.json({ jobs: [] })
    },
  ])
  await assert.rejects(api.waitForJobs(42, 2, ["compile"], { signal: controller.signal }), { name: "AbortError" })
  api.done()
})

test("does not mistake an API error for jobs that are still queued", async () => {
  const api = fakeApi([attemptJobs, new Response(null, { status: 403 })])
  await assert.rejects(api.waitForJobs(42, 2, ["compile"]), /HTTP 403/)
  api.done()
})

const sha = "a".repeat(40)
const runs = `/repos/${repo}/actions/workflows/managed-release.yml/runs?head_sha=${sha}&per_page=100&page=`
const artifacts = (id) => `/repos/${repo}/actions/runs/${id}/artifacts?per_page=100&page=1`
const successful = (id) => ({ id, head_sha: sha, status: "completed", conclusion: "success" })
const next = { headers: { link: '<https://api.example.test/next>; rel="next"' } }
const names = ["linux-amd64", "linux-arm64", "windows-amd64", "macos-amd64", "macos-arm64"].map(
  (target) => `code-server-4.149.0-kk.1-${target}`,
)
const packages = names.map((name, index) => ({ id: index + 1, name, expired: false }))

// Query by SHA and workflow only: GitHub's success index can lag the run itself.
// Ignore unrelated runs and incomplete or expired builds; exact artifact IDs
// identify all five packages without a wildcard download.
test("selects the newest successful same-commit run with every unexpired platform artifact", async () => {
  const api = fakeApi(
    [
      `${runs}1`,
      Response.json(
        {
          workflow_runs: [
            { ...successful(46), head_sha: "b".repeat(40) },
            { ...successful(45), conclusion: "failure" },
            { ...successful(47), status: "in_progress" },
            successful(44),
            successful(43),
          ],
        },
        next,
      ),
    ],
    [artifacts(44), Response.json({ artifacts: [] })],
    [artifacts(43), Response.json({ artifacts: [...packages.slice(0, 4), { ...packages[4], expired: true }] })],
    [`${runs}2`, Response.json({ workflow_runs: [successful(42), successful(41)] })],
    [artifacts(42), Response.json({ artifacts: [{ id: 99, name: "vscode-compiled", expired: false }, ...packages] })],
  )
  assert.deepEqual(await api.findBuild(sha, names), { runId: 42, artifactIds: [1, 2, 3, 4, 5] })
  api.done()
})

test("refuses to promote an incomplete artifact set", async () => {
  const api = fakeApi(
    [`${runs}1`, Response.json({ workflow_runs: [successful(42)] })],
    [artifacts(42), Response.json({ artifacts: packages.slice(1) })],
  )
  await assert.rejects(api.findBuild(sha, names), /No successful managed release build/)
  api.done()
})
