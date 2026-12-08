/**
 * Pure topological DAG swimlane layout and Bezier connection path generator.
 */

import { formatRelativeTime, parseRefs } from './parsers.js'

/** Palette for distinct branch swimlanes in the graph */
export const LANE_PALETTE = [
  '#38bdf8', // Cyan / Sky
  '#818cf8', // Indigo
  '#34d399', // Emerald
  '#fbbf24', // Amber
  '#f472b6', // Rose
  '#a78bfa', // Violet / Purple
  '#fb923c', // Orange
  '#2dd4bf', // Teal
]

const ROW_HEIGHT = 38
const LANE_WIDTH = 18
const LEFT_OFFSET = 18

/**
 * Topologically layout raw commits into swimlane DAG coordinates.
 *
 * @param {Array<{ hash: string, shortHash: string, parents: string[], author: string, email: string, date: string, subject: string, rawRefs: string }>} rawCommits
 * @param {object} status
 * @returns {{ nodes: any[], connections: any[], maxLane: number, totalHeight: number }}
 */
export function layoutGitGraph(rawCommits, status) {
  const commitMap = new Map()
  const childrenMap = new Map()

  for (const c of rawCommits) {
    commitMap.set(c.hash, c)
    for (const p of c.parents) {
      if (!childrenMap.has(p)) childrenMap.set(p, [])
      childrenMap.get(p).push(c.hash)
    }
  }

  // Active lanes tracker: index is column slot, value is expected next parent hash
  const activeLanes = []
  const nodes = []
  const connections = []
  let maxLane = 0

  let rowIndex = 0

  // 1. If repository is dirty, prepend a Working Changes virtual node at rowIndex 0
  if (status && status.isDirty) {
    const workingLane = 0
    const workingX = LEFT_OFFSET + workingLane * LANE_WIDTH
    const workingY = Math.round(ROW_HEIGHT * (rowIndex + 0.5))
    maxLane = Math.max(maxLane, workingLane)

    nodes.push({
      hash: 'working-tree',
      shortHash: 'changes',
      isWorkingTree: true,
      parents: status.headOid ? [status.headOid] : [],
      author: 'Working Directory',
      email: '',
      date: new Date().toISOString(),
      relativeTime: 'now',
      subject: `Uncommitted Changes (${status.staged} staged, ${status.unstaged} unstaged, ${status.untracked} untracked${status.unmerged ? `, ${status.unmerged} unmerged` : ''})`,
      refs: [{ type: 'head', name: status.headBranch || 'working tree' }],
      isHead: false,
      isMerge: false,
      lane: workingLane,
      color: '#f59e0b', // Amber/Yellow
      x: workingX,
      y: workingY,
    })

    // Reserve lane 0 for head connection
    activeLanes[0] = status.headOid
    rowIndex++
  }

  // 2. Layout regular commits
  for (const c of rawCommits) {
    // Find if this commit was expected in any active lane
    let assignedLane = activeLanes.indexOf(c.hash)

    if (assignedLane === -1) {
      // Find the first free slot
      const freeIdx = activeLanes.indexOf(null)
      if (freeIdx !== -1) {
        assignedLane = freeIdx
      } else {
        assignedLane = activeLanes.length
      }
    }

    maxLane = Math.max(maxLane, assignedLane)

    // Clear all occurrences of current commit from active lanes
    for (let i = 0; i < activeLanes.length; i++) {
      if (activeLanes[i] === c.hash) activeLanes[i] = null
    }

    const isHead = c.hash === status?.headOid
    const isMerge = c.parents.length > 1
    const refs = parseRefs(c.rawRefs)
    const color = LANE_PALETTE[assignedLane % LANE_PALETTE.length]
    const x = LEFT_OFFSET + assignedLane * LANE_WIDTH
    const y = Math.round(ROW_HEIGHT * (rowIndex + 0.5))

    nodes.push({
      hash: c.hash,
      shortHash: c.shortHash,
      isWorkingTree: false,
      parents: c.parents,
      author: c.author,
      email: c.email,
      date: c.date,
      relativeTime: formatRelativeTime(c.date),
      subject: c.subject,
      refs,
      isHead,
      isMerge,
      lane: assignedLane,
      color,
      x,
      y,
    })

    // Update active lanes for parents
    for (let pIdx = 0; pIdx < c.parents.length; pIdx++) {
      const parentHash = c.parents[pIdx]
      // Avoid duplicate lanes for the same parent commit
      if (activeLanes.includes(parentHash)) continue

      if (pIdx === 0 && (activeLanes[assignedLane] === null || activeLanes[assignedLane] === undefined)) {
        // Primary parent continues straight down the same lane
        activeLanes[assignedLane] = parentHash
      } else {
        // Fork/Merge parent takes the first available free lane
        const nextFree = activeLanes.indexOf(null)
        if (nextFree !== -1) {
          activeLanes[nextFree] = parentHash
          maxLane = Math.max(maxLane, nextFree)
        } else {
          activeLanes.push(parentHash)
          maxLane = Math.max(maxLane, activeLanes.length - 1)
        }
      }
    }

    // Compress trailing empty lanes
    while (activeLanes.length > 0 && activeLanes[activeLanes.length - 1] === null) {
      activeLanes.pop()
    }

    rowIndex++
  }

  // 3. Generate clean, tight connection curves between child node and parent node
  const nodeLookup = new Map()
  for (const n of nodes) nodeLookup.set(n.hash, n)

  for (const n of nodes) {
    for (const pHash of n.parents) {
      const parentNode = nodeLookup.get(pHash)
      if (parentNode) {
        const x1 = n.x
        const y1 = n.y
        const x2 = parentNode.x
        const y2 = parentNode.y

        let path = ''
        if (x1 === x2) {
          // Direct straight vertical track
          path = `M ${x1} ${y1} L ${x2} ${y2}`
        } else if (y2 <= y1 + ROW_HEIGHT) {
          // Direct smooth transition over single row
          const cy = (y1 + y2) / 2
          path = `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${y2}`
        } else {
          // Smooth 1-row lane change transition, then clean vertical line down to target
          const midY = y1 + ROW_HEIGHT
          const cy = y1 + ROW_HEIGHT * 0.5
          path = `M ${x1} ${y1} C ${x1} ${cy}, ${x2} ${cy}, ${x2} ${midY} L ${x2} ${y2}`
        }

        connections.push({
          fromHash: n.hash,
          toHash: pHash,
          color: n.color,
          path,
          isMerge: n.isMerge && n.parents.indexOf(pHash) > 0,
        })
      }
    }
  }

  return {
    nodes,
    connections,
    maxLane,
    totalWidth: LEFT_OFFSET * 2 + (maxLane + 1) * LANE_WIDTH,
    totalHeight: ROW_HEIGHT * (rowIndex + 1),
  }
}
