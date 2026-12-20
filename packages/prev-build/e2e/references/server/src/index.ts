import { formatGreeting } from '@prev-build-e2e/references-shared'

export function greet(name: string): { message: string } {
  return { message: formatGreeting(name) }
}
