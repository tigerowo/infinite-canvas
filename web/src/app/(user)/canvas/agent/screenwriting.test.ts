import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCanvasAgentAction, parseCanvasAgentJson } from "./canvas-agent-tools";
import { screenwritingRead, videoPermission } from "./screenwriting";
import { decisionText } from "../components/agent-plan-cards";

test("read-only mode rejects mixed action batches in JSON and native tools", async () => {
    const reply = await parseCanvasAgentJson(JSON.stringify({ actions: [
        { tool: "get_canvas_summary", arguments: {} },
        { tool: "delete_node", arguments: { nodeId: "old" } },
    ], reply: "" }));
    assert.equal(reply.actions.length, 2);
    assert.equal(reply.actions.every(action => screenwritingRead(action.name)), false);
    assert.ok(screenwritingRead("present_choices"));
    assert.ok(!screenwritingRead("generate_video"));
    assert.ok(!screenwritingRead("create_text_node"));
});

test("script review preserves the draft, custom answers and requested revisions", () => {
    const proposal = "0–4 秒，镜头从海面升起";
    const action = normalizeCanvasAgentAction("present_choices", { questions: [], proposal });
    assert.equal(action.arguments.proposal, proposal);
    const questions = [{ question: "机位", options: ["远景", "近景"] }];
    assert.equal(decisionText(questions, [], false), "");
    assert.equal(decisionText(questions, [{ note: "航拍" }], false), "机位 → 航拍");
    assert.match(decisionText([], [], true, "去掉旁白", true), /暂不制作/);
    assert.match(decisionText([], [], true, undefined, true), /开始制作/);
});

test("parallel video decisions expire after one turn, including refusals", async () => {
    let count = 0;
    const ask = async () => ++count > 1;
    const turn = videoPermission("turn");
    assert.deepEqual(await Promise.all([turn(ask), turn(ask)]), [false, false]);
    assert.equal(await videoPermission("turn")(ask), true);
    const each = videoPermission("each");
    await Promise.all([each(ask), each(ask)]);
    await videoPermission("auto")(ask);
    assert.equal(count, 4);
});
