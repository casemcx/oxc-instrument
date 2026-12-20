export interface Item {
  id: string
  count: number
}

export function createItem(id: string, count = 1): Item {
  return { id, count }
}
