// Build constants (not deployment data). The repository URL defaults to the official sample repository; someone who
// builds the console from a fork sets VITE_CONSOLE_REPO_URL (e.g. https://github.com/<owner>/<repo>) to point the links
// and the `llmar` download at their copy. An empty value turns the links off: the console then shows repository paths
// as text.

const DEFAULT_REPO_URL = 'https://github.com/aws-samples/sample-llm-agentic-auto-router'
const repo = ((import.meta.env.VITE_CONSOLE_REPO_URL as string | undefined) ?? DEFAULT_REPO_URL).replace(/\/$/, '')
const branch = (import.meta.env.VITE_CONSOLE_REPO_BRANCH as string | undefined) ?? 'main'

export const HARBOR_SUMMARY_PATH = 'docs/experiments/harbor-summary.zh-CN.md'
export const CLI_PATH = 'tools/llmar/llmar'

/** Browsable URL of a repository file, or undefined when no repository URL was configured. */
export function repoFileUrl(path: string): string | undefined {
  if (!/^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(repo)) return undefined
  return `${repo}/blob/${branch}/${path}`
}

/** Raw download URL of a repository file on GitHub, or undefined. */
export function repoRawUrl(path: string): string | undefined {
  const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)$/.exec(repo)
  return m ? `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${branch}/${path}` : undefined
}
