import assert from "node:assert/strict";
import test from "node:test";

import { withWorkflowEdgeRouting } from "../src/features/orchestration/components/workflow-edge-layout.ts";

const nodes = [
  { id: "source", position: { x: 0, y: 0 }, type: "role" },
  { id: "condition", position: { x: 320, y: 0 }, type: "condition" },
];
const size = (node: { type?: string | null }) => node.type === "condition"
  ? { width: 200, height: 200 }
  : { width: 208, height: 134 };

/** 构造带锚点布局与路由点的边；routePoints 由用例决定是否仍贴合当前锚点。 */
function edgeWithRoute(points: Array<{ x: number; y: number }>) {
  return {
    id: "edge-1", source: "source", target: "condition",
    data: {
      routePoints: points,
      anchorLayout: { sourcePosition: "right", targetPosition: "left", sourceSlotIndex: 0, sourceSlotCount: 1, targetSlotIndex: 0, targetSlotCount: 1 },
    },
  } as never;
}

test("旧路由端点离开当前锚点时丢弃，交由锚点重算", () => {
  const [edge] = withWorkflowEdgeRouting([edgeWithRoute([{ x: 208, y: 67 }, { x: 500, y: 67 }])], nodes, size);
  assert.equal((edge.data as { routePoints?: unknown }).routePoints, undefined);
});

test("仍贴合锚点的路由保留，避免覆盖已有正交布局", () => {
  const points = [{ x: 208, y: 67 }, { x: 320, y: 100 }];
  const [edge] = withWorkflowEdgeRouting([edgeWithRoute(points)], nodes, size);
  assert.deepEqual((edge.data as { routePoints: unknown }).routePoints, points);
});

test("条件节点的多条连线共用顶点锚点，不再沿菱形边分散", () => {
  const routed = withWorkflowEdgeRouting(
    [
      { id: "e1", source: "condition", target: "source", data: {} },
      { id: "e2", source: "condition", target: "condition", data: {} },
    ] as never[],
    nodes,
    size,
  );
  for (const edge of routed) {
    const layout = (edge.data as { anchorLayout?: { sourceSlotCount: number; targetSlotCount: number } }).anchorLayout;
    if (edge.source === "condition") assert.equal(layout?.sourceSlotCount, 1);
    if (edge.target === "condition") assert.equal(layout?.targetSlotCount, 1);
  }
});
