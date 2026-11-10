import { LayoutEdge, type LayoutNode } from './layout/node.js'

/**
 * Returns the usable content width inside the text leaf's paint bounds.
 */
const getMaxWidth = (yogaNode: LayoutNode, outerWidth = yogaNode.getComputedWidth()): number => {
  return Math.max(
    0,
    outerWidth -
      yogaNode.getComputedPadding(LayoutEdge.Left) -
      yogaNode.getComputedPadding(LayoutEdge.Right) -
      yogaNode.getComputedBorder(LayoutEdge.Left) -
      yogaNode.getComputedBorder(LayoutEdge.Right),
  )
}

export default getMaxWidth
