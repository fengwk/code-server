import { appendFile } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"

export function releaseApi({ apiUrl, repo, token, fetch: fetchImpl = globalThis.fetch }) {
  if (!token) throw new Error("GITHUB_TOKEN is required")

  async function* list(route, key, signal) {
    for (let page = 1; ; page++) {
      const separator = route.includes("?") ? "&" : "?"
      const response = await fetchImpl(
        `${apiUrl}/repos/${repo}/actions/${route}${separator}per_page=100&page=${page}`,
        {
          headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}` },
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        },
      )
      if (!response.ok) throw new Error(`GitHub Actions ${route}: HTTP ${response.status}`)
      yield* (await response.json())[key]
      if (!response.headers.get("link")?.includes('rel="next"')) return
    }
  }

  return {
    // Waiting is cheap; the bound only catches a compile job that never finishes.
    async waitForJobs(runId, attempt, names, { signal = AbortSignal.timeout(60 * 60_000), interval = 10_000 } = {}) {
      for (;;) {
        const successful = new Set()
        for await (const job of list(`runs/${runId}/attempts/${attempt}/jobs`, "jobs", signal)) {
          if (!names.includes(job.name) || job.status !== "completed") continue
          if (job.conclusion !== "success") throw new Error(`${job.name} concluded ${job.conclusion}`)
          successful.add(job.name)
        }
        if (names.every((name) => successful.has(name))) return
        await sleep(interval, undefined, { signal })
      }
    },

    async findBuild(sha, names, signal = AbortSignal.timeout(2 * 60_000)) {
      // The workflow runs API lists the newest run first. Successful publish-only
      // runs and runs whose packages have expired won't have the full set.
      // Check completion locally because the success index can lag behind the run.
      const runs = `workflows/managed-release.yml/runs?head_sha=${encodeURIComponent(sha)}`
      for await (const run of list(runs, "workflow_runs", signal)) {
        if (run.head_sha !== sha || run.status !== "completed" || run.conclusion !== "success") continue
        const artifacts = new Map()
        for await (const artifact of list(`runs/${run.id}/artifacts`, "artifacts", signal)) {
          if (!artifact.expired && names.includes(artifact.name)) artifacts.set(artifact.name, artifact.id)
        }
        if (names.every((name) => artifacts.has(name))) {
          return { runId: run.id, artifactIds: names.map((name) => artifacts.get(name)) }
        }
      }
      throw new Error(`No successful managed release build for ${sha} has all platform artifacts`)
    },
  }
}

if (import.meta.main) {
  const env = process.env
  const [command, ...names] = process.argv.slice(2)
  if (!names.length) throw new Error("Specify the required job or artifact names")
  const api = releaseApi({ apiUrl: env.GITHUB_API_URL, repo: env.GITHUB_REPOSITORY, token: env.GITHUB_TOKEN })
  if (command === "wait") {
    await api.waitForJobs(env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT, names)
  } else if (command === "find-build") {
    const { runId, artifactIds } = await api.findBuild(env.GITHUB_SHA, names)
    console.log(`Promoting artifacts from run ${runId}`)
    await appendFile(env.GITHUB_OUTPUT, `run-id=${runId}\nartifact-ids=${artifactIds.join(",")}\n`)
  } else {
    throw new Error(`Unknown managed release command: ${command}`)
  }
}
