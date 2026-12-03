import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function classifyScore(score) {
  if (score >= 90) {
    return 'A'
  }
  if (score >= 60) {
    return 'B'
  }
  return 'C'
}

export function summarizeScores(scores) {
  let passed = 0
  const grades = []
  for (const raw of scores) {
    const score = raw ?? 0
    const grade = classifyScore(score)
    grades.push(grade)
    if (grade !== 'C') {
      passed += 1
    }
  }
  return {
    total: scores.length,
    passed,
    passRate: scores.length > 0 ? passed / scores.length : 0,
    grades,
  }
}

export function run() {
  return summarizeScores([95, 72, 40, null])
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const result = run()
  const coverage = globalThis.__coverage__ ?? {}
  console.log(JSON.stringify({ result, instrumentedFiles: Object.keys(coverage).length }, null, 2))
}
